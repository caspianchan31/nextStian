import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { closeDb, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { createUserPrincipal, type UserRole } from '@/lib/auth/types';
import { issueKey } from '@/lib/auth/keys';
import {
  createAuthorizationCode,
  redeemAuthorizationCode,
  refreshOAuthToken,
  registerOAuthClient,
} from '@/lib/auth/oauth';
import {
  capUnusedOAuthClients,
  listOAuthClients,
  pruneUnusedOAuthClients,
  resetOAuthPruneScheduleForTests,
  revokeOAuthClient,
} from '@/lib/auth/oauth-admin';
import { verifyToken } from '@/lib/auth/keys';
import { OAUTH_REGISTER_GLOBAL_MAX, resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { POST as setupPOST } from '@/app/api/auth/setup/route';
import { DELETE as adminDELETE, GET as adminGET } from '@/app/api/admin/oauth-clients/route';
import { POST as registerPOST } from '@/app/api/oauth/register/route';
import { POST as tokenPOST } from '@/app/api/oauth/token/route';
import { GET as authorizeGET } from '@/app/api/oauth/authorize/route';

const user = (id: string, role: UserRole) =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });
const owner = user('owner-user', 'owner');
const admin = user('admin-user', 'admin');
const member = user('member-user', 'member');

let db: AppDb;

async function authorize(clientId: string, redirectUri: string, as = member) {
  const verifier = 'v-' + 'a'.repeat(50);
  const code = await createAuthorizationCode({
    clientId,
    user: as,
    redirectUri,
    codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
    scopes: ['read', 'offline_access'],
  });
  return { code, verifier, redeem: () => redeemAuthorizationCode({ code, clientId, redirectUri, codeVerifier: verifier }) };
}

async function register(name: string, port = 43200) {
  return registerOAuthClient({ name, redirectUris: [`http://127.0.0.1:${port}/callback`] });
}

