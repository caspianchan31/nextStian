import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { closeDb, resetDbForTests, schema } from '@/lib/db';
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
    expect(principal).toMatchObject({ kind: 'api_key', userId: 'oauth-user', spaceIds: ['space_main'] });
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

  it('rejects non-local HTTP redirects and invalid scopes', async () => {
    await expect(registerOAuthClient({ name: 'Bad', redirectUris: ['http://evil.example/callback'] })).rejects.toThrow('localhost');
    expect(() => parseOAuthScopes('write')).toThrow('include read');
  });
});
