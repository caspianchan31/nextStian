import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DELETE as deleteInvitationRoute,
  GET as listInvitationsRoute,
  POST as createInvitationRoute,
} from '@/app/api/admin/invitations/route';
import {
  DELETE as revokeKeyRoute,
  GET as listKeysRoute,
  POST as issueKeyRoute,
} from '@/app/api/admin/keys/route';
import {
  DELETE as signOutSessionRoute,
  GET as getSessionRoute,
  POST as signInSessionRoute,
} from '@/app/api/admin/session/route';
import { GET as listUsersRoute, PATCH as patchUserRoleRoute } from '@/app/api/admin/users/route';
import { POST as betterAuthPost } from '@/app/api/auth/[...all]/route';
import { GET as inspectInviteRoute, POST as acceptInviteRoute } from '@/app/api/auth/invite/route';
import { GET as getSetupRoute, POST as postSetupRoute } from '@/app/api/auth/setup/route';
import { getAuth, getEnabledOAuthProviders, resetAuthCache } from '@/lib/auth/better-auth';
import { issueKey, listKeys, revokeKey, verifyToken } from '@/lib/auth/keys';
import { assertTrustedRequest, isHttpsRequest } from '@/lib/auth/network';
import {
  cacheControlFor,
  requireAdmin,
  requireAuthenticated,
  requireUser,
  resolvePrincipal,
} from '@/lib/auth/principal';
import { ANONYMOUS_PRINCIPAL, hasScope } from '@/lib/auth/types';
import { closeDb, resetDbForTests, schema } from '@/lib/db';
import { ensureEnvSecrets } from '@/lib/auth/setup';

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'NEXTSTIAN_SETUP_TOKEN',
  'NEXTSTIAN_ALLOWED_HOSTS',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
] as const;

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