const adminRequest = (method = 'GET', body?: unknown, headers: Record<string, string> = {}) =>
  new Request('http://127.0.0.1:3000/api/admin/oauth-clients', {
    method,
    headers: { host: '127.0.0.1:3000', 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const registerRequest = (body: string, headers: Record<string, string> = {}) =>
  new Request('http://127.0.0.1:3000/api/oauth/register', {
    method: 'POST',
    headers: { host: '127.0.0.1:3000', 'content-type': 'application/json', ...headers },
    body,
  });
const validMetadata = JSON.stringify({ client_name: 'DCR', redirect_uris: ['http://127.0.0.1:43999/callback'] });

describe('OAuth client administration', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetRateLimitsForTests();
    resetOAuthPruneScheduleForTests();
    db = await resetDbForTests({ dataDir: 'memory://' });
    await db.insert(schema.user).values(
      [owner, admin, member].map((item) => ({ id: item.userId, name: item.name, email: item.email, role: item.role })),
    );
    await db.insert(schema.spaceMembers).values({ spaceId: 'space_main', userId: member.userId, role: 'viewer' });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await closeDb();
  });

  it.each([
    ['owner', 200],
    ['admin', 200],
    ['member', 403],
  ] as const)('enforces the live instance role on list and revoke for a %s session', async (role, status) => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'oauth-admin-test-secret-nextstian-v12');
    vi.stubEnv('NEXTSTIAN_SETUP_TOKEN', 'oauth-admin-test-setup-token-v12');
    vi.stubEnv('NEXTSTIAN_SKIP_STARTER_SEED', '1');
    resetAuthCache();
    db = await resetDbForTests({ dataDir: 'memory://' });
    const setup = await setupPOST(
      new Request('http://127.0.0.1:3000/api/auth/setup', {
        method: 'POST',
        headers: { host: '127.0.0.1:3000', 'content-type': 'application/json' },
        body: JSON.stringify({
          setupToken: 'oauth-admin-test-setup-token-v12',
          email: 'session@example.com',
          name: 'Session User',
          password: 'SessionPassword123!',
        }),
      }),
    );
    expect(setup.status).toBe(201);
    const cookie = setup.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    await db.update(schema.user).set({ role }).where(eq(schema.user.email, 'session@example.com'));
    const client = await register('Role Check');

    expect((await adminGET(adminRequest('GET', undefined, { cookie }))).status).toBe(status);
    const revoke = await adminDELETE(
      adminRequest('DELETE', { id: client.clientId }, { cookie, origin: 'http://127.0.0.1:3000' }),
    );
    expect(revoke.status).toBe(status);
    const [row] = await db.select().from(schema.oauthClients).where(eq(schema.oauthClients.id, client.clientId));
    expect(row.revokedAt !== null).toBe(status === 200);
  });

  it('rejects anonymous callers, API keys, OAuth tokens and cross origin requests', async () => {
    const client = await register('Bearer Check');
    const grant = await authorize(client.clientId, client.redirectUris[0], owner);
    const tokens = await grant.redeem();
    const key = await issueKey(owner, { name: 'admin key', scopes: ['read', 'admin'], pathPrefixes: ['*'], writeMode: 'direct' });
    const attempts: Record<string, string>[] = [
      {},
      { authorization: `Bearer ${tokens.access_token}` },
      { authorization: `Bearer ${key.token}` },
    ];
    for (const headers of attempts) {
      expect((await adminGET(adminRequest('GET', undefined, headers))).status).toBe(401);
      expect((await adminDELETE(adminRequest('DELETE', { id: client.clientId }, headers))).status).toBe(401);
    }
    const crossOrigin = await adminDELETE(
      adminRequest('DELETE', { id: client.clientId }, { origin: 'https://evil.example.com' }),
    );
    expect(crossOrigin.status).toBe(403);
    expect(await verifyToken(tokens.access_token)).not.toBeNull();
  });

  it('lists grants and authorizing users without exposing token material', async () => {
    const unused = await register('Unused', 43201);
    const used = await register('Used', 43202);
    const tokens = await (await authorize(used.clientId, used.redirectUris[0])).redeem();
    await refreshOAuthToken({ refreshToken: tokens.refresh_token, clientId: used.clientId });
    await verifyToken(tokens.access_token);

    const page = await listOAuthClients();
    expect(page.total).toBe(2);
    expect(page.clients.map((item) => item.id)).toEqual([used.clientId, unused.clientId]);
    expect(page.clients[0]).toMatchObject({
      registration: 'dynamic',
      activeGrants: 1,
      users: [{ id: member.userId, email: member.email }],
    });
    expect(page.clients[0].lastUsedAt).not.toBeNull();
    expect(page.clients[1]).toMatchObject({ activeGrants: 0, users: [], lastUsedAt: null });
    expect(JSON.stringify(page)).not.toMatch(/nt_oat_|nt_ort_|code_[A-Za-z0-9_-]{20}|Hash/);
    await expect(listOAuthClients({ offset: -1 })).rejects.toThrow('offset');
    await expect(listOAuthClients({ offset: Number.NaN })).rejects.toThrow('offset');
  });

  it('invalidates issued access tokens, refresh tokens and pending codes on revoke', async () => {
    const target = await register('Target', 43203);
    const other = await register('Other', 43204);
    const first = await (await authorize(target.clientId, target.redirectUris[0])).redeem();
    const second = await (await authorize(target.clientId, target.redirectUris[0], owner)).redeem();
    const bystander = await (await authorize(other.clientId, other.redirectUris[0])).redeem();
    const pending = await authorize(target.clientId, target.redirectUris[0]);
    expect(await verifyToken(first.access_token)).not.toBeNull();

    const result = await revokeOAuthClient(admin, target.clientId);
    expect(result).toMatchObject({ revokedAccessTokens: 2, revokedRefreshTokens: 2 });

    for (const tokens of [first, second]) {
      expect(await verifyToken(tokens.access_token)).toBeNull();
      const response = await tokenPOST(
        new Request('http://127.0.0.1:3000/api/oauth/token', {
          method: 'POST',
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: target.clientId,
            refresh_token: tokens.refresh_token,
          }),
        }),
      );
      expect(response.status).toBe(401);
      expect((await response.json()).error).toBe('invalid_client');
    }
    await expect(pending.redeem()).rejects.toThrow('Invalid OAuth client');
    await expect(authorize(target.clientId, target.redirectUris[0])).rejects.toThrow('Unknown OAuth client');
    expect(await verifyToken(bystander.access_token)).not.toBeNull();

    const tokenRows = await db
      .select()
      .from(schema.oauthAccessTokens)
      .where(eq(schema.oauthAccessTokens.clientId, target.clientId));
    expect(tokenRows.every((row) => row.revokedAt !== null)).toBe(true);
    expect(await revokeOAuthClient(admin, target.clientId)).toMatchObject({
      revokedAt: result.revokedAt,
      revokedAccessTokens: 0,
    });
    await expect(revokeOAuthClient(admin, 'client_missing')).rejects.toThrow('not found');
    expect((await listOAuthClients()).clients.at(-1)).toMatchObject({ id: target.clientId, activeGrants: 0 });
  });

  it('shows an error instead of a login redirect for a revoked client', async () => {
    const client = await register('Loop Check', 43205);
    await revokeOAuthClient(admin, client.clientId);
    const query = new URLSearchParams({
      client_id: client.clientId,
      redirect_uri: client.redirectUris[0],
      response_type: 'code',
      code_challenge: 'x'.repeat(43),
      code_challenge_method: 'S256',
      scope: 'read',
    });
    const response = await authorizeGET(
      new Request(`http://127.0.0.1:3000/api/oauth/authorize?${query}`, { headers: { host: '127.0.0.1:3000' } }),
    );
    expect(response.status).toBe(400);
    expect(response.headers.get('location')).toBeNull();
  });

  it('leaves no usable token when revocation races a code exchange and a refresh', async () => {
    const client = await register('Race', 43230);
    const tokens = await (await authorize(client.clientId, client.redirectUris[0])).redeem();
    const pending = await authorize(client.clientId, client.redirectUris[0], owner);

    const [exchanged, refreshed] = await Promise.allSettled([
      pending.redeem(),
      refreshOAuthToken({ refreshToken: tokens.refresh_token, clientId: client.clientId }),
      revokeOAuthClient(admin, client.clientId),
    ]).then((results) => {
      expect(results[2].status).toBe('fulfilled');
      return [results[0], results[1]] as const;
    });

    for (const result of [exchanged, refreshed]) {
      if (result.status !== 'fulfilled') continue;
      const issued = result.value as { access_token: string; refresh_token: string };
      expect(await verifyToken(issued.access_token)).toBeNull();
      await expect(
        refreshOAuthToken({ refreshToken: issued.refresh_token, clientId: client.clientId }),
      ).rejects.toThrow('Invalid OAuth client');
    }
    expect(await verifyToken(tokens.access_token)).toBeNull();
  });

  it('prunes only stale dynamic clients that never held a token', async () => {
    const stale = await register('Stale', 43206);
    const used = await register('Once Used', 43207);
    const pending = await register('Pending', 43208);
    const revoked = await register('Revoked', 43209);
    const manual = await registerOAuthClient({
      name: 'Manual',
      redirectUris: ['http://127.0.0.1:43210/callback'],
      createdBy: owner.userId,
    });
    await (await authorize(used.clientId, used.redirectUris[0])).redeem();
    await authorize(pending.clientId, pending.redirectUris[0]);
    await revokeOAuthClient(admin, revoked.clientId);
    await db.update(schema.oauthClients).set({ createdAt: new Date(Date.now() - 48 * 3600 * 1000) });
    const fresh = await register('Fresh', 43211);

    expect(await pruneUnusedOAuthClients()).toBe(1);
    const remaining = (await db.select({ id: schema.oauthClients.id }).from(schema.oauthClients)).map((row) => row.id);
    expect(remaining).not.toContain(stale.clientId);
    expect(remaining.sort()).toEqual(
      [used.clientId, pending.clientId, revoked.clientId, manual.clientId, fresh.clientId].sort(),
    );
    expect(await pruneUnusedOAuthClients(new Date(Date.now() + 6 * 60_000))).toBe(1);
  });

  it('runs cleanup during registration', async () => {

    const stale = await register('Stale', 43212);
    await db.update(schema.oauthClients).set({ createdAt: new Date(Date.now() - 48 * 3600 * 1000) });
    expect((await registerPOST(registerRequest(validMetadata))).status).toBe(201);
    const rows = await db.select().from(schema.oauthClients);
    expect(rows.map((row) => row.id)).not.toContain(stale.clientId);
    expect(rows).toHaveLength(1);
  });

  it('evicts the oldest unused registrations past the grace period when over the cap', async () => {
    const clients = [];
    for (let index = 0; index < 4; index += 1) clients.push(await register(`Flood ${index}`, 43220 + index));
    for (const [index, client] of clients.slice(0, 3).entries()) {
      await db
        .update(schema.oauthClients)
        .set({ createdAt: new Date(Date.now() - (6 - index) * 3600 * 1000) })
        .where(eq(schema.oauthClients.id, client.clientId));
    }

    expect(await capUnusedOAuthClients(new Date(), 10)).toBe(0);
    expect(await capUnusedOAuthClients(new Date(), 3)).toBe(2);
    const remaining = (await db.select({ id: schema.oauthClients.id }).from(schema.oauthClients)).map((row) => row.id);
    expect(remaining.sort()).toEqual([clients[2].clientId, clients[3].clientId].sort());
    expect(await capUnusedOAuthClients(new Date(), 1)).toBe(1);
  });

  it('rate limits registration with one shared bucket when no proxy is trusted', async () => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      expect((await registerPOST(registerRequest(validMetadata, { 'x-forwarded-for': `10.0.0.${attempt}` }))).status).toBe(201);
    }
    const blocked = await registerPOST(registerRequest(validMetadata, { 'x-forwarded-for': '10.9.9.9' }));
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await db.select().from(schema.oauthClients)).toHaveLength(30);
  });

  it('rate limits per trusted client IP and across rotating sources', async () => {
    vi.stubEnv('NEXTSTIAN_TRUST_PROXY', '1');
    const attempt = (ip: string) => registerPOST(registerRequest('{', { 'x-forwarded-for': ip }));
    for (let index = 0; index < 10; index += 1) expect((await attempt('10.0.0.1')).status).toBe(400);
    expect((await attempt('10.0.0.1')).status).toBe(429);
    for (let index = 10; index < OAUTH_REGISTER_GLOBAL_MAX; index += 1) {
      expect((await attempt(`10.1.${Math.floor(index / 200)}.${index % 200}`)).status).toBe(400);
    }
    expect((await attempt('10.2.0.1')).status).toBe(429);
  });

  it('rejects oversized and malformed metadata without leaking internals', async () => {
    for (const body of ['null', '[]', '{', JSON.stringify({ client_name: 'x'.repeat(40_000) })]) {
      const response = await registerPOST(registerRequest(body));
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('invalid_client_metadata');
    }
    const oauth = await import('@/lib/auth/oauth');
    vi.spyOn(oauth, 'registerOAuthClient').mockRejectedValue(new Error('Failed query: insert\nparams: secret-value'));
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await registerPOST(registerRequest(validMetadata));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('secret-value');
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain('secret-value');
  });
});
