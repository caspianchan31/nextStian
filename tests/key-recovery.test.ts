import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE as revokeKeyRoute, GET as listKeysRoute, POST as issueKeyRoute } from '@/app/api/admin/keys/route';
import { POST as revealRoute, PUT as storeRoute } from '@/app/api/admin/keys/secret/route';
import { POST as createInvitationRoute } from '@/app/api/admin/invitations/route';
import { POST as postInviteRoute } from '@/app/api/auth/invite/route';
import { POST as postSetupRoute } from '@/app/api/auth/setup/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { openKeySecret, sealKeySecret } from '@/lib/auth/key-secret';
import { verifyToken } from '@/lib/auth/keys';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { closeDb, getDb, resetDbForTests, schema } from '@/lib/db';

const ORIGIN = 'http://127.0.0.1:3000';

function request(
  path: string,
  options: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {},
) {
  const headers = new Headers({ host: '127.0.0.1:3000', ...options.headers });
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  return new Request(`${ORIGIN}${path}`, {
    method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

const cookieOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((item) => item.split(';')[0])
    .join('; ');

async function setupOwner() {
  const response = await postSetupRoute(
    request('/api/auth/setup', {
      body: { setupToken: 'setup-token-for-recovery', email: 'owner@example.com', name: 'Owner', password: 'OwnerPassword123!' },
    }),
  );
  expect(response.status).toBe(201);
  return cookieOf(response);
}

async function invite(ownerCookie: string, email: string, role: 'admin' | 'member') {
  const created = await createInvitationRoute(
    request('/api/admin/invitations', { cookie: ownerCookie, body: { email, role } }),
  );
  const { token } = await created.json();
  const accepted = await postInviteRoute(
    request('/api/auth/invite', { body: { token, email, name: role, password: 'InvitedPassword123!' } }),
  );
  expect(accepted.status).toBeLessThan(300);
  return cookieOf(accepted);
}

async function issue(cookie: string) {
  const response = await issueKeyRoute(
    request('/api/admin/keys', { cookie, body: { name: 'agent', scopes: ['read'], pathPrefixes: ['*'] } }),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { token: string; key: { id: string; recoverable: boolean } };
}

const reveal = (id: string, options: { cookie?: string; headers?: Record<string, string> }) =>
  revealRoute(request('/api/admin/keys/secret', { ...options, body: { id } }));

const store = (id: string, token: string, cookie: string) =>
  storeRoute(request('/api/admin/keys/secret', { method: 'PUT', cookie, body: { id, token } }));

const storedRow = async (id: string) =>
  (await getDb().select().from(schema.apiKeys).where(eq(schema.apiKeys.id, id)))[0];

const revealEvents = async () =>
  (await getDb().select().from(schema.auditEvents)).filter((event) => event.eventType === 'api_key.secret_revealed');

/** A live OAuth access token for the same user as the given key. */
async function seedOAuthToken(keyId: string) {
  const token = `nt_oat_${randomBytes(32).toString('base64url')}`;
  const { userId } = await storedRow(keyId);
  await getDb().insert(schema.oauthClients).values({
    id: 'client_recovery',
    name: 'client',
    redirectUris: ['http://127.0.0.1/callback'],
    allowedScopes: ['read'],
  });
  await getDb().insert(schema.oauthAccessTokens).values({
    id: 'oat_recovery',
    tokenHash: createHash('sha256').update(token).digest('hex'),
    tokenPrefix: token.slice(0, 11),
    familyId: 'family_recovery',
    clientId: 'client_recovery',
    userId,
    scopes: ['read'],
    spaceIds: ['space_main'],
    pathPrefixes: ['space:space_main:'],
    expiresAt: new Date(Date.now() + 60_000),
  });
  return token;
}

beforeEach(async () => {
  vi.stubEnv('BETTER_AUTH_SECRET', 'key-recovery-test-secret-nextstian-000001');
  vi.stubEnv('NEXTSTIAN_SETUP_TOKEN', 'setup-token-for-recovery');
  resetAuthCache();
  resetRateLimitsForTests();
  await resetDbForTests({ dataDir: 'memory://' });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  resetAuthCache();
  await closeDb();
});

describe('API key secret encryption', () => {
  it('round-trips only for the same key id and server secret', () => {
    const sealed = sealKeySecret('key_a', 'sk_doc_secret');
    expect(sealed).not.toContain('sk_doc_secret');
    expect(sealKeySecret('key_a', 'sk_doc_secret')).not.toBe(sealed);
    expect(openKeySecret('key_a', sealed)).toBe('sk_doc_secret');
    expect(openKeySecret('key_b', sealed)).toBeNull();
    const [version, iv, tag, data] = sealed.split('.');
    expect(openKeySecret('key_a', [version, iv, tag.slice(0, 6), data].join('.'))).toBeNull();
    expect(openKeySecret('key_a', 'not-a-ciphertext')).toBeNull();
    vi.stubEnv('BETTER_AUTH_SECRET', 'key-recovery-test-secret-nextstian-000002');
    expect(openKeySecret('key_a', sealed)).toBeNull();
  });
});

describe('API key recovery', () => {
  it('gives the plaintext back to the creator from any session and audits it without the secret', async () => {
    const owner = await setupOwner();
    const { token, key } = await issue(owner);
    expect(key.recoverable).toBe(true);
    expect((await storedRow(key.id)).secretCiphertext).not.toContain(token);

    const response = await reveal(key.id, { cookie: owner });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ token });

    const events = await revealEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorType: 'user', targetId: key.id });
    expect(JSON.stringify(events)).not.toContain(token);

    const list = await (await listKeysRoute(request('/api/admin/keys', { cookie: owner }))).text();
    expect(list).not.toContain(token);
    expect(list).not.toContain((await storedRow(key.id)).secretCiphertext);
  });

  it('refuses other users including owner and admin', async () => {
    const owner = await setupOwner();
    const admin = await invite(owner, 'admin@example.com', 'admin');
    const member = await invite(owner, 'member@example.com', 'member');
    const { token, key } = await issue(member);

    for (const cookie of [owner, admin]) {
      const response = await reveal(key.id, { cookie });
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(token);
      expect((await store(key.id, token, cookie)).status).toBe(404);
    }
    expect((await reveal(key.id, { cookie: member })).status).toBe(200);
  });

  it('accepts only a same-origin login session, never an API key or OAuth bearer token', async () => {
    const owner = await setupOwner();
    const { token, key } = await issue(owner);
    const oauthToken = await seedOAuthToken(key.id);
    expect((await verifyToken(oauthToken))?.kind).toBe('api_key');

    expect((await reveal(key.id, {})).status).toBe(401);
    for (const bearer of [token, oauthToken]) {
      const headers = { authorization: `Bearer ${bearer}` };
      expect((await reveal(key.id, { headers })).status).toBe(401);
      expect((await reveal(key.id, { headers, cookie: owner })).status).toBe(401);
    }
    const foreignHeaders: Record<string, string>[] = [{ origin: 'https://evil.example' }, { 'sec-fetch-site': 'cross-site' }];
    for (const headers of foreignHeaders) {
      expect((await reveal(key.id, { cookie: owner, headers })).status).toBe(403);
    }
    expect(await revealEvents()).toHaveLength(0);
  });

  it('stops after revocation and tells the browser its copy is useless', async () => {
    const owner = await setupOwner();
    const { token, key } = await issue(owner);
    await revokeKeyRoute(request('/api/admin/keys', { method: 'DELETE', cookie: owner, body: { id: key.id } }));
    expect((await reveal(key.id, { cookie: owner })).status).toBe(404);
    expect((await store(key.id, token, owner)).status).toBe(400);
  });

  it('backfills an old key from its browser copy and rejects a wrong plaintext', async () => {
    const owner = await setupOwner();
    const { token, key } = await issue(owner);
    await getDb().update(schema.apiKeys).set({ secretCiphertext: null }).where(eq(schema.apiKeys.id, key.id));
    expect((await reveal(key.id, { cookie: owner })).status).toBe(404);

    expect((await store(key.id, `${token}x`, owner)).status).toBe(400);
    expect((await storedRow(key.id)).secretCiphertext).toBeNull();

    expect((await store(key.id, token, owner)).status).toBe(200);
    expect(await (await reveal(key.id, { cookie: owner })).json()).toEqual({ token });
  });

  it('never returns a ciphertext moved from another key, or one sealed with a replaced secret', async () => {
    const owner = await setupOwner();
    const first = await issue(owner);
    const second = await issue(owner);
    await getDb()
      .update(schema.apiKeys)
      .set({ secretCiphertext: (await storedRow(first.key.id)).secretCiphertext })
      .where(eq(schema.apiKeys.id, second.key.id));
    expect((await reveal(second.key.id, { cookie: owner })).status).toBe(422);

    await getDb()
      .update(schema.apiKeys)
      .set({ secretCiphertext: sealKeySecret(second.key.id, first.token) })
      .where(eq(schema.apiKeys.id, second.key.id));
    expect((await reveal(second.key.id, { cookie: owner })).status).toBe(422);
  });
});