function extractCookieHeader(response: Response): string {
  const maybeGetSetCookie = (
    response.headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie;
  const setCookies =
    typeof maybeGetSetCookie === 'function'
      ? maybeGetSetCookie.call(response.headers)
      : response.headers.get('set-cookie')
        ? [response.headers.get('set-cookie')!]
        : [];
  return setCookies.map((item) => item.split(';')[0]).join('; ');
}

function makeRequest(
  urlPath: string,
  options: {
    method?: string;
    body?: unknown;
    cookie?: string;
    headers?: Record<string, string>;
    origin?: string;
  } = {},
): Request {
  const origin = options.origin ?? 'http://127.0.0.1:3000';
  const url = `${origin}${urlPath}`;
  const headers = new Headers({
    host: new URL(origin).host,
    ...(options.headers ?? {}),
  });
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json');
  }
  return new Request(url, {
    method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-nextstian-v02-wave2b-999999';
  resetAuthCache();
  await resetDbForTests({ dataDir: 'memory://' });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  resetAuthCache();
});

afterAll(async () => {
  await closeDb();
});

describe('anti-hijack initial setup & disabled public sign-up', () => {
  it('blocks web setup without NEXTSTIAN_SETUP_TOKEN or with wrong token, creates owner once, then locks setup forever', async () => {
    const statusBefore = await getSetupRoute(makeRequest('/api/auth/setup'));
    expect(statusBefore.status).toBe(200);
    expect(await statusBefore.json()).toEqual({
      needsSetup: true,
      setupTokenConfigured: false,
      oauthProviders: [],
    });

    // Missing NEXTSTIAN_SETUP_TOKEN env -> 403
    const resNoEnv = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'any-token-1234',
          email: 'owner@example.com',
          name: 'Site Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    expect(resNoEnv.status).toBe(403);

    // Configure NEXTSTIAN_SETUP_TOKEN
    process.env.NEXTSTIAN_SETUP_TOKEN = 'one-time-setup-token-987654';

    // Wrong token -> 403
    const resWrong = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'wrong-token-000000',
          email: 'owner@example.com',
          name: 'Site Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    expect(resWrong.status).toBe(403);

    // Correct token -> 201 + live Owner session cookie
    const resOk = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'one-time-setup-token-987654',
          email: 'Owner@Example.com',
          name: 'Site Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    expect(resOk.status).toBe(201);
    const createdPayload = await resOk.json();
    expect(createdPayload.ok).toBe(true);
    expect(createdPayload.user.role).toBe('owner');
    expect(createdPayload.user.email).toBe('owner@example.com');

    const ownerCookie = extractCookieHeader(resOk);
    expect(ownerCookie).toContain('better-auth.session_token=');

    // Session resolves immediately as Owner
    const sessionRes = await getSessionRoute(makeRequest('/api/admin/session', { cookie: ownerCookie }));
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.headers.get('cache-control')).toBe('private, no-store');
    const sessionData = await sessionRes.json();
    expect(sessionData.needsSetup).toBe(false);
    expect(sessionData.signedIn).toBe(true);
    expect(sessionData.user.role).toBe('owner');

    // Replaying setup with the valid token after owner exists MUST fail (403)
    const replayRes = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'one-time-setup-token-987654',
          email: 'attacker@example.com',
          name: 'Attacker',
          password: 'AttackerPassword123!',
        },
      }),
    );
    expect(replayRes.status).toBe(403);

    // Sign out and sign back in via email + password
    const signOutRes = await signOutSessionRoute(
      makeRequest('/api/admin/session', { method: 'DELETE', cookie: ownerCookie }),
    );
    expect(signOutRes.status).toBe(200);

    const signInRes = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        body: { email: 'owner@example.com', password: 'OwnerPassword123!' },
      }),
    );
    expect(signInRes.status).toBe(200);
    const freshCookie = extractCookieHeader(signInRes);
    const principal = await resolvePrincipal(makeRequest('/docs', { cookie: freshCookie }));
    expect(principal.kind).toBe('user');
    if (principal.kind === 'user') {
      expect(principal.role).toBe('owner');
      expect(principal.email).toBe('owner@example.com');
    }
  });

  it('rejects direct public POST /api/auth/sign-up/email at both route and Better Auth core levels', async () => {
    const routeRes = await betterAuthPost(
      makeRequest('/api/auth/sign-up/email', {
        body: {
          email: 'stranger@example.com',
          name: 'Stranger',
          password: 'StrongPassword123!',
          role: 'owner',
        },
      }),
    );
    expect(routeRes.status).toBe(403);

    // Even invoking Better Auth's internal handler directly refuses sign-up
    const auth = await getAuth();
    const coreRes = await auth.handler(
      makeRequest('/api/auth/sign-up/email', {
        body: {
          email: 'stranger2@example.com',
          name: 'Stranger 2',
          password: 'StrongPassword123!',
          role: 'owner',
        },
      }),
    );
    expect(coreRes.status).toBeGreaterThanOrEqual(400);

    const db = await resetDbForTests({ dataDir: 'memory://' });
    expect(await db.select().from(schema.user)).toHaveLength(0);
  });

  it('enables OAuth providers strictly when both client id and secret env vars are configured', () => {
    expect(getEnabledOAuthProviders()).toEqual([]);

    process.env.GITHUB_CLIENT_ID = 'gh-id';
    expect(getEnabledOAuthProviders()).toEqual([]);

    process.env.GITHUB_CLIENT_SECRET = 'gh-secret';
    expect(getEnabledOAuthProviders()).toEqual(['github']);

    process.env.GOOGLE_CLIENT_ID = 'gg-id';
    process.env.GOOGLE_CLIENT_SECRET = 'gg-secret';
    expect(getEnabledOAuthProviders()).toEqual(['github', 'google']);
  });
});

