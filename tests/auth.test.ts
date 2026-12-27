import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
import {
  DELETE as deleteUserRoute,
  GET as listUsersRoute,
  PATCH as patchUserRoleRoute,
} from '@/app/api/admin/users/route';
import { POST as betterAuthPost } from '@/app/api/auth/[...all]/route';
import { GET as getInviteRoute, POST as postInviteRoute } from '@/app/api/auth/invite/route';
import { GET as getSetupRoute, POST as postSetupRoute } from '@/app/api/auth/setup/route';
import {
  createSanitizedAuthLogger,
  getAuth,
  getEnabledOAuthProviders,
  resetAuthCache,
} from '@/lib/auth/better-auth';
import { errorResponse, sanitizeErrorForLog } from '@/lib/auth/guard';
import { issueKey, listKeys, revokeKey, verifyToken } from '@/lib/auth/keys';
import { assertTrustedRequest, isHttpsRequest } from '@/lib/auth/network';
import {
  cacheControlFor,
  requireAdmin,
  requireAuthenticated,
  requireUser,
  resolvePrincipal,
} from '@/lib/auth/principal';
import {
  getTrustedProxyHeader,
  resetRateLimitsForTests,
  resolveClientIp,
} from '@/lib/auth/rate-limit';
import {
  ensureEnvSecrets,
  isSetupTokenConfigured,
  loadEnvFileIntoProcess,
} from '@/lib/auth/setup';
import { ANONYMOUS_PRINCIPAL, hasScope } from '@/lib/auth/types';
import { closeDb, getDb, resetDbForTests, schema } from '@/lib/db';
import { DocsError } from '@/lib/errors';
import { parseSetupArgs, shouldWriteEnvFile } from '@/scripts/setup';

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'NEXTSTIAN_SETUP_TOKEN',
  'NEXTSTIAN_ALLOWED_HOSTS',
  'NEXTSTIAN_TRUST_PROXY',
  'NEXTSTIAN_TRUST_PROXY_HEADER',
  'NEXTSTIAN_TRUST_PROXY_HOPS',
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
  resetRateLimitsForTests();
  await resetDbForTests({ dataDir: 'memory://' });
}, 20_000);

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  resetAuthCache();
  resetRateLimitsForTests();
}, 20_000);

afterAll(async () => {
  await closeDb();
}, 20_000);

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
  }, 20_000);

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
  }, 20_000);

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

    // GET /api/auth/invite?token=... is rejected (405) so tokens never leak into query logs
    const getRes = await getInviteRoute();
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');
    expect(getRes.headers.get('cache-control')).toBe('private, no-store');

    // Inspect valid invitation via POST JSON body
    const inspectRes = await postInviteRoute(
      makeRequest('/api/auth/invite', {
        body: { action: 'verify', token: created.token },
      }),
    );
    expect(inspectRes.status).toBe(200);
    expect(inspectRes.headers.get('cache-control')).toBe('private, no-store');
    const inspected = await inspectRes.json();
    expect(inspected.valid).toBe(true);
    expect(inspected.email).toBe('alice@example.com');
    expect(inspected.role).toBe('member');

    // Wrong email on email-bound invite is rejected
    const wrongEmailRes = await postInviteRoute(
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
    const acceptRes = await postInviteRoute(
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

    // Email-bound invitation marks emailVerified = true
    const [aliceRow] = await db
      .select({ emailVerified: schema.user.emailVerified })
      .from(schema.user)
      .where(eq(schema.user.id, acceptedPayload.user.id))
      .limit(1);
    expect(aliceRow?.emailVerified).toBe(true);

    // Alice can sign in with her credentials
    const aliceSignIn = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        body: { email: 'alice@example.com', password: 'AlicePassword123!' },
      }),
    );
    expect(aliceSignIn.status).toBe(200);

    // Replaying the same invitation token MUST fail
    const replayInviteRes = await postInviteRoute(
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

    // Inspecting consumed token via POST reports accepted
    const inspectAfter = await postInviteRoute(
      makeRequest('/api/auth/invite', {
        body: { action: 'verify', token: created.token },
      }),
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

    const acceptRevoked = await postInviteRoute(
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

    const inspectExpired = await postInviteRoute(
      makeRequest('/api/auth/invite', {
        body: { action: 'verify', token: inv3.token },
      }),
    );
    expect(await inspectExpired.json()).toEqual({ valid: false, reason: 'expired' });

    const acceptExpired = await postInviteRoute(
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
  }, 20_000);
});

