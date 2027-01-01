import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GET as listKeysRoute,
  PATCH as patchKeyRoute,
  POST as issueKeyRoute,
  PUT as updateKeyRoute,
} from '@/app/api/admin/keys/route';
import { POST as mcpPost } from '@/app/api/mcp/route';
import { POST as postSetupRoute } from '@/app/api/auth/setup/route';
import { GET as pagesGet } from '@/app/api/v1/pages/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { remindExpiringKeys } from '@/lib/auth/key-expiry';
import { API_KEY_EXPIRED_MESSAGE, verifyToken } from '@/lib/auth/keys';
import { resolvePrincipal } from '@/lib/auth/principal';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { createUserPrincipal } from '@/lib/auth/types';
import { listInbox } from '@/lib/collab/inbox';
import { closeDb, getDb, resetDbForTests, schema } from '@/lib/db';

const ORIGIN = 'http://127.0.0.1:3000';
const DAY_MS = 86_400_000;

function request(
  path: string,
  options: { method?: string; body?: unknown; cookie?: string; token?: string } = {},
) {
  const headers = new Headers({ host: '127.0.0.1:3000' });
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.token) headers.set('authorization', `Bearer ${options.token}`);
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  return new Request(`${ORIGIN}${path}`, {
    method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

interface IssuedKey {
  token: string;
  key: { id: string; writeMode: string; expiresAt?: string; expired: boolean };
}

let cookie = '';

async function issue(extra: Record<string, unknown> = {}) {
  const response = await issueKeyRoute(
    request('/api/admin/keys', { cookie, body: { name: 'agent', scopes: ['read', 'write'], pathPrefixes: ['*'], ...extra } }),
  );
  return { status: response.status, body: (await response.json()) as IssuedKey & { message?: string } };
}

const row = async (id: string) => (await getDb().select().from(schema.apiKeys).where(eq(schema.apiKeys.id, id)))[0];

const setExpiry = (id: string, expiresAt: Date | null) =>
  getDb().update(schema.apiKeys).set({ expiresAt }).where(eq(schema.apiKeys.id, id));

async function ownerPrincipal() {
  const [owner] = await getDb().select().from(schema.user).where(eq(schema.user.email, 'owner@example.com'));
  return createUserPrincipal({ id: owner.id, email: owner.email, name: owner.name, role: 'owner' });
}

const mcpList = (token: string) =>
  mcpPost(
    new Request(`${ORIGIN}/api/mcp`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:3000',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
  );

beforeEach(async () => {
  vi.stubEnv('BETTER_AUTH_SECRET', 'key-expiry-test-secret-nextstian-0000001');
  vi.stubEnv('NEXTSTIAN_SETUP_TOKEN', 'setup-token-for-key-expiry-tests');
  resetAuthCache();
  resetRateLimitsForTests();
  await resetDbForTests({ dataDir: 'memory://' });
  const response = await postSetupRoute(
    request('/api/auth/setup', {
      body: { setupToken: 'setup-token-for-key-expiry-tests', email: 'owner@example.com', name: 'Owner', password: 'OwnerPassword123!' },
    }),
  );
  expect(response.status).toBe(201);
  cookie = response.headers
    .getSetCookie()
    .map((item) => item.split(';')[0])
    .join('; ');
});

afterAll(async () => {
  vi.unstubAllEnvs();
  resetAuthCache();
  await closeDb();
});

describe('API key defaults', () => {
  it('issues a one-year key that proposes its writes when nothing is chosen', async () => {
    const before = Date.now();
    const { status, body } = await issue();
    expect(status).toBe(200);
    expect(body.key.writeMode).toBe('propose');
    const lifetime = new Date(body.key.expiresAt!).getTime() - before;
    expect(Math.abs(lifetime - 365 * DAY_MS)).toBeLessThan(60_000);
    expect(body.key.expired).toBe(false);
  });

  it('accepts 30 and 90 days or no expiry, and rejects anything else', async () => {
    const thirty = await issue({ expiresInDays: 30 });
    expect(new Date(thirty.body.key.expiresAt!).getTime() - Date.now()).toBeGreaterThan(29 * DAY_MS);
    const never = await issue({ expiresInDays: null, writeMode: 'direct' });
    expect(never.body.key.expiresAt).toBeUndefined();
    expect(never.body.key.writeMode).toBe('direct');
    expect((await row(never.body.key.id)).expiresAt).toBeNull();
    for (const bad of [7, '30', 0, 3650]) {
      expect((await issue({ expiresInDays: bad })).status).toBe(400);
    }
  });

  it('keeps the write mode of an existing key when an edit leaves it out', async () => {
    const { body } = await issue({ writeMode: 'direct' });
    const response = await updateKeyRoute(
      request('/api/admin/keys', {
        method: 'PUT',
        cookie,
        body: { id: body.key.id, name: 'renamed', scopes: ['read', 'write'], pathPrefixes: ['*'] },
      }),
    );
    expect(response.status).toBe(200);
    expect((await row(body.key.id)).writeMode).toBe('direct');
  });
});

describe('expired API keys', () => {
  it('are refused by REST and MCP with the reason, and marked in the key list', async () => {
    const { body } = await issue({ expiresInDays: 30 });
    expect((await pagesGet(request('/api/v1/pages', { token: body.token }))).status).toBe(200);
    await setExpiry(body.key.id, new Date(Date.now() - 1000));

    await expect(verifyToken(body.token)).rejects.toThrow(API_KEY_EXPIRED_MESSAGE);
    const rest = await pagesGet(request('/api/v1/pages', { token: body.token }));
    expect(rest.status).toBe(401);
    expect(await rest.json()).toMatchObject({ error: 'unauthorized', message: API_KEY_EXPIRED_MESSAGE });
    const mcp = await mcpList(body.token);
    expect(mcp.status).toBe(401);
    expect(await mcp.json()).toMatchObject({ error: 'unauthorized', message: API_KEY_EXPIRED_MESSAGE });
    expect(mcp.headers.get('www-authenticate')).toContain('error="invalid_token"');

    // Pages and sockets pass bare headers; they treat the key as no one rather than failing.
    const anonymous = await resolvePrincipal(new Headers({ authorization: `Bearer ${body.token}` }));
    expect(anonymous.kind).toBe('anonymous');

    const listed = (await (await listKeysRoute(request('/api/admin/keys', { cookie }))).json()) as {
      keys: IssuedKey['key'][];
    };
    expect(listed.keys.find((key) => key.id === body.key.id)?.expired).toBe(true);
  });

  it('keeps working for keys without an expiry, such as those issued before expiry existed', async () => {
    const { body } = await issue();
    await setExpiry(body.key.id, null);
    expect(await verifyToken(body.token)).not.toBeNull();
  });
});

describe('rotating a key with an expiry', () => {
  const rotate = async (id: string) => {
    const response = await patchKeyRoute(request('/api/admin/keys', { method: 'PATCH', cookie, body: { id, action: 'rotate' } }));
    expect(response.status).toBe(200);
    return (await response.json()) as IssuedKey;
  };

  it('restarts the same lifetime from the rotation, even after expiry, and keeps no-expiry keys open-ended', async () => {
    const { body } = await issue({ expiresInDays: 90 });
    const issuedAt = Date.now() - 100 * DAY_MS;
    await getDb()
      .update(schema.apiKeys)
      .set({ createdAt: new Date(issuedAt), expiresAt: new Date(issuedAt + 90 * DAY_MS) })
      .where(eq(schema.apiKeys.id, body.key.id));

    const rotated = await rotate(body.key.id);
    const lifetime = new Date(rotated.key.expiresAt!).getTime() - Date.now();
    expect(Math.abs(lifetime - 90 * DAY_MS)).toBeLessThan(60_000);
    expect(await verifyToken(rotated.token)).not.toBeNull();

    const again = await rotate(body.key.id);
    expect(Math.abs(new Date(again.key.expiresAt!).getTime() - Date.now() - 90 * DAY_MS)).toBeLessThan(60_000);

    const never = await issue({ expiresInDays: null });
    expect((await rotate(never.body.key.id)).key.expiresAt).toBeUndefined();
  });
});

describe('expiry reminders', () => {
  it('tell the owner once within seven days of expiry and drop the notice after rotation', async () => {
    const soon = await issue({ expiresInDays: 30 });
    const later = await issue({ expiresInDays: 30 });
    await setExpiry(soon.body.key.id, new Date(Date.now() + 5 * DAY_MS));
    await setExpiry(later.body.key.id, new Date(Date.now() + 8 * DAY_MS));

    expect(await remindExpiringKeys()).toBe(1);
    await remindExpiringKeys();
    const owner = await ownerPrincipal();
    let inbox = await listInbox(owner);
    expect(inbox.items.filter((item) => item.type === 'api_key_expiry')).toHaveLength(1);
    expect(inbox.items[0]).toMatchObject({ url: '/keys' });
    expect(inbox.items[0].text).toContain('5 天内过期');

    const rows = await getDb().select().from(schema.notifications).where(eq(schema.notifications.type, 'api_key_expiry'));
    expect(rows).toHaveLength(1);

    await patchKeyRoute(
      request('/api/admin/keys', { method: 'PATCH', cookie, body: { id: soon.body.key.id, action: 'rotate' } }),
    );
    inbox = await listInbox(owner);
    expect(inbox.items.filter((item) => item.type === 'api_key_expiry')).toHaveLength(0);
  });
});