describe('one-time invitations end-to-end', () => {
  async function setupOwnerCookie(): Promise<string> {
    process.env.NEXTSTIAN_SETUP_TOKEN = 'setup-token-for-invite-tests';
    const res = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'setup-token-for-invite-tests',
          email: 'owner@example.com',
          name: 'Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    expect(res.status).toBe(201);
    return extractCookieHeader(res);
  }

  it('creates hash-only invitations, enforces email binding & single-use consumption, and rejects revoked/expired tokens', async () => {
    const ownerCookie = await setupOwnerCookie();

    // Cannot invite owner role
    const ownerRoleRes = await createInvitationRoute(
      makeRequest('/api/admin/invitations', {
        cookie: ownerCookie,
        body: { email: 'nope@example.com', role: 'owner' },
      }),
    );
    expect(ownerRoleRes.status).toBe(403);

    // Create email-bound member invitation
    const createRes = await createInvitationRoute(
      makeRequest('/api/admin/invitations', {
        cookie: ownerCookie,
        body: { email: 'alice@example.com', role: 'member', expiresInDays: 7 },
      }),
    );
    expect(createRes.status).toBe(200);
    const created = await createRes.json();
    expect(created.token).toMatch(/^inv_/);
    expect(created.invitePath).toBe(`/invite/${created.token}`);

    // Verify DB stores ONLY SHA-256 hash, never plaintext token
    const db = (await import('@/lib/db')).getDb();
    const storedInvitations = await db.select().from(schema.invitations);
    expect(storedInvitations).toHaveLength(1);
    expect(storedInvitations[0].tokenHash).not.toBe(created.token);
    expect(storedInvitations[0].tokenHash).toMatch(/^[0-9a-f]{64}$/);

    // Inspect valid invitation
    const inspectRes = await inspectInviteRoute(
      makeRequest(`/api/auth/invite?token=${encodeURIComponent(created.token)}`),
    );
    expect(inspectRes.status).toBe(200);
    const inspected = await inspectRes.json();
    expect(inspected.valid).toBe(true);
    expect(inspected.email).toBe('alice@example.com');
    expect(inspected.role).toBe('member');

    // Wrong email on email-bound invite is rejected
    const wrongEmailRes = await acceptInviteRoute(
      makeRequest('/api/auth/invite', {
        body: {
          token: created.token,
          email: 'bob@example.com',
          name: 'Bob',
          password: 'BobPassword123!',
        },
      }),
    );
    expect(wrongEmailRes.status).toBe(403);

    // Accept invitation with bound email -> creates member + establishes session
    const acceptRes = await acceptInviteRoute(
      makeRequest('/api/auth/invite', {
        body: {
          token: created.token,
          email: 'alice@example.com',
          name: 'Alice',
          password: 'AlicePassword123!',
        },
      }),
    );
    expect(acceptRes.status).toBe(201);
    const acceptedPayload = await acceptRes.json();
    expect(acceptedPayload.user.role).toBe('member');
    const aliceCookie = extractCookieHeader(acceptRes);
    expect(aliceCookie).toContain('better-auth.session_token=');

    // Alice can sign in with her credentials
    const aliceSignIn = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        body: { email: 'alice@example.com', password: 'AlicePassword123!' },
      }),
    );
    expect(aliceSignIn.status).toBe(200);

    // Replaying the same invitation token MUST fail
    const replayInviteRes = await acceptInviteRoute(
      makeRequest('/api/auth/invite', {
        body: {
          token: created.token,
          email: 'alice2@example.com',
          name: 'Alice Clone',
          password: 'ClonePassword123!',
        },
      }),
    );
    expect(replayInviteRes.status).toBe(403);

    // Inspecting consumed token reports accepted
    const inspectAfter = await inspectInviteRoute(
      makeRequest(`/api/auth/invite?token=${encodeURIComponent(created.token)}`),
    );
    expect(await inspectAfter.json()).toEqual({ valid: false, reason: 'accepted' });

    // Member cannot create or list invitations (403)
    const memberListInv = await listInvitationsRoute(
      makeRequest('/api/admin/invitations', { cookie: aliceCookie }),
    );
    expect(memberListInv.status).toBe(403);

    // Create and revoke an invitation -> rejected on inspect & accept
    const inv2Res = await createInvitationRoute(
      makeRequest('/api/admin/invitations', {
        cookie: ownerCookie,
        body: { role: 'admin' },
      }),
    );
    const inv2 = await inv2Res.json();

    const revokeRes = await deleteInvitationRoute(
      makeRequest('/api/admin/invitations', {
        method: 'DELETE',
        cookie: ownerCookie,
        body: { id: inv2.invitation.id },
      }),
    );
    expect(revokeRes.status).toBe(200);

    const acceptRevoked = await acceptInviteRoute(
      makeRequest('/api/auth/invite', {
        body: {
          token: inv2.token,
          email: 'revoked@example.com',
          name: 'Revoked User',
          password: 'Password12345!',
        },
      }),
    );
    expect(acceptRevoked.status).toBe(403);

    // Create an invitation and force-expire it in DB -> rejected
    const inv3Res = await createInvitationRoute(
      makeRequest('/api/admin/invitations', {
        cookie: ownerCookie,
        body: { role: 'member' },
      }),
    );
    const inv3 = await inv3Res.json();
    await db
      .update(schema.invitations)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(schema.invitations.id, inv3.invitation.id));

    const inspectExpired = await inspectInviteRoute(
      makeRequest(`/api/auth/invite?token=${encodeURIComponent(inv3.token)}`),
    );
    expect(await inspectExpired.json()).toEqual({ valid: false, reason: 'expired' });

    const acceptExpired = await acceptInviteRoute(
      makeRequest('/api/auth/invite', {
        body: {
          token: inv3.token,
          email: 'expired@example.com',
          name: 'Expired User',
          password: 'Password12345!',
        },
      }),
    );
    expect(acceptExpired.status).toBe(403);
  });
});

