import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { closeDb, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { createUserPrincipal } from '@/lib/auth/types';
import {
  createAuthorizationCode,
  getOAuthClient,
  parseOAuthScopes,
  refreshOAuthToken,
  redeemAuthorizationCode,
  registerOAuthClient,
  verifyOAuthAccessToken,
} from '@/lib/auth/oauth';
import { GET as metadataGET } from '@/app/.well-known/oauth-authorization-server/route';
import { GET as resourceGET } from '@/app/.well-known/oauth-protected-resource/route';
import { GET as authorizeGET, POST as authorizePOST } from '@/app/api/oauth/authorize/route';
import { POST as tokenPOST } from '@/app/api/oauth/token/route';
import * as oauthModule from '@/lib/auth/oauth';
import * as principalModule from '@/lib/auth/principal';

describe('OAuth 2.1 API authorization for MCP', () => {
  beforeEach(async () => {
    await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    const db = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    await db.insert(schema.user).values({ id: 'oauth-user', name: 'OAuth Owner', email: 'oauth@example.com', role: 'owner' });
  });

  afterAll(async () => {
    await closeDb();
  });

  it('publishes MCP authorization discovery metadata', async () => {
    const metadata = await metadataGET(new Request('https://docs.example.com/.well-known/oauth-authorization-server'));
    expect(metadata.status).toBe(200);
    expect(await metadata.json()).toMatchObject({
      issuer: 'https://docs.example.com',
      authorization_endpoint: 'https://docs.example.com/api/oauth/authorize',
      token_endpoint: 'https://docs.example.com/api/oauth/token',
      code_challenge_methods_supported: ['S256'],
    });
    const resource = await resourceGET(new Request('https://docs.example.com/.well-known/oauth-protected-resource'));
    expect(await resource.json()).toMatchObject({
      resource: 'https://docs.example.com/api/mcp',
      authorization_servers: ['https://docs.example.com'],
    });
  });

  it('registers a localhost public client and completes PKCE authorization code exchange', async () => {
    const client = await registerOAuthClient({ name: 'MCP Desktop', redirectUris: ['http://127.0.0.1:43123/callback'] });
    expect(client.clientSecret).toBeUndefined();
    expect(await getOAuthClient(client.clientId)).toMatchObject({ id: client.clientId });
    const user = createUserPrincipal({ id: 'oauth-user', email: 'oauth@example.com', name: 'OAuth Owner', role: 'owner' });
    const verifier = 'verifier-' + 'a'.repeat(50);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const code = await createAuthorizationCode({
      clientId: client.clientId,
      user,
      redirectUri: client.redirectUris[0],
      codeChallenge: challenge,
      scopes: parseOAuthScopes('read write offline_access'),
    });
    const tokens = await redeemAuthorizationCode({ code, clientId: client.clientId, redirectUri: client.redirectUris[0], codeVerifier: verifier });
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.access_token).toMatch(/^nt_oat_/);
    expect(tokens.refresh_token).toMatch(/^nt_ort_/);
    const principal = await verifyOAuthAccessToken(tokens.access_token);
    expect(principal).toMatchObject({
      kind: 'api_key',
      userId: 'oauth-user',
      spaceIds: ['space_main'],
      pagePermissionSubject: { type: 'user', id: 'oauth-user' },
    });
    expect(principal?.scopes).toContain('read');
    await expect(redeemAuthorizationCode({ code, clientId: client.clientId, redirectUri: client.redirectUris[0], codeVerifier: verifier })).rejects.toThrow('already consumed');
  });

  it('rotates refresh tokens and revokes the family on replay', async () => {
    const client = await registerOAuthClient({ name: 'MCP Refresh', redirectUris: ['http://localhost:43124/callback'] });
    const user = createUserPrincipal({ id: 'oauth-user', email: 'oauth@example.com', name: 'OAuth Owner', role: 'owner' });
    const verifier = 'v-' + 'b'.repeat(50);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const code = await createAuthorizationCode({ clientId: client.clientId, user, redirectUri: client.redirectUris[0], codeChallenge: challenge, scopes: ['read'] });
    const first = await redeemAuthorizationCode({ code, clientId: client.clientId, redirectUri: client.redirectUris[0], codeVerifier: verifier });
    const second = await refreshOAuthToken({ refreshToken: first.refresh_token, clientId: client.clientId });
    expect(second.refresh_token).not.toBe(first.refresh_token);
    await expect(refreshOAuthToken({ refreshToken: first.refresh_token, clientId: client.clientId })).rejects.toThrow('replay');
    expect(await verifyOAuthAccessToken(second.access_token)).toBeNull();
  });

  it('allows at most one concurrent refresh and revokes the family after replay', async () => {
    const client = await registerOAuthClient({ name: 'Concurrent Refresh', redirectUris: ['http://localhost:43127/callback'] });
    const user = createUserPrincipal({ id: 'oauth-user', email: 'oauth@example.com', name: 'OAuth Owner', role: 'owner' });
    const verifier = 'v-' + 'd'.repeat(50);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const code = await createAuthorizationCode({ clientId: client.clientId, user, redirectUri: client.redirectUris[0], codeChallenge: challenge, scopes: ['read'] });
    const initial = await redeemAuthorizationCode({ code, clientId: client.clientId, redirectUri: client.redirectUris[0], codeVerifier: verifier });
    const results = await Promise.all(Array.from({ length: 8 }, () => refreshOAuthToken({ refreshToken: initial.refresh_token, clientId: client.clientId }).then(
      (tokens) => ({ ok: true as const, tokens }),
      (error) => ({ ok: false as const, error }),
    )));
    const successes = results.filter((result) => result.ok);
    expect(successes.length).toBeLessThanOrEqual(1);
    expect(results.filter((result) => !result.ok).every((result) => result.error instanceof Error && result.error.message.includes('replay'))).toBe(true);
    if (successes.length === 1) expect(await verifyOAuthAccessToken(successes[0].tokens.access_token)).toBeNull();
  });

  it('requires a secret when a confidential client exchanges an authorization code', async () => {
    const client = await registerOAuthClient({
      name: 'Confidential MCP',
      redirectUris: ['http://localhost:43126/callback'],
      createdBy: 'oauth-user',
    });
    expect(client.clientSecret).toMatch(/^secret_/);
    const user = createUserPrincipal({ id: 'oauth-user', email: 'oauth@example.com', name: 'OAuth Owner', role: 'owner' });
    const verifier = 'v-' + 'c'.repeat(50);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const code = await createAuthorizationCode({ clientId: client.clientId, user, redirectUri: client.redirectUris[0], codeChallenge: challenge, scopes: ['read'] });
    await expect(redeemAuthorizationCode({ code, clientId: client.clientId, redirectUri: client.redirectUris[0], codeVerifier: verifier })).rejects.toThrow('Invalid OAuth client');
    const tokens = await redeemAuthorizationCode({ code, clientId: client.clientId, clientSecret: client.clientSecret, redirectUri: client.redirectUris[0], codeVerifier: verifier });
    expect(tokens.access_token).toMatch(/^nt_oat_/);
  });

  it('rejects short PKCE verifiers and revokes refresh family when the owner is disabled', async () => {
    const client = await registerOAuthClient({ name: 'Disabled Owner', redirectUris: ['http://localhost:43128/callback'] });
    const user = createUserPrincipal({ id: 'oauth-user', email: 'oauth@example.com', name: 'OAuth Owner', role: 'owner' });
    const shortVerifier = 'too-short';
    const shortChallenge = createHash('sha256').update(shortVerifier).digest('base64url');
    const shortCode = await createAuthorizationCode({ clientId: client.clientId, user, redirectUri: client.redirectUris[0], codeChallenge: shortChallenge, scopes: ['read'] });
    await expect(redeemAuthorizationCode({ code: shortCode, clientId: client.clientId, redirectUri: client.redirectUris[0], codeVerifier: shortVerifier })).rejects.toThrow('PKCE verification failed');

    const verifier = 'v-' + 'e'.repeat(50);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const code = await createAuthorizationCode({ clientId: client.clientId, user, redirectUri: client.redirectUris[0], codeChallenge: challenge, scopes: ['read', 'offline_access'] });
    const tokens = await redeemAuthorizationCode({ code, clientId: client.clientId, redirectUri: client.redirectUris[0], codeVerifier: verifier });
    const db = await ensureDbReady();
    await db.update(schema.user).set({ disabledAt: new Date() }).where(eq(schema.user.id, 'oauth-user'));
    await expect(refreshOAuthToken({ refreshToken: tokens.refresh_token, clientId: client.clientId })).rejects.toThrow('OAuth user is disabled');
    expect(await verifyOAuthAccessToken(tokens.access_token)).toBeNull();
  });

  it('invalidates existing access tokens when the OAuth client is revoked', async () => {
    const client = await registerOAuthClient({ name: 'Revoked Client', redirectUris: ['http://localhost:43129/callback'] });
    const user = createUserPrincipal({ id: 'oauth-user', email: 'oauth@example.com', name: 'OAuth Owner', role: 'owner' });
    const verifier = 'v-' + 'f'.repeat(50);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const code = await createAuthorizationCode({ clientId: client.clientId, user, redirectUri: client.redirectUris[0], codeChallenge: challenge, scopes: ['read'] });
    const tokens = await redeemAuthorizationCode({ code, clientId: client.clientId, redirectUri: client.redirectUris[0], codeVerifier: verifier });
    expect(await verifyOAuthAccessToken(tokens.access_token)).not.toBeNull();
    const db = await ensureDbReady();
    await db.update(schema.oauthClients).set({ revokedAt: new Date() }).where(eq(schema.oauthClients.id, client.clientId));
    expect(await verifyOAuthAccessToken(tokens.access_token)).toBeNull();
  });

  it('rejects non-local HTTP redirects and invalid scopes', async () => {
    await expect(registerOAuthClient({ name: 'Bad', redirectUris: ['http://evil.example/callback'] })).rejects.toThrow('localhost');
    expect(() => parseOAuthScopes('write')).toThrow('include read');
  });

  it('names the real reason when only a custom-scheme callback is offered, allow-listed or not', async () => {
    vi.stubEnv('NEXTSTIAN_OAUTH_ALLOWED_REDIRECT_URIS', 'cursor://anysphere.cursor-mcp/oauth/callback');
    try {
      await expect(
        registerOAuthClient({ name: 'Scheme', redirectUris: ['cursor://anysphere.cursor-mcp/oauth/callback'] }),
      ).rejects.toThrow('custom URI schemes are not supported');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('registers only the usable redirect URIs of an editor that also sends hosted and custom-scheme ones', async () => {
    const user = createUserPrincipal({ id: 'oauth-user', email: 'oauth@example.com', name: 'OAuth Owner', role: 'owner' });
    const client = await registerOAuthClient({
      name: 'Editor',
      redirectUris: [
        'cursor://anysphere.cursor-mcp/oauth/callback',
        'https://vscode.dev/redirect',
        'http://evil.example/callback',
        'http://127.0.0.1:33418/',
      ],
      allowedScopes: 'read write',
    });
    expect(client.redirectUris).toEqual(['http://127.0.0.1:33418/']);

    const verifier = 'v'.repeat(64);
    const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
    const request = { clientId: client.clientId, user, codeChallenge, scopes: ['read', 'offline_access'] };
    await expect(createAuthorizationCode({ ...request, redirectUri: 'https://vscode.dev/redirect' })).rejects.toThrow('does not match');
    await expect(createAuthorizationCode({ ...request, redirectUri: client.redirectUris[0] })).resolves.toMatch(/^code_/);
  });

  it('requires a same-origin consent token before issuing an authorization code', async () => {
    const client = await registerOAuthClient({ name: 'Consent Check', redirectUris: ['http://127.0.0.1:43125/callback'] });
    const user = createUserPrincipal({ id: 'oauth-user', email: 'oauth@example.com', name: 'OAuth Owner', role: 'owner' });
    const requireUser = vi.spyOn(principalModule, 'requireUser').mockResolvedValue(user);
    try {
      const query = new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: client.redirectUris[0],
        response_type: 'code',
        code_challenge: createHash('sha256').update('consent-verifier-' + 'x'.repeat(40)).digest('base64url'),
        code_challenge_method: 'S256',
        scope: 'read',
        state: 'consent-state',
      });
      const url = `http://127.0.0.1:3000/api/oauth/authorize?${query}`;
      const consentPage = await authorizeGET(new Request(url, { headers: { host: '127.0.0.1:3000' } }));
      expect(consentPage.status).toBe(200);
      const html = await consentPage.text();
      const consentToken = html.match(/name="consent_token" value="([^"]+)"/)?.[1];
      const cookie = consentPage.headers.get('set-cookie')?.split(';', 1)[0];
      expect(consentToken).toBeTruthy();
      expect(cookie).toContain('nextstian_oauth_consent=');

      const approved = new URLSearchParams({
        client_id: client.clientId,
        redirect_uri: client.redirectUris[0],
        response_type: 'code',
        code_challenge: query.get('code_challenge')!,
        code_challenge_method: 'S256',
        scope: 'read',
        state: 'consent-state',
        consent_token: consentToken!,
        grant_space: 'space_main',
        decision: 'approve',
      });
      const response = await authorizePOST(new Request(url, {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          cookie: cookie!,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: approved,
      }));
      expect(response.status).toBe(302);
      expect(new URL(response.headers.get('location')!).searchParams.get('state')).toBe('consent-state');

      const forged = await authorizePOST(new Request(url, {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'https://evil.example.com',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: approved,
      }));
      expect(forged.status).toBe(400);
    } finally {
      requireUser.mockRestore();
    }
  });

  function tokenRequest(fields: Record<string, string>) {
    return new Request('http://127.0.0.1:3000/api/oauth/token', { method: 'POST', body: new URLSearchParams(fields) });
  }

  it('keeps protocol errors from the token endpoint specific', async () => {
    const unknownClient = await tokenPOST(tokenRequest({ grant_type: 'refresh_token', client_id: 'missing', refresh_token: 'x' }));
    expect(unknownClient.status).toBe(401);
    expect(await unknownClient.json()).toMatchObject({ error: 'invalid_client' });

    const notAForm = await tokenPOST(new Request('http://127.0.0.1:3000/api/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }));
    expect(notAForm.status).toBe(400);
    expect(await notAForm.json()).toEqual({ error: 'invalid_request', error_description: 'Token request must be form encoded' });
  });

  it('hides unexpected token endpoint failures and keeps secrets out of the log', async () => {
    const secrets = {
      code: 'code_' + 'c'.repeat(43),
      code_verifier: 'verifier-' + 'd'.repeat(50),
      client_secret: 'secret_' + 'e'.repeat(43),
    };
    const redeem = vi
      .spyOn(oauthModule, 'redeemAuthorizationCode')
      .mockRejectedValue(new Error(`internal-detail ${Object.values(secrets).join(' ')}`));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const response = await tokenPOST(tokenRequest({
        grant_type: 'authorization_code',
        client_id: 'client',
        redirect_uri: 'http://127.0.0.1:43130/callback',
        ...secrets,
      }));
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'server_error', error_description: 'Token request failed' });
      const logged = log.mock.calls.flat().join(' ');
      expect(logged).toContain('internal-detail');
      for (const secret of Object.values(secrets)) expect(logged).not.toContain(secret.slice(0, 16));
    } finally {
      redeem.mockRestore();
      log.mockRestore();
    }
  });

  it('reports unexpected authorization endpoint failures as server errors and logs them', async () => {
    const lookup = vi.spyOn(oauthModule, 'getOAuthClient').mockRejectedValue(new Error('internal-detail'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const response = await authorizeGET(new Request(
        'http://127.0.0.1:3000/api/oauth/authorize?client_id=c&redirect_uri=http://127.0.0.1/cb&response_type=code&code_challenge=x&code_challenge_method=S256',
      ));
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: 'server_error', error_description: 'OAuth request failed' });
      expect(log.mock.calls.flat().join(' ')).toContain('internal-detail');
    } finally {
      lookup.mockRestore();
      log.mockRestore();
    }
  });
});