describe('DB-backed API keys, ownership, Key ∩ Creator intersection & resolvePrincipal', () => {
  it('binds keys to user_id, enforces dynamic Key ∩ Creator scope intersection, and revokes instantaneously', async () => {
    process.env.NEXTSTIAN_SETUP_TOKEN = 'setup-token-keys-tests-0001';
    const ownerRes = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'setup-token-keys-tests-0001',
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
    const adminAccept = await postInviteRoute(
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
    const memberAccept = await postInviteRoute(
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
  }, 20_000);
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
    process.env.NEXTSTIAN_SETUP_TOKEN = 'proxy-setup-token-12345678';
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
          setupToken: 'proxy-setup-token-12345678',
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
      expect(content1).toMatch(/^NEXTSTIAN_SETUP_TOKEN=[0-9a-f]{64}$/m);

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

describe('Wave R2A: rate limiting, X-Forwarded-For spoofing defense & setup token policy', () => {
  async function createOwner() {
    process.env.NEXTSTIAN_SETUP_TOKEN = 'valid-setup-token-at-least-24-chars';
    const res = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'valid-setup-token-at-least-24-chars',
          email: 'owner@example.com',
          name: 'Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    expect(res.status).toBe(201);
    resetRateLimitsForTests();
    return extractCookieHeader(res);
  }

  it('counts only failed logins, clears failure count on success, and never locks out owner via random-email flood in default direct mode', async () => {
    await createOwner();

    // 1. Repeated valid logins NEVER accumulate rate-limit debt (both /api/admin/session & /api/auth/sign-in/email)
    for (let i = 1; i <= 8; i += 1) {
      const okSession = await signInSessionRoute(
        makeRequest('/api/admin/session', {
          body: { email: 'owner@example.com', password: 'OwnerPassword123!' },
        }),
      );
      expect(okSession.status).toBe(200);
    }
    for (let i = 1; i <= 8; i += 1) {
      const okNative = await betterAuthPost(
        makeRequest('/api/auth/sign-in/email', {
          body: { email: 'owner@example.com', password: 'OwnerPassword123!' },
        }),
      );
      expect(okNative.status).toBe(200);
    }

    // 2. Anonymous random-email flood (default without NEXTSTIAN_TRUST_PROXY) MUST NOT lock out legitimate Owner
    for (let i = 1; i <= 20; i += 1) {
      const res = await signInSessionRoute(
        makeRequest('/api/admin/session', {
          headers: { 'x-forwarded-for': `203.0.113.${i}` },
          body: { email: `random-probe-${i}@example.com`, password: 'WrongPassword123!' },
        }),
      );
      expect(res.status).toBe(401);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }

    const ownerStillWorks = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        body: { email: 'owner@example.com', password: 'OwnerPassword123!' },
      }),
    );
    expect(ownerStillWorks.status).toBe(200);

    // 3. Successful login clears previous failure counter for (source, email)
    for (let i = 1; i <= 3; i += 1) {
      const wrong = await signInSessionRoute(
        makeRequest('/api/admin/session', {
          body: { email: 'owner@example.com', password: 'WrongPassword123!' },
        }),
      );
      expect(wrong.status).toBe(401);
    }
    const recover = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        body: { email: 'owner@example.com', password: 'OwnerPassword123!' },
      }),
    );
    expect(recover.status).toBe(200);

    // After recovery, full 5 failed attempts are required before 6th hits 429 (ignoring spoofed XFF)
    for (let i = 1; i <= 5; i += 1) {
      const res = await signInSessionRoute(
        makeRequest('/api/admin/session', {
          headers: { 'x-forwarded-for': `203.0.113.${i}` },
          body: { email: 'owner@example.com', password: 'WrongPassword123!' },
        }),
      );
      expect(res.status).toBe(401);
    }
    const blocked = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        headers: { 'x-forwarded-for': '203.0.113.99' },
        body: { email: 'owner@example.com', password: 'WrongPassword123!' },
      }),
    );
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(blocked.headers.get('cache-control')).toBe('private, no-store');
    const blockedBody = await blocked.json();
    expect(blockedBody.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  }, 20_000);

  it('extracts rightmost trusted X-Forwarded-For hop when NEXTSTIAN_TRUST_PROXY=1, blocks spoofed attacker IP, and keeps owner on another IP unaffected', async () => {
    await createOwner();
    process.env.NEXTSTIAN_TRUST_PROXY = '1';

    // Unit check for rightmost XFF resolution & NEXTSTIAN_TRUST_PROXY_HOPS
    expect(
      resolveClientIp(new Headers({ 'x-forwarded-for': '1.1.1.1, 198.51.100.7' })),
    ).toBe('198.51.100.7');
    expect(
      resolveClientIp(new Headers({ 'x-real-ip': '203.0.113.9' })),
    ).toBe('203.0.113.9');
    process.env.NEXTSTIAN_TRUST_PROXY_HOPS = '2';
    expect(
      resolveClientIp(new Headers({ 'x-forwarded-for': '1.1.1.1, 198.51.100.7, 10.0.0.2' })),
    ).toBe('198.51.100.7');
    expect(
      resolveClientIp(new Headers({ 'x-forwarded-for': '198.51.100.7' })),
    ).toBe('198.51.100.7');
    delete process.env.NEXTSTIAN_TRUST_PROXY_HOPS;

    // 1. Attacker behind proxy sends rotating spoofed left-side XFF against owner@example.com:
    //    `1.1.1.1, 198.51.100.7`, `2.2.2.2, 198.51.100.7`, ... -> all map to 198.51.100.7 and trigger 429 on 6th!
    for (let i = 1; i <= 5; i += 1) {
      const res = await signInSessionRoute(
        makeRequest('/api/admin/session', {
          headers: { 'x-forwarded-for': `${i}.${i}.${i}.${i}, 198.51.100.7` },
          body: { email: 'owner@example.com', password: 'WrongPassword123!' },
        }),
      );
      expect(res.status).toBe(401);
    }

    const blockedAttacker = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        headers: { 'x-forwarded-for': '9.9.9.9, 198.51.100.7' },
        body: { email: 'owner@example.com', password: 'WrongPassword123!' },
      }),
    );
    expect(blockedAttacker.status).toBe(429);
    expect(Number(blockedAttacker.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(blockedAttacker.headers.get('cache-control')).toBe('private, no-store');

    // Legitimate Owner from a DIFFERENT real client IP (203.0.113.9) is NOT locked out!
    const ownerFromOtherIp = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        headers: { 'x-forwarded-for': '8.8.8.8, 203.0.113.9' },
        body: { email: 'owner@example.com', password: 'OwnerPassword123!' },
      }),
    );
    expect(ownerFromOtherIp.status).toBe(200);

    // 2. Attacker IP 198.51.100.7 trying 10 different random emails with spoofed left XFF hits IP bucket -> 429
    resetRateLimitsForTests();
    for (let i = 1; i <= 10; i += 1) {
      const res = await signInSessionRoute(
        makeRequest('/api/admin/session', {
          headers: { 'x-forwarded-for': `${i}.0.0.1, 198.51.100.7` },
          body: { email: `user${i}@example.com`, password: 'WrongPassword123!' },
        }),
      );
      expect(res.status).toBe(401);
    }
    const blockedIpA = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        headers: { 'x-forwarded-for': '99.0.0.1, 198.51.100.7' },
        body: { email: 'user11@example.com', password: 'WrongPassword123!' },
      }),
    );
    expect(blockedIpA.status).toBe(429);

    // Meanwhile a different proxy IP 203.0.113.9 still signs in cleanly
    const ownerUnblocked = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        headers: { 'x-forwarded-for': '203.0.113.9' },
        body: { email: 'owner@example.com', password: 'OwnerPassword123!' },
      }),
    );
    expect(ownerUnblocked.status).toBe(200);
  }, 20_000);

  it('enforces consistent failure-only rate limiting and rightmost XFF on native Better Auth /api/auth/sign-in/email', async () => {
    await createOwner();
    resetAuthCache();

    // Random email flood in default direct mode does NOT lock out Owner on /api/auth/sign-in/email
    for (let i = 1; i <= 12; i += 1) {
      const res = await betterAuthPost(
        makeRequest('/api/auth/sign-in/email', {
          headers: { 'x-forwarded-for': `203.0.113.${i}` },
          body: { email: `native${i}@example.com`, password: 'WrongPassword123!' },
        }),
      );
      expect(res.status).toBe(401);
    }
    const ownerNativeOk = await betterAuthPost(
      makeRequest('/api/auth/sign-in/email', {
        body: { email: 'owner@example.com', password: 'OwnerPassword123!' },
      }),
    );
    expect(ownerNativeOk.status).toBe(200);

    // Same email hammered with wrong password triggers 429 on 6th attempt
    for (let i = 1; i <= 5; i += 1) {
      const res = await betterAuthPost(
        makeRequest('/api/auth/sign-in/email', {
          headers: { 'x-forwarded-for': `203.0.113.${i}` },
          body: { email: 'owner@example.com', password: 'WrongPassword123!' },
        }),
      );
      expect(res.status).toBe(401);
    }
    const native429 = await betterAuthPost(
      makeRequest('/api/auth/sign-in/email', {
        headers: { 'x-forwarded-for': '203.0.113.99' },
        body: { email: 'owner@example.com', password: 'WrongPassword123!' },
      }),
    );
    expect(native429.status).toBe(429);
    expect(Number(native429.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(native429.headers.get('cache-control')).toBe('private, no-store');

    // With NEXTSTIAN_TRUST_PROXY=1, spoofed left XFF `<fake>, 198.51.100.7` trips 429 for attacker IP
    // while legitimate Owner at 203.0.113.9 still logs in cleanly!
    resetRateLimitsForTests();
    process.env.NEXTSTIAN_TRUST_PROXY = '1';
    resetAuthCache();

    for (let i = 1; i <= 5; i += 1) {
      const res = await betterAuthPost(
        makeRequest('/api/auth/sign-in/email', {
          headers: { 'x-forwarded-for': `${i}.2.3.4, 198.51.100.7` },
          body: { email: 'owner@example.com', password: 'WrongPassword123!' },
        }),
      );
      expect(res.status).toBe(401);
    }
    const spoofedBlocked = await betterAuthPost(
      makeRequest('/api/auth/sign-in/email', {
        headers: { 'x-forwarded-for': '9.9.9.9, 198.51.100.7' },
        body: { email: 'owner@example.com', password: 'WrongPassword123!' },
      }),
    );
    expect(spoofedBlocked.status).toBe(429);

    const legitOwnerNative = await betterAuthPost(
      makeRequest('/api/auth/sign-in/email', {
        headers: { 'x-forwarded-for': '203.0.113.9' },
        body: { email: 'owner@example.com', password: 'OwnerPassword123!' },
      }),
    );
    expect(legitOwnerNative.status).toBe(200);
  }, 20_000);

  it('rate limits failed /api/auth/setup and failed /api/auth/invite (verify & accept), while valid invite verify never accumulates failures', async () => {
    process.env.NEXTSTIAN_SETUP_TOKEN = 'valid-setup-token-at-least-24-chars';

    for (let i = 1; i <= 5; i += 1) {
      const res = await postSetupRoute(
        makeRequest('/api/auth/setup', {
          headers: { 'x-forwarded-for': `10.1.0.${i}` },
          body: {
            setupToken: 'wrong-token-attempt-00000000',
            email: 'owner@example.com',
            name: 'Owner',
            password: 'OwnerPassword123!',
          },
        }),
      );
      expect(res.status).toBe(403);
    }

    const setupLimited = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        headers: { 'x-forwarded-for': '10.1.0.99' },
        body: {
          setupToken: 'valid-setup-token-at-least-24-chars',
          email: 'owner@example.com',
          name: 'Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    expect(setupLimited.status).toBe(429);
    expect(setupLimited.headers.get('retry-after')).toBeTruthy();
    expect(setupLimited.headers.get('cache-control')).toBe('private, no-store');

    // Invite verify: VALID token verification does NOT count against rate limit!
    resetRateLimitsForTests();
    const ownerCookie = await createOwner();
    const inv = await (
      await createInvitationRoute(
        makeRequest('/api/admin/invitations', {
          cookie: ownerCookie,
          body: { role: 'member' },
        }),
      )
    ).json();

    for (let i = 1; i <= 12; i += 1) {
      const res = await postInviteRoute(
        makeRequest('/api/auth/invite', {
          headers: { 'x-forwarded-for': `10.2.0.${i}` },
          body: { action: 'verify', token: inv.token },
        }),
      );
      expect(res.status).toBe(200);
      expect((await res.json()).valid).toBe(true);
    }

    // Invalid invite verify DOES count and triggers 429 on 9th attempt
    for (let i = 1; i <= 8; i += 1) {
      const res = await postInviteRoute(
        makeRequest('/api/auth/invite', {
          headers: { 'x-forwarded-for': `10.2.0.${i}` },
          body: { action: 'verify', token: 'inv_nonexistent_verify_token_123' },
        }),
      );
      expect(res.status).toBe(200);
      expect((await res.json()).valid).toBe(false);
    }
    const verifyLimited = await postInviteRoute(
      makeRequest('/api/auth/invite', {
        headers: { 'x-forwarded-for': '10.2.0.99' },
        body: { action: 'verify', token: 'inv_nonexistent_verify_token_123' },
      }),
    );
    expect(verifyLimited.status).toBe(429);

    resetRateLimitsForTests();
    for (let i = 1; i <= 5; i += 1) {
      const res = await postInviteRoute(
        makeRequest('/api/auth/invite', {
          headers: { 'x-forwarded-for': `10.3.0.${i}` },
          body: {
            token: 'inv_nonexistent_token_123456',
            email: `u${i}@example.com`,
            name: `User ${i}`,
            password: 'ValidPassword123!',
          },
        }),
      );
      expect(res.status).toBe(404);
    }
    const acceptLimited = await postInviteRoute(
      makeRequest('/api/auth/invite', {
        headers: { 'x-forwarded-for': '10.3.0.99' },
        body: {
          token: 'inv_nonexistent_token_123456',
          email: 'u99@example.com',
          name: 'User 99',
          password: 'ValidPassword123!',
        },
      }),
    );
    expect(acceptLimited.status).toBe(429);
  }, 20_000);

  it('rejects setup tokens shorter than 24 characters and respects container env + .env.local loading rules', async () => {
    process.env.NEXTSTIAN_SETUP_TOKEN = 'short-23-char-token-123';
    expect(isSetupTokenConfigured()).toBe(false);

    const shortRes = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'short-23-char-token-123',
          email: 'owner@example.com',
          name: 'Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    expect(shortRes.status).toBe(403);

    // Container env already has BETTER_AUTH_SECRET or DATABASE_URL -> do not force-write .env.local unless --write-env / --generate-env
    expect(
      shouldWriteEnvFile(parseSetupArgs([]), {
        DATABASE_URL: 'postgresql://u:p@postgres:5432/nextstian',
      }),
    ).toBe(false);
    expect(
      shouldWriteEnvFile(parseSetupArgs([]), {
        BETTER_AUTH_SECRET: 'a'.repeat(32),
      }),
    ).toBe(false);
    expect(
      shouldWriteEnvFile(parseSetupArgs(['--write-env']), {
        DATABASE_URL: 'postgresql://u:p@postgres:5432/nextstian',
      }),
    ).toBe(true);
    expect(shouldWriteEnvFile(parseSetupArgs([]), {})).toBe(true);

    // loadEnvFileIntoProcess loads missing keys from .env.local without overwriting existing env vars
    const tempDir = mkdtempSync(path.join(tmpdir(), 'nextstian-env-load-'));
    try {
      const envPath = path.join(tempDir, '.env.local');
      writeFileSync(
        envPath,
        '# comment\nDATABASE_URL="postgresql://from-file@localhost:5432/db"\nEXISTING_KEY=from-file\n',
        'utf8',
      );
      const fakeEnv: Record<string, string | undefined> = { EXISTING_KEY: 'from-process' };
      const loaded = await loadEnvFileIntoProcess(envPath, fakeEnv);
      expect(loaded.loadedKeys).toEqual(['DATABASE_URL']);
      expect(fakeEnv.DATABASE_URL).toBe('postgresql://from-file@localhost:5432/db');
      expect(fakeEnv.EXISTING_KEY).toBe('from-process');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Wave R2A: invitation role policy, demotion revocation, issuer re-verification & OAuth hardening', () => {
  async function bootstrapOwnerAndAdmin() {
    process.env.NEXTSTIAN_SETUP_TOKEN = 'setup-token-r2a-invitations-001';
    const ownerRes = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'setup-token-r2a-invitations-001',
          email: 'owner@example.com',
          name: 'Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    const ownerCookie = extractCookieHeader(ownerRes);
    const ownerUser = (await ownerRes.json()).user;

    const adminInv = await (
      await createInvitationRoute(
        makeRequest('/api/admin/invitations', {
          cookie: ownerCookie,
          body: { email: 'admin@example.com', role: 'admin' },
        }),
      )
    ).json();
    const adminAccept = await postInviteRoute(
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

    resetRateLimitsForTests();
    return { ownerCookie, ownerUser, adminCookie, adminUser };
  }

  it('restricts admin invitations to owner only, auto-revokes invites on demotion, and re-verifies issuer live role on redemption', async () => {
    const { ownerCookie, adminCookie, adminUser } = await bootstrapOwnerAndAdmin();
    const db = getDb();

    // Admin CANNOT issue an admin invitation (403)
    const adminTriesAdminInv = await createInvitationRoute(
      makeRequest('/api/admin/invitations', {
        cookie: adminCookie,
        body: { role: 'admin' },
      }),
    );
    expect(adminTriesAdminInv.status).toBe(403);

    // Admin CAN issue a member invitation
    const adminMemberInvRes = await createInvitationRoute(
      makeRequest('/api/admin/invitations', {
        cookie: adminCookie,
        body: { role: 'member' },
      }),
    );
    expect(adminMemberInvRes.status).toBe(200);
    const adminMemberInv = await adminMemberInvRes.json();

    // Owner demotes Admin -> Member: all pending invitations by Admin are auto-revoked in the same transaction
    const demoteRes = await patchUserRoleRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: ownerCookie,
        body: { id: adminUser.id, role: 'member' },
      }),
    );
    expect(demoteRes.status).toBe(200);

    const [invRow] = await db
      .select()
      .from(schema.invitations)
      .where(eq(schema.invitations.id, adminMemberInv.invitation.id))
      .limit(1);
    expect(invRow?.revokedAt).not.toBeNull();

    // Accepting the revoked invitation is rejected (403)
    const acceptRevoked = await postInviteRoute(
      makeRequest('/api/auth/invite', {
        body: {
          token: adminMemberInv.token,
          email: 'late-joiner@example.com',
          name: 'Late Joiner',
          password: 'JoinerPassword123!',
        },
      }),
    );
    expect(acceptRevoked.status).toBe(403);

    // Even if an attacker/bypass cleared revokedAt directly in DB, transactional issuer re-verification STILL rejects redemption (403)!
    await db
      .update(schema.invitations)
      .set({ revokedAt: null })
      .where(eq(schema.invitations.id, adminMemberInv.invitation.id));

    const inspectBypassed = await postInviteRoute(
      makeRequest('/api/auth/invite', {
        body: { action: 'verify', token: adminMemberInv.token },
      }),
    );
    expect(await inspectBypassed.json()).toEqual({ valid: false, reason: 'revoked' });

    const acceptBypassed = await postInviteRoute(
      makeRequest('/api/auth/invite', {
        body: {
          token: adminMemberInv.token,
          email: 'bypass-joiner@example.com',
          name: 'Bypass Joiner',
          password: 'JoinerPassword123!',
        },
      }),
    );
    expect(acceptBypassed.status).toBe(403);
  });

  it('keeps emailVerified=false for open (email-unbound) invitations and removes OAuth trustedProviders', async () => {
    const { ownerCookie } = await bootstrapOwnerAndAdmin();
    const db = getDb();

    // Open invitation (no bound email)
    const openInv = await (
      await createInvitationRoute(
        makeRequest('/api/admin/invitations', {
          cookie: ownerCookie,
          body: { email: null, role: 'member' },
        }),
      )
    ).json();

    const openAccept = await postInviteRoute(
      makeRequest('/api/auth/invite', {
        body: {
          token: openInv.token,
          email: 'open-invitee@example.com',
          name: 'Open Invitee',
          password: 'OpenPassword123!',
        },
      }),
    );
    expect(openAccept.status).toBe(201);
    const created = (await openAccept.json()).user;

    const [row] = await db
      .select({ emailVerified: schema.user.emailVerified })
      .from(schema.user)
      .where(eq(schema.user.id, created.id))
      .limit(1);
    expect(row?.emailVerified).toBe(false);

    // Better Auth config must NOT contain trustedProviders
    const auth = await getAuth();
    const linking = auth.options.account?.accountLinking as
      | { enabled?: boolean; trustedProviders?: string[] }
      | undefined;
    expect(linking?.trustedProviders).toBeUndefined();
  });
});

describe('Wave R2A: member lifecycle (disable, enable, remove, reset password) & last-owner protection', () => {
  async function setupTeam() {
    process.env.NEXTSTIAN_SETUP_TOKEN = 'setup-token-r2a-lifecycle-0001';
    const ownerRes = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'setup-token-r2a-lifecycle-0001',
          email: 'owner@example.com',
          name: 'Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    const ownerCookie = extractCookieHeader(ownerRes);
    const ownerUser = (await ownerRes.json()).user;

    const adminInv = await (
      await createInvitationRoute(
        makeRequest('/api/admin/invitations', {
          cookie: ownerCookie,
          body: { email: 'admin@example.com', role: 'admin' },
        }),
      )
    ).json();
    const adminAccept = await postInviteRoute(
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
    const memberAccept = await postInviteRoute(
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
    const memberUser = (await memberAccept.json()).user;

    resetRateLimitsForTests();
    return { ownerCookie, ownerUser, adminCookie, adminUser, memberCookie, memberUser };
  }

  it('disables a member transactionally (revokes sessions, API keys, pending invites), blocks all auth paths, and restores on re-enable', async () => {
    const { ownerCookie, adminCookie, adminUser } = await setupTeam();
    const db = getDb();

    // Admin issues an API key and a pending member invitation
    const keyRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: adminCookie,
        body: { name: 'Admin Key', scopes: ['read', 'write'], pathPrefixes: ['content/docs/*'] },
      }),
    );
    expect(keyRes.status).toBe(200);
    const adminKey = await keyRes.json();

    const pendingInv = await (
      await createInvitationRoute(
        makeRequest('/api/admin/invitations', {
          cookie: adminCookie,
          body: { role: 'member' },
        }),
      )
    ).json();

    // Sanity check: active before disable
    expect((await resolvePrincipal(makeRequest('/docs', { cookie: adminCookie }))).kind).toBe('user');
    expect(await verifyToken(adminKey.token)).not.toBeNull();

    // Owner disables Admin
    const disableRes = await patchUserRoleRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: ownerCookie,
        body: { id: adminUser.id, action: 'disable' },
      }),
    );
    expect(disableRes.status).toBe(200);
    const disabledPayload = await disableRes.json();
    expect(disabledPayload.user.disabledAt).toBeTruthy();

    // 1. Existing sessions deleted in DB & resolvePrincipal returns ANONYMOUS_PRINCIPAL
    const remainingSessions = await db
      .select()
      .from(schema.session)
      .where(eq(schema.session.userId, adminUser.id));
    expect(remainingSessions).toHaveLength(0);
    expect(await resolvePrincipal(makeRequest('/docs', { cookie: adminCookie }))).toEqual(
      ANONYMOUS_PRINCIPAL,
    );

    // 2. API key revoked & verifyToken returns null
    expect(await verifyToken(adminKey.token)).toBeNull();

    // 3. Pending invitation issued by disabled user is revoked & cannot be redeemed
    const [invRow] = await db
      .select()
      .from(schema.invitations)
      .where(eq(schema.invitations.id, pendingInv.invitation.id))
      .limit(1);
    expect(invRow?.revokedAt).not.toBeNull();
    const redeemRes = await postInviteRoute(
      makeRequest('/api/auth/invite', {
        body: {
          token: pendingInv.token,
          email: 'from-disabled@example.com',
          name: 'From Disabled',
          password: 'Password12345!',
        },
      }),
    );
    expect(redeemRes.status).toBe(403);

    // 4. Disabled user CANNOT sign in via /api/admin/session (403) OR /api/auth/sign-in/email (403)
    const loginSessionRes = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        body: { email: 'admin@example.com', password: 'AdminPassword123!' },
      }),
    );
    expect(loginSessionRes.status).toBe(403);
    expect(extractCookieHeader(loginSessionRes)).toBe('');

    const loginBetterAuthRes = await betterAuthPost(
      makeRequest('/api/auth/sign-in/email', {
        body: { email: 'admin@example.com', password: 'AdminPassword123!' },
      }),
    );
    expect(loginBetterAuthRes.status).toBe(403);
    expect(
      await db.select().from(schema.session).where(eq(schema.session.userId, adminUser.id)),
    ).toHaveLength(0);

    // 5. Re-enabling the user restores sign-in
    const enableRes = await patchUserRoleRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: ownerCookie,
        body: { id: adminUser.id, action: 'enable' },
      }),
    );
    expect(enableRes.status).toBe(200);
    expect((await enableRes.json()).user.disabledAt).toBeNull();

    resetRateLimitsForTests();
    const loginAfterEnable = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        body: { email: 'admin@example.com', password: 'AdminPassword123!' },
      }),
    );
    expect(loginAfterEnable.status).toBe(200);
  }, 20_000);

  it('protects the last active owner from demotion, disable, and removal, and enforces admin-vs-owner scope', async () => {
    const { ownerCookie, ownerUser, adminCookie, adminUser, memberUser } = await setupTeam();

    // Last active owner cannot be demoted, disabled, or removed (by self or by admin)
    for (const req of [
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: ownerCookie,
        body: { id: ownerUser.id, action: 'role', role: 'member' },
      }),
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: ownerCookie,
        body: { id: ownerUser.id, action: 'disable' },
      }),
      makeRequest('/api/admin/users', {
        method: 'DELETE',
        cookie: ownerCookie,
        body: { id: ownerUser.id },
      }),
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: adminCookie,
        body: { id: ownerUser.id, action: 'disable' },
      }),
      makeRequest('/api/admin/users', {
        method: 'DELETE',
        cookie: adminCookie,
        body: { id: ownerUser.id },
      }),
    ]) {
      const res =
        req.method === 'DELETE' ? await deleteUserRoute(req) : await patchUserRoleRoute(req);
      expect(res.status).toBe(403);
    }

    // Admin cannot reset owner password or remove self
    const adminResetOwner = await patchUserRoleRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: adminCookie,
        body: { id: ownerUser.id, action: 'reset-password', password: 'NewPassword123!' },
      }),
    );
    expect(adminResetOwner.status).toBe(403);

    const adminRemoveSelf = await deleteUserRoute(
      makeRequest('/api/admin/users', {
        method: 'DELETE',
        cookie: adminCookie,
        body: { id: adminUser.id },
      }),
    );
    expect(adminRemoveSelf.status).toBe(403);

    // Admin CAN remove a member
    const removeMemberRes = await deleteUserRoute(
      makeRequest('/api/admin/users', {
        method: 'DELETE',
        cookie: adminCookie,
        body: { id: memberUser.id },
      }),
    );
    expect(removeMemberRes.status).toBe(200);

    const usersAfter = await (
      await listUsersRoute(makeRequest('/api/admin/users', { cookie: ownerCookie }))
    ).json();
    expect(usersAfter.users.map((u: { id: string }) => u.id)).not.toContain(memberUser.id);
  });

  it('resets a member/admin password transactionally: invalidates sessions, revokes API keys & unused invitations, rejects old password, and allows new password', async () => {
    const { ownerCookie, adminCookie, adminUser } = await setupTeam();
    const db = getDb();

    // Admin issues an API key and a pending invitation before password reset
    const adminKeyRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: adminCookie,
        body: { name: 'Compromised Admin Key', scopes: ['read', 'write'], pathPrefixes: ['content/docs/*'] },
      }),
    );
    expect(adminKeyRes.status).toBe(200);
    const adminKey = await adminKeyRes.json();
    expect(await verifyToken(adminKey.token)).not.toBeNull();

    const pendingInvRes = await createInvitationRoute(
      makeRequest('/api/admin/invitations', {
        cookie: adminCookie,
        body: { role: 'member' },
      }),
    );
    expect(pendingInvRes.status).toBe(200);
    const pendingInv = await pendingInvRes.json();

    // Admin session initially valid
    expect((await resolvePrincipal(makeRequest('/docs', { cookie: adminCookie }))).kind).toBe(
      'user',
    );

    const resetRes = await patchUserRoleRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: ownerCookie,
        body: {
          id: adminUser.id,
          action: 'reset-password',
          password: 'ResetTempPassword99!',
        },
      }),
    );
    expect(resetRes.status).toBe(200);

    // 1. Old session immediately invalidated
    expect(await resolvePrincipal(makeRequest('/docs', { cookie: adminCookie }))).toEqual(
      ANONYMOUS_PRINCIPAL,
    );

    // 2. API keys immediately revoked in the same transaction
    expect(await verifyToken(adminKey.token)).toBeNull();

    // 3. Pending invitations created by this user immediately revoked
    const [invRow] = await db
      .select()
      .from(schema.invitations)
      .where(eq(schema.invitations.id, pendingInv.invitation.id))
      .limit(1);
    expect(invRow?.revokedAt).not.toBeNull();
    const redeemRevoked = await postInviteRoute(
      makeRequest('/api/auth/invite', {
        body: {
          token: pendingInv.token,
          email: 'post-reset@example.com',
          name: 'Post Reset',
          password: 'ValidPassword123!',
        },
      }),
    );
    expect(redeemRevoked.status).toBe(403);

    // 4. Old password rejected
    const oldPwdLogin = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        body: { email: 'admin@example.com', password: 'AdminPassword123!' },
      }),
    );
    expect(oldPwdLogin.status).toBe(401);

    // 5. New password succeeds
    const newPwdLogin = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        body: { email: 'admin@example.com', password: 'ResetTempPassword99!' },
      }),
    );
    expect(newPwdLogin.status).toBe(200);
  }, 20_000);
});