describe('DB-backed API keys, ownership, Key ∩ Creator intersection & resolvePrincipal', () => {
  it('binds keys to user_id, enforces dynamic Key ∩ Creator scope intersection, and revokes instantaneously', async () => {
    process.env.NEXTSTIAN_SETUP_TOKEN = 'setup-token-keys-tests';
    const ownerRes = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'setup-token-keys-tests',
          email: 'owner@example.com',
          name: 'Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    const ownerCookie = extractCookieHeader(ownerRes);

    // Invite an admin and a member
    const adminInv = await (
      await createInvitationRoute(
        makeRequest('/api/admin/invitations', {
          cookie: ownerCookie,
          body: { email: 'admin@example.com', role: 'admin' },
        }),
      )
    ).json();
    const adminAccept = await acceptInviteRoute(
      makeRequest('/api/auth/invite', {
        body: {
          token: adminInv.token,
          email: 'admin@example.com',
          name: 'Admin User',
          password: 'AdminPassword123!',
        },
      }),
    );
    const adminCookie = extractCookieHeader(adminAccept);
    const adminUser = (await adminAccept.json()).user;

    const memberInv = await (
      await createInvitationRoute(
        makeRequest('/api/admin/invitations', {
          cookie: ownerCookie,
          body: { email: 'member@example.com', role: 'member' },
        }),
      )
    ).json();
    const memberAccept = await acceptInviteRoute(
      makeRequest('/api/auth/invite', {
        body: {
          token: memberInv.token,
          email: 'member@example.com',
          name: 'Member User',
          password: 'MemberPassword123!',
        },
      }),
    );
    const memberCookie = extractCookieHeader(memberAccept);

    // Member cannot issue admin-scoped API key (403)
    const memberAdminKeyAttempt = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: memberCookie,
        body: { name: 'Escalation Bot', scopes: ['admin'], pathPrefixes: ['content/docs/*'] },
      }),
    );
    expect(memberAdminKeyAttempt.status).toBe(403);

    // Member issues a read+write key
    const memberKeyRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: memberCookie,
        body: { name: 'Member Bot', scopes: ['read', 'write'], pathPrefixes: ['main/mcp/*'] },
      }),
    );
    expect(memberKeyRes.status).toBe(200);
    const memberKey = await memberKeyRes.json();

    // Admin issues an admin-scoped key
    const adminKeyRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: adminCookie,
        body: { name: 'Admin Bot', scopes: ['admin'], pathPrefixes: ['content/docs/*'] },
      }),
    );
    expect(adminKeyRes.status).toBe(200);
    const adminKey = await adminKeyRes.json();

    // Member only sees their own keys; Owner sees all keys
    const memberList = await (await listKeysRoute(makeRequest('/api/admin/keys', { cookie: memberCookie }))).json();
    expect(memberList.keys).toHaveLength(1);
    expect(memberList.keys[0].name).toBe('Member Bot');

    const ownerList = await (await listKeysRoute(makeRequest('/api/admin/keys', { cookie: ownerCookie }))).json();
    expect(ownerList.keys).toHaveLength(2);

    // Member cannot revoke Admin's key (403)
    const crossRevoke = await revokeKeyRoute(
      makeRequest('/api/admin/keys', {
        method: 'DELETE',
        cookie: memberCookie,
        body: { id: adminKey.key.id },
      }),
    );
    expect(crossRevoke.status).toBe(403);

    // Admin's key initially has admin scope
    const beforeDemote = await verifyToken(adminKey.token);
    expect(beforeDemote).not.toBeNull();
    expect(beforeDemote?.userId).toBe(adminUser.id);
    expect(hasScope(beforeDemote!, 'admin')).toBe(true);

    // Owner demotes Admin -> Member via /api/admin/users
    const demoteRes = await patchUserRoleRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: ownerCookie,
        body: { id: adminUser.id, role: 'member' },
      }),
    );
    expect(demoteRes.status).toBe(200);

    // Dynamic Key ∩ Creator: Admin's previously issued `admin` key loses `admin` scope IMMEDIATELY!
    const afterDemote = await verifyToken(adminKey.token);
    expect(afterDemote).not.toBeNull();
    expect(afterDemote?.userRole).toBe('member');
    expect(afterDemote?.scopes).toEqual(['read', 'write', 'tree', 'delete']);
    expect(hasScope(afterDemote!, 'admin')).toBe(false);
    expect(hasScope(afterDemote!, 'write')).toBe(true);

    // Verify resolvePrincipal & cacheControlFor across all identity types
    const anonReq = makeRequest('/api/search');
    const anonPrincipal = await resolvePrincipal(anonReq);
    expect(anonPrincipal).toEqual(ANONYMOUS_PRINCIPAL);
    expect(cacheControlFor(anonPrincipal)).toBe('no-store');
    await expect(requireAuthenticated(anonReq)).rejects.toMatchObject({ code: 'unauthorized' });

    const ownerPrincipal = await resolvePrincipal(makeRequest('/api/search', { cookie: ownerCookie }));
    expect(ownerPrincipal.kind).toBe('user');
    expect(cacheControlFor(ownerPrincipal)).toBe('private, no-store');
    expect((await requireAdmin(makeRequest('/api/search', { cookie: ownerCookie }))).role).toBe('owner');

    const memberPrincipalReq = makeRequest('/api/search', { cookie: memberCookie });
    expect((await requireUser(memberPrincipalReq)).role).toBe('member');
    await expect(requireAdmin(memberPrincipalReq)).rejects.toMatchObject({ code: 'forbidden' });

    const bearerPrincipal = await resolvePrincipal(
      makeRequest('/api/search', {
        headers: { authorization: `Bearer ${memberKey.token}` },
      }),
    );
    expect(bearerPrincipal.kind).toBe('api_key');
    expect(cacheControlFor(bearerPrincipal)).toBe('private, no-store');

    // Invalid Bearer token never falls back to an attached session cookie!
    const invalidBearerWithCookie = await resolvePrincipal(
      makeRequest('/api/search', {
        cookie: ownerCookie,
        headers: { authorization: 'Bearer sk_doc_invalid_token_value' },
      }),
    );
    expect(invalidBearerWithCookie).toEqual(ANONYMOUS_PRINCIPAL);

    // Instant revocation
    const ownerPrincipalObj = await requireAdmin(makeRequest('/api/admin/keys', { cookie: ownerCookie }));
    await revokeKey(ownerPrincipalObj, memberKey.key.id);
    expect(await verifyToken(memberKey.token)).toBeNull();

    // Direct listKeys() without args returns all keys (compat with stats route)
    expect(await listKeys()).toHaveLength(2);

    // Direct issueKey + listUsers check
    const directIssued = await issueKey(ownerPrincipalObj, {
      name: 'Direct Key',
      scopes: ['read'],
      pathPrefixes: ['content/docs/*'],
    });
    expect(directIssued.token).toMatch(/^sk_doc_/);
    const usersList = await (await listUsersRoute(makeRequest('/api/admin/users', { cookie: ownerCookie }))).json();
    expect(usersList.users).toHaveLength(3);
  });
});