describe('Wave R2A: NUL byte rejection, Cache-Control on errors & zero-leak error logging', () => {
  it('rejects NUL bytes with 400 across login, setup, invitations, users, and API keys', async () => {
    process.env.NEXTSTIAN_SETUP_TOKEN = 'setup-token-r2a-nul-byte-tests-1';

    // Setup with NUL in email / name / password -> 400
    const nulSetup = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'setup-token-r2a-nul-byte-tests-1',
          email: 'bad\0email@example.com',
          name: 'Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    expect(nulSetup.status).toBe(400);
    expect(nulSetup.headers.get('cache-control')).toBe('private, no-store');

    // Create valid owner
    const ownerRes = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'setup-token-r2a-nul-byte-tests-1',
          email: 'owner@example.com',
          name: 'Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    const ownerCookie = extractCookieHeader(ownerRes);

    // Login with NUL byte -> 400
    const nulLogin = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        body: { email: 'owner\0@example.com', password: 'OwnerPassword123!' },
      }),
    );
    expect(nulLogin.status).toBe(400);

    // Invitation email with NUL byte -> 400
    const nulInvite = await createInvitationRoute(
      makeRequest('/api/admin/invitations', {
        cookie: ownerCookie,
        body: { email: 'log\0probe@example.com', role: 'member' },
      }),
    );
    expect(nulInvite.status).toBe(400);

    // API key name with NUL byte -> 400
    const nulKey = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: ownerCookie,
        body: { name: 'Bad\0Key', scopes: ['read'], pathPrefixes: ['content/docs/*'] },
      }),
    );
    expect(nulKey.status).toBe(400);

    // Better Auth /api/auth/update-user with NUL byte, blank, or >80-char name -> 400 (never 500)
    const nulUpdateUser = await betterAuthPost(
      makeRequest('/api/auth/update-user', {
        cookie: ownerCookie,
        body: { name: 'Owner\0Injected' },
      }),
    );
    expect(nulUpdateUser.status).toBe(400);

    const longUpdateUser = await betterAuthPost(
      makeRequest('/api/auth/update-user', {
        cookie: ownerCookie,
        body: { name: 'a'.repeat(81) },
      }),
    );
    expect(longUpdateUser.status).toBe(400);

    const blankUpdateUser = await betterAuthPost(
      makeRequest('/api/auth/update-user', {
        cookie: ownerCookie,
        body: { name: '   ' },
      }),
    );
    expect(blankUpdateUser.status).toBe(400);

    // Valid name update trims whitespace and succeeds (200)
    const validUpdateUser = await betterAuthPost(
      makeRequest('/api/auth/update-user', {
        cookie: ownerCookie,
        body: { name: '  Updated Owner  ' },
      }),
    );
    expect(validUpdateUser.status).toBe(200);
    const updatedSession = await (
      await getSessionRoute(makeRequest('/api/admin/session', { cookie: ownerCookie }))
    ).json();
    expect(updatedSession.user.name).toBe('Updated Owner');
  }, 20_000);

  it('adds Cache-Control: private, no-store to all errorResponse outputs and strips Drizzle params/secrets from logs', async () => {
    const docsErrRes = errorResponse(new DocsError('unauthorized', 'Auth required'));
    expect(docsErrRes.status).toBe(401);
    expect(docsErrRes.headers.get('cache-control')).toBe('private, no-store');

    const drizzleLikeError = Object.assign(
      new Error(
        'Failed query: insert into "user" ("email", "password") values ($1, $2)\nparams: secret-user@example.com,scrypt$super-secret-hash',
      ),
      {
        name: 'DrizzleQueryError',
        cause: { code: '22021', message: 'invalid byte sequence' },
      },
    );

    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const internalRes = errorResponse(drizzleLikeError);
      expect(internalRes.status).toBe(500);
      expect(internalRes.headers.get('cache-control')).toBe('private, no-store');

      expect(spy).toHaveBeenCalledTimes(1);
      const loggedArgs = spy.mock.calls[0].map(String).join(' ');
      expect(loggedArgs).not.toContain('secret-user@example.com');
      expect(loggedArgs).not.toContain('scrypt$super-secret-hash');
      expect(loggedArgs).not.toContain('params:');
      expect(loggedArgs).toContain('[22021]');
    } finally {
      spy.mockRestore();
    }

    const sanitizedConn = sanitizeErrorForLog(
      new Error('connect failed postgresql://admin:SuperSecretPass@db.internal:5432/prod'),
    );
    expect(sanitizedConn).not.toContain('SuperSecretPass');
    expect(sanitizedConn).toContain('postgresql://***@db.internal:5432/prod');
  });

  it('atomically reserves login quota under 24 concurrent Promise.all requests (strictly <= threshold 401s, rest 429) and blocks a trailing valid password', async () => {
    process.env.NEXTSTIAN_SETUP_TOKEN = 'setup-token-concurrent-rl-24-reqs';
    process.env.NEXTSTIAN_TRUST_PROXY = '1';
    resetRateLimitsForTests();
    resetAuthCache();

    const setupRes = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'setup-token-concurrent-rl-24-reqs',
          email: 'owner@example.com',
          name: 'Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    expect(setupRes.status).toBe(201);

    // 24 concurrent wrong-password attempts against the exact same account & IP
    const burst = await Promise.all(
      Array.from({ length: 24 }, (_, idx) =>
        signInSessionRoute(
          makeRequest('/api/admin/session', {
            headers: { 'x-forwarded-for': '198.51.100.77' },
            body: { email: 'owner@example.com', password: `WrongBurstPass${idx}!` },
          }),
        ),
      ),
    );

    const statuses = burst.map((r) => r.status);
    const count401 = statuses.filter((s) => s === 401).length;
    const count429 = statuses.filter((s) => s === 429).length;
    expect(count401).toBeGreaterThanOrEqual(1);
    expect(count401).toBeLessThanOrEqual(5);
    expect(count401 + count429).toBe(24);
    expect(count429).toBeGreaterThanOrEqual(19);

    // A valid-password attempt immediately after the exhausted burst must ALSO be blocked with 429
    const trailingValid = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        headers: { 'x-forwarded-for': '198.51.100.77' },
        body: { email: 'owner@example.com', password: 'OwnerPassword123!' },
      }),
    );
    expect(trailingValid.status).toBe(429);

    // After resetting limits, a valid login consumes 0 quota and clears prior failures
    resetRateLimitsForTests();
    for (let i = 0; i < 3; i += 1) {
      const failRes = await signInSessionRoute(
        makeRequest('/api/admin/session', {
          headers: { 'x-forwarded-for': '198.51.100.77' },
          body: { email: 'owner@example.com', password: 'WrongPassword!' },
        }),
      );
      expect(failRes.status).toBe(401);
    }
    const okRes = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        headers: { 'x-forwarded-for': '198.51.100.77' },
        body: { email: 'owner@example.com', password: 'OwnerPassword123!' },
      }),
    );
    expect(okRes.status).toBe(200);

    // 4 more failures still return 401 (proving previous 3 failures were cleared and okRes refunded its slot)
    for (let i = 0; i < 4; i += 1) {
      const failAfterOk = await signInSessionRoute(
        makeRequest('/api/admin/session', {
          headers: { 'x-forwarded-for': '198.51.100.77' },
          body: { email: 'owner@example.com', password: 'WrongPassword!' },
        }),
      );
      expect(failAfterOk.status).toBe(401);
    }
  });

  it('strictly honors NEXTSTIAN_TRUST_PROXY_HEADER=x-real-ip and ignores spoofed X-Forwarded-For headers', async () => {
    process.env.NEXTSTIAN_SETUP_TOKEN = 'setup-token-x-real-ip-header-test';
    process.env.NEXTSTIAN_TRUST_PROXY = '1';
    process.env.NEXTSTIAN_TRUST_PROXY_HEADER = 'x-real-ip';
    resetRateLimitsForTests();
    resetAuthCache();

    expect(
      resolveClientIp(
        new Headers({
          'x-forwarded-for': '203.0.113.99',
          'x-real-ip': '198.51.100.42',
        }),
      ),
    ).toBe('198.51.100.42');

    // Even when rotating X-Forwarded-For AND rotating unknown emails, the fixed X-Real-IP
    // hits the per-IP limit (ipMax=10) on the 11th failure and returns 429.
    for (let i = 1; i <= 10; i += 1) {
      const res = await signInSessionRoute(
        makeRequest('/api/admin/session', {
          headers: {
            'x-forwarded-for': `203.0.113.${i}`,
            'x-real-ip': '198.51.100.42',
          },
          body: { email: `spoof-${i}@example.com`, password: 'WrongPassword123!' },
        }),
      );
      expect(res.status).toBe(401);
    }

    const blocked = await signInSessionRoute(
      makeRequest('/api/admin/session', {
        headers: {
          'x-forwarded-for': '203.0.113.250',
          'x-real-ip': '198.51.100.42',
        },
        body: { email: 'spoof-final@example.com', password: 'WrongPassword123!' },
      }),
    );
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
  });

  it('sanitizes Better Auth custom logger errors so Drizzle params, tokens, and password hashes never leak', () => {
    const logger = createSanitizedAuthLogger();
    const secretToken = 'sess_tok_super_secret_value_999';
    const secretHash = 'scrypt$hidden_password_hash_888';
    const errWithParams = Object.assign(
      new Error(
        `Failed query: insert into "session" ("token", "password") values ($1, $2)\nparams: ${secretToken},${secretHash}`,
      ),
      { name: 'DrizzleQueryError', code: '23505' },
    );

    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      logger.log('error', 'Adapter failure', errWithParams, {
        params: [secretToken, secretHash],
        token: secretToken,
        model: 'session',
      });

      expect(spy).toHaveBeenCalledTimes(1);
      const output = spy.mock.calls[0].map(String).join(' ');
      expect(output).toContain('[Better Auth]');
      expect(output).toContain('[23505]');
      expect(output).not.toContain(secretToken);
      expect(output).not.toContain(secretHash);
      expect(output).not.toContain('params:');
    } finally {
      spy.mockRestore();
    }
  });

  it('routes real Better Auth DB write failures through errorResponse without printing Drizzle params or sensitive values', async () => {
    process.env.NEXTSTIAN_SETUP_TOKEN = 'setup-token-ba-db-err-test-12345';
    const setupRes = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'setup-token-ba-db-err-test-12345',
          email: 'owner@example.com',
          name: 'Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    expect(setupRes.status).toBe(201);
    const createdOwner = (await setupRes.json()).user as { id: string };

    // Install a real PostgreSQL trigger that fails every INSERT into "session"
    const db = getDb();
    await db.execute(sql`
      CREATE OR REPLACE FUNCTION fail_session_insert_for_test() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'simulated session write failure';
      END;
      $$ LANGUAGE plpgsql;
    `);
    await db.execute(sql`
      CREATE TRIGGER trg_fail_session_insert_for_test
      BEFORE INSERT ON "session"
      FOR EACH ROW EXECUTE FUNCTION fail_session_insert_for_test();
    `);

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const res = await betterAuthPost(
        makeRequest('/api/auth/sign-in/email', {
          body: { email: 'owner@example.com', password: 'OwnerPassword123!' },
        }),
      );
      expect(res.status).toBe(500);
      expect(res.headers.get('cache-control')).toBe('private, no-store');

      const allLogged = [
        ...errorSpy.mock.calls.flatMap((call) => call.map(String)),
        ...warnSpy.mock.calls.flatMap((call) => call.map(String)),
      ].join('\n');

      expect(allLogged).toContain('[P0001]');
      expect(allLogged).not.toContain('params:');
      expect(allLogged).not.toContain('# SERVER_ERROR');
      expect(allLogged).not.toContain('Failed query:');
      expect(allLogged).not.toContain('OwnerPassword123!');
      expect(allLogged).not.toContain('owner@example.com');
      expect(allLogged).not.toContain(createdOwner.id);
    } finally {
      await db.execute(sql`DROP TRIGGER IF EXISTS trg_fail_session_insert_for_test ON "session"`).catch(() => undefined);
      await db.execute(sql`DROP FUNCTION IF EXISTS fail_session_insert_for_test()`).catch(() => undefined);
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  }, 20_000);

  it('rejects invalid NEXTSTIAN_TRUST_PROXY_HEADER with a deduplicated warning and warns once when expected proxy headers are absent', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      // 1. Invalid proxy header (e.g. typo x_real_ip) -> warn once, return null, ignore all proxy headers
      process.env.NEXTSTIAN_TRUST_PROXY = '1';
      process.env.NEXTSTIAN_TRUST_PROXY_HEADER = 'x_real_ip';
      resetRateLimitsForTests();

      expect(getTrustedProxyHeader()).toBeNull();
      expect(getTrustedProxyHeader()).toBeNull();
      expect(
        resolveClientIp(
          new Headers({
            'x-forwarded-for': '203.0.113.55',
            'x-real-ip': '198.51.100.42',
          }),
        ),
      ).toBe('direct');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('NEXTSTIAN_TRUST_PROXY_HEADER');

      // 2. Valid x-real-ip mode with missing x-real-ip -> deduplicated warning once, falls back to direct
      warnSpy.mockClear();
      process.env.NEXTSTIAN_TRUST_PROXY_HEADER = 'x-real-ip';
      resetRateLimitsForTests();

      expect(resolveClientIp(new Headers({ 'x-forwarded-for': '203.0.113.77' }))).toBe('direct');
      expect(resolveClientIp(new Headers())).toBe('direct');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('x-real-ip');

      // 3. Default x-forwarded-for mode with missing headers -> deduplicated warning once
      warnSpy.mockClear();
      delete process.env.NEXTSTIAN_TRUST_PROXY_HEADER;
      resetRateLimitsForTests();

      expect(resolveClientIp(new Headers())).toBe('direct');
      expect(resolveClientIp(new Headers())).toBe('direct');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('x-forwarded-for');
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('Wave R1A: cacheControlFor non-empty Authorization header hygiene', () => {
  it('returns private, no-store for requests with invalid, non-Bearer, or revoked Authorization headers while keeping plain anonymous no-store', async () => {
    process.env.NEXTSTIAN_SETUP_TOKEN = 'setup-token-r1a-cache-control-123';
    const setupRes = await postSetupRoute(
      makeRequest('/api/auth/setup', {
        body: {
          setupToken: 'setup-token-r1a-cache-control-123',
          email: 'owner@example.com',
          name: 'Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    expect(setupRes.status).toBe(201);
    const ownerCookie = extractCookieHeader(setupRes);

    // Issue and immediately revoke an API key
    const issued = await (
      await issueKeyRoute(
        makeRequest('/api/admin/keys', {
          cookie: ownerCookie,
          body: { name: 'Revoked Cache Key', scopes: ['read'], pathPrefixes: ['*'] },
        }),
      )
    ).json();
    const revokeRes = await revokeKeyRoute(
      makeRequest('/api/admin/keys', {
        method: 'DELETE',
        cookie: ownerCookie,
        body: { id: issued.key.id },
      }),
    );
    expect(revokeRes.status).toBe(200);

    // 1. Invalid Bearer token -> anonymous principal, but cacheControlFor MUST be private, no-store
    const invalidBearerPrincipal = await resolvePrincipal(
      makeRequest('/api/admin/spaces', {
        headers: { authorization: 'Bearer sk_doc_does_not_exist_12345' },
      }),
    );
    expect(invalidBearerPrincipal).toEqual(ANONYMOUS_PRINCIPAL);
    expect(cacheControlFor(invalidBearerPrincipal)).toBe('private, no-store');

    // 2. Revoked Bearer token -> anonymous principal, cacheControlFor MUST be private, no-store
    const revokedBearerPrincipal = await resolvePrincipal(
      makeRequest('/api/admin/spaces', {
        headers: { authorization: `Bearer ${issued.token}` },
      }),
    );
    expect(revokedBearerPrincipal).toEqual(ANONYMOUS_PRINCIPAL);
    expect(cacheControlFor(revokedBearerPrincipal)).toBe('private, no-store');

    // 3. Non-Bearer non-empty Authorization header -> private, no-store
    const basicAuthPrincipal = await resolvePrincipal(
      makeRequest('/api/admin/spaces', {
        headers: { authorization: 'Basic dXNlcjpwYXNz' },
      }),
    );
    expect(basicAuthPrincipal).toEqual(ANONYMOUS_PRINCIPAL);
    expect(cacheControlFor(basicAuthPrincipal)).toBe('private, no-store');

    // 4. Plain anonymous request without Authorization header still gets no-store (singleton not polluted)
    const plainAnonPrincipal = await resolvePrincipal(makeRequest('/api/admin/spaces'));
    expect(plainAnonPrincipal).toEqual(ANONYMOUS_PRINCIPAL);
    expect(cacheControlFor(plainAnonPrincipal)).toBe('no-store');
    expect(cacheControlFor(ANONYMOUS_PRINCIPAL)).toBe('no-store');
  }, 20_000);
});