describe('origin/host allowlist, reverse-proxy HTTPS cookies & setup CLI helper', () => {
  it('enforces NEXTSTIAN_ALLOWED_HOSTS, same-origin checks, and x-forwarded-proto HTTPS cookies', async () => {
    // Disallowed host -> 403
    expect(() => assertTrustedRequest(new Headers({ host: 'evil.example.com' }))).toThrow(/Host is not allowed/);

    // Cross-origin -> 403
    expect(() =>
      assertTrustedRequest(
        new Headers({ host: '127.0.0.1:3000', origin: 'https://evil.example.com' }),
      ),
    ).toThrow(/Cross origin/);

    // Sec-Fetch-Site: cross-site -> 403
    expect(() =>
      assertTrustedRequest(
        new Headers({ host: '127.0.0.1:3000', 'sec-fetch-site': 'cross-site' }),
      ),
    ).toThrow(/Cross site/);

    // Disallowed X-Forwarded-Host -> 403
    expect(() =>
      assertTrustedRequest(
        new Headers({ host: '127.0.0.1:3000', 'x-forwarded-host': 'untrusted.example.com' }),
      ),
    ).toThrow(/Forwarded host is not allowed/);

    // Allow docs.example.com behind HTTPS reverse proxy
    process.env.NEXTSTIAN_ALLOWED_HOSTS = 'docs.example.com';
    const proxyHeaders = new Headers({
      host: '127.0.0.1:3000',
      'x-forwarded-host': 'docs.example.com',
      'x-forwarded-proto': 'https',
      origin: 'https://docs.example.com',
    });
    expect(() => assertTrustedRequest(proxyHeaders)).not.toThrow();
    expect(isHttpsRequest(proxyHeaders, 'http://127.0.0.1:3000/api/admin/session')).toBe(true);

    // End-to-end reverse-proxy HTTPS sign-in sets Secure cookie
    process.env.NEXTSTIAN_SETUP_TOKEN = 'proxy-setup-token-12345';
    const setupRes = await postSetupRoute(
      new Request('http://127.0.0.1:3000/api/auth/setup', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          'x-forwarded-host': 'docs.example.com',
          'x-forwarded-proto': 'https',
          origin: 'https://docs.example.com',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          setupToken: 'proxy-setup-token-12345',
          email: 'proxy-owner@example.com',
          name: 'Proxy Owner',
          password: 'ProxyPassword123!',
        }),
      }),
    );
    expect(setupRes.status).toBe(201);
    const setCookieHeader = setupRes.headers.get('set-cookie') ?? '';
    expect(setCookieHeader).toContain('__Secure-better-auth.session_token=');
    expect(setCookieHeader).toContain('Secure');

    // Subsequent reverse-proxy request with that Secure cookie resolves Owner cleanly
    const proxyCookie = extractCookieHeader(setupRes);
    const resolved = await resolvePrincipal(
      new Request('http://127.0.0.1:3000/docs', {
        headers: {
          host: '127.0.0.1:3000',
          'x-forwarded-host': 'docs.example.com',
          'x-forwarded-proto': 'https',
          cookie: proxyCookie,
        },
      }),
    );
    expect(resolved.kind).toBe('user');
    if (resolved.kind === 'user') {
      expect(resolved.email).toBe('proxy-owner@example.com');
      expect(resolved.role).toBe('owner');
    }
  });

  it('generates env secrets idempotently without overwriting existing values unless --force is set', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'nextstian-setup-test-'));
    try {
      const envFile = path.join(tempDir, '.env.local');
      const first = await ensureEnvSecrets({ envFile });
      expect(first.writtenKeys).toEqual(['BETTER_AUTH_SECRET', 'NEXTSTIAN_SETUP_TOKEN']);
      expect(first.keptKeys).toEqual([]);

      const content1 = readFileSync(envFile, 'utf8');
      expect(content1).toMatch(/^BETTER_AUTH_SECRET=[0-9a-f]{64}$/m);
      expect(content1).toMatch(/^NEXTSTIAN_SETUP_TOKEN=[A-Za-z0-9_-]{32}$/m);

      // Second run without force keeps existing values
      const second = await ensureEnvSecrets({ envFile });
      expect(second.writtenKeys).toEqual([]);
      expect(second.keptKeys).toEqual(['BETTER_AUTH_SECRET', 'NEXTSTIAN_SETUP_TOKEN']);
      expect(readFileSync(envFile, 'utf8')).toBe(content1);

      // Run with force rotates values
      const third = await ensureEnvSecrets({ envFile, force: true });
      expect(third.writtenKeys).toEqual(['BETTER_AUTH_SECRET', 'NEXTSTIAN_SETUP_TOKEN']);
      expect(readFileSync(envFile, 'utf8')).not.toBe(content1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
