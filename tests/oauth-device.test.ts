import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { GET as metadataGET } from '@/app/.well-known/oauth-authorization-server/route';
import { DELETE as grantsDelete, GET as grantsGet, PATCH as grantsPatch } from '@/app/api/admin/oauth-grants/route';
import { POST as deviceAuthorizationPOST } from '@/app/api/oauth/device_authorization/route';
import { POST as tokenPOST } from '@/app/api/oauth/token/route';
import { POST as mcpPost } from '@/app/api/mcp/route';
import { POST as pagesPost } from '@/app/api/v1/pages/route';
import { GET as deviceGET, POST as devicePOST } from '@/app/device/route';
import { registerOAuthClient, revokeUserOAuthGrants, verifyOAuthAccessToken } from '@/lib/auth/oauth';
import { DEVICE_GRANT_TYPE, normalizeUserCode } from '@/lib/auth/oauth-device';
import * as principalMod from '@/lib/auth/principal';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { createUserPrincipal, type UserPrincipal } from '@/lib/auth/types';
import { closeDb, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { DocsError } from '@/lib/errors';
import * as docs from '@/lib/docs/service';
import { clearSearchCacheForTests } from '@/lib/docs/source';

const HOST = '127.0.0.1:3000';
const ORIGIN = `http://${HOST}`;
const COOKIE = 'nextstian_device_consent';

let db: AppDb;
let owner: UserPrincipal;
let alice: UserPrincipal;

const person = (id: string, role: 'owner' | 'member' = 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });

const form = (path: string, fields: [string, string][], headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { host: HOST, 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields).toString(),
  });

const json = (path: string, options: { method?: string; body?: unknown; token?: string } = {}) =>
  new Request(`${ORIGIN}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      host: HOST,
      origin: ORIGIN,
      accept: 'application/json, text/event-stream',
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });

async function asSession<T>(user: UserPrincipal | null, run: () => Promise<T>): Promise<T> {
  const spy = vi.spyOn(principalMod, 'requireUser');
  if (user) spy.mockResolvedValue(user);
  else spy.mockRejectedValue(new DocsError('unauthorized', 'Sign in required'));
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

interface Started {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
  client_id: string;
}

async function start(fields: [string, string][] = [['client_name', 'Codex (cloud)'], ['scope', 'read write tree delete']], headers: Record<string, string> = {}) {
  const response = await deviceAuthorizationPOST(form('/api/oauth/device_authorization', fields, headers));
  return { status: response.status, body: (await response.json()) as Started & { error?: string } };
}

async function poll(started: Pick<Started, 'device_code' | 'client_id'>) {
  const response = await tokenPOST(form('/api/oauth/token', [
    ['grant_type', DEVICE_GRANT_TYPE],
    ['device_code', started.device_code],
    ['client_id', started.client_id],
  ]));
  return { status: response.status, body: await response.json() };
}

/** Lets the next poll through the interval check without waiting in real time. */
async function waitInterval() {
  await db.update(schema.oauthDeviceCodes).set({ lastPolledAt: new Date(Date.now() - 10_000) });
}

/** Opens the approval page as `user` and returns the consent token and its cookie. */
async function openPage(user: UserPrincipal, userCode: string) {
  const response = await asSession(user, () => deviceGET(new Request(`${ORIGIN}/device?code=${encodeURIComponent(userCode)}`, { headers: { host: HOST } })));
  const html = await response.text();
  const token = /name="consent_token" value="([^"]+)"/.exec(html)?.[1] ?? '';
  return { status: response.status, html, token };
}

async function decide(user: UserPrincipal, userCode: string, decision: 'approve' | 'deny', choice: [string, string][] = [], token?: string) {
  const page = token ? { token } : await openPage(user, userCode);
  const response = await asSession(user, () => devicePOST(form('/device', [
    ['user_code', userCode],
    ['consent_token', page.token],
    ['account', user.userId],
    ['decision', decision],
    ...choice,
  ], { origin: ORIGIN, cookie: `${COOKIE}=${page.token}` })));
  return { status: response.status, html: await response.text() };
}

async function pair(user: UserPrincipal, choice: [string, string][]) {
  const started = (await start()).body;
  const approved = await decide(user, started.user_code, 'approve', choice);
  expect(approved.status).toBe(200);
  await waitInterval();
  const tokens = await poll(started);
  expect(tokens.status).toBe(200);
  const [grant] = await db.select().from(schema.oauthGrants).where(eq(schema.oauthGrants.clientId, started.client_id));
  return { started, token: tokens.body.access_token as string, body: tokens.body, grant };
}

async function mcp(token: string, method: string, params: Record<string, unknown> = {}) {
  const response = await mcpPost(json('/api/mcp', { method: 'POST', token, body: { jsonrpc: '2.0', id: 1, method, params } }));
  const text = await response.text();
  const failed = response.status !== 200 || /"isError":\s*true/.test(text) || /"error":\s*\{/.test(text);
  return { status: response.status, ok: !failed, text };
}

const readDoc = (token: string, space: string, path: string) => mcp(token, 'tools/call', { name: 'read_doc', arguments: { space, path } });

beforeEach(async () => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  resetRateLimitsForTests();
  clearSearchCacheForTests();
  db = await resetDbForTests();
  owner = person('device_owner', 'owner');
  alice = person('device_alice');
  await db.insert(schema.user).values([owner, alice].map((user) => ({ id: user.userId, name: user.name, email: user.email, emailVerified: true, role: user.role })));
  await db.insert(schema.spaces).values([
    { id: 'space_a', slug: 'alpha', name: 'Alpha', visibility: 'private' },
    { id: 'space_b', slug: 'beta', name: 'Beta', visibility: 'private' },
  ]);
  await db.insert(schema.spaceStats).values([{ spaceId: 'space_a' }, { spaceId: 'space_b' }]);
  await db.insert(schema.spaceMembers).values([
    { spaceId: 'space_a', userId: owner.userId, role: 'owner' },
    { spaceId: 'space_b', userId: owner.userId, role: 'owner' },
    { spaceId: 'space_a', userId: alice.userId, role: 'editor' },
    { spaceId: 'space_b', userId: alice.userId, role: 'editor' },
  ]);
  for (const [space, path] of [['alpha', 'guides/intro.mdx'], ['alpha', 'other/secret.mdx'], ['beta', 'notes.mdx']]) {
    await docs.createDoc(owner, { space, path, title: path, content: `Text of ${path}.` });
  }
});

afterAll(async () => {
  delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  await closeDb();
});

describe('pairing-code authorization (RFC 8628)', () => {
  it('publishes the device authorization endpoint', async () => {
    const metadata = await (await metadataGET(new Request('https://docs.example.com/.well-known/oauth-authorization-server'))).json();
    expect(metadata.device_authorization_endpoint).toBe('https://docs.example.com/api/oauth/device_authorization');
    expect(metadata.grant_types_supported).toContain(DEVICE_GRANT_TYPE);
  });

  it('pairs with curl-shaped requests and the token lists MCP tools', async () => {
    const { status, body: started } = await start();
    expect(status).toBe(200);
    expect(started.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(started.verification_uri).toBe(`${ORIGIN}/device`);
    expect(started.verification_uri_complete).toBe(`${ORIGIN}/device?code=${started.user_code}`);
    expect(started).toMatchObject({ expires_in: 600, interval: 5 });

    const [stored] = await db.select().from(schema.oauthDeviceCodes);
    expect(JSON.stringify(stored)).not.toContain(started.device_code);
    expect(JSON.stringify(stored)).not.toContain(started.user_code.replace('-', ''));

    expect((await poll(started)).body.error).toBe('authorization_pending');
    expect((await poll(started)).body.error).toBe('slow_down');

    const page = await openPage(alice, started.user_code.toLowerCase());
    expect(page.status).toBe(200);
    expect(page.html).toContain(started.user_code);
    expect(page.html).toContain('Codex (cloud)');
    expect(page.html).toContain('只批准你自己刚让 agent 发起的请求');
    expect(page.html).toContain('来源 IP：未知');
    expect(page.html).toContain('不会自动续期');
    expect(page.html).not.toContain('小时有效');
    expect(page.html).not.toMatch(/name="grant_space" value="space_[ab]" checked/);
    expect(page.html).not.toMatch(/name="grant_scope" value="delete" checked/);
    expect(page.html).toMatch(/name="grant_write_mode" value="propose" checked/);
    expect(page.html).toMatch(/name="grant_days" value="30" checked/);

    const approved = await decide(alice, started.user_code, 'approve', [['grant_space', 'space_a'], ['grant_scope', 'write'], ['grant_write_mode', 'propose'], ['grant_path', 'guides'], ['grant_days', '7']], page.token);
    expect(approved.status).toBe(200);
    expect(approved.html).toContain('已允许访问');

    await waitInterval();
    const issued = await poll(started);
    expect(issued.status).toBe(200);
    expect(issued.body).toMatchObject({ token_type: 'Bearer', scope: 'read write' });
    expect(issued.body.refresh_token).toBeUndefined();
    expect(issued.body.access_token).toMatch(/^nt_oat_/);
    expect(Math.abs(issued.body.expires_in - 7 * 86_400)).toBeLessThan(60);

    const tools = await mcp(issued.body.access_token, 'tools/list');
    expect(tools.status).toBe(200);
    expect(tools.text).toContain('search_docs');
    expect(tools.text).toContain('read_doc');

    await waitInterval();
    const again = await poll(started);
    expect(again.status).toBe(400);
    expect(again.body.error).toBe('invalid_grant');
    expect(await db.select().from(schema.oauthAccessTokens)).toHaveLength(1);
    expect(await db.select().from(schema.oauthRefreshTokens)).toHaveLength(0);
  });

  it('grants exactly what was chosen', async () => {
    const { token, grant } = await pair(alice, [['grant_space', 'space_a'], ['grant_write_mode', 'propose'], ['grant_path', 'guides']]);
    expect(grant).toMatchObject({ scopes: ['read'], spaceIds: ['space_a'], pathPrefixes: ['space:space_a:guides'], writeMode: 'propose' });
    expect((await verifyOAuthAccessToken(token))).toMatchObject({ scopes: ['read'], spaceIds: ['space_a'], writeMode: 'propose' });
    expect((await readDoc(token, 'alpha', 'guides/intro')).ok).toBe(true);
    expect((await readDoc(token, 'alpha', 'other/secret')).ok).toBe(false);
    expect((await readDoc(token, 'beta', 'notes')).ok).toBe(false);
    const created = await pagesPost(json('/api/v1/pages', { method: 'POST', token, body: { space: 'alpha', path: 'guides/new.mdx', title: 'New', content: 'x' } }));
    expect(created.status).toBe(403);
  });

  it('requires a space and refuses permissions the agent did not ask for', async () => {
    const started = (await start([['client_name', 'Reader'], ['scope', 'read']])).body;
    const none = await decide(alice, started.user_code, 'approve', []);
    expect(none.status).toBe(400);
    expect(none.html).toContain('请至少选择一个空间');
    const tooMuch = await decide(alice, started.user_code, 'approve', [['grant_space', 'space_a'], ['grant_scope', 'write']]);
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.html).toContain('超出了应用申请的范围');
    await waitInterval();
    expect((await poll(started)).body.error).toBe('authorization_pending');
  });

  it('stops on denial', async () => {
    const started = (await start()).body;
    const denied = await decide(alice, started.user_code, 'deny');
    expect(denied.html).toContain('已拒绝');
    const result = await poll(started);
    expect(result.body.error).toBe('access_denied');
    expect((await openPage(alice, started.user_code)).html).toContain('已经处理过');
    expect(await db.select().from(schema.oauthGrants)).toHaveLength(0);
  });

  it('expires pairing codes after ten minutes', async () => {
    const started = (await start()).body;
    await db.update(schema.oauthDeviceCodes).set({ expiresAt: new Date(Date.now() - 1000) });
    expect((await openPage(alice, started.user_code)).html).toContain('已过期');
    const late = await decide(alice, started.user_code, 'approve', [['grant_space', 'space_a']], 'x');
    expect(late.status).toBe(400);
    expect(late.html).toContain('已过期或已经处理过');
    expect((await poll(started)).body.error).toBe('expired_token');
  });

  it('refuses an approval posted without the consent cookie or from another origin', async () => {
    const started = (await start()).body;
    const page = await openPage(alice, started.user_code);
    const noCookie = await asSession(alice, () => devicePOST(form('/device', [
      ['user_code', started.user_code], ['consent_token', page.token], ['decision', 'approve'], ['grant_space', 'space_a'],
    ], { origin: ORIGIN })));
    expect(noCookie.status).toBe(403);
    const crossSite = await asSession(alice, () => devicePOST(form('/device', [
      ['user_code', started.user_code], ['consent_token', page.token], ['decision', 'approve'], ['grant_space', 'space_a'],
    ], { origin: 'https://attacker.example', cookie: `${COOKIE}=${page.token}` })));
    expect(crossSite.status).toBeGreaterThanOrEqual(400);
    expect((await poll(started)).body.error).toBe('authorization_pending');
  });

  it('sends signed-out users to login and back to the code', async () => {
    const started = (await start()).body;
    const response = await asSession(null, () => deviceGET(new Request(`${ORIGIN}/device?code=${started.user_code}`, { headers: { host: HOST } })));
    expect(response.status).toBe(302);
    const login = new URL(response.headers.get('location')!);
    expect(login.pathname).toBe('/login');
    expect(new URL(login.searchParams.get('oauth_return')!).pathname + new URL(login.searchParams.get('oauth_return')!).search).toBe(`/device?code=${started.user_code}`);
  });

  it('limits code guessing per account', async () => {
    const started = (await start()).body;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await openPage(alice, 'BBBB-BBBB')).status).toBe(400);
    }
    const blocked = await openPage(alice, started.user_code);
    expect(blocked.status).toBe(429);
    expect(blocked.html).toContain('尝试次数太多');
    expect((await openPage(owner, started.user_code)).status).toBe(200);
  });

  it('limits pairing requests and polling', async () => {
    for (let attempt = 0; attempt < 30; attempt += 1) expect((await start()).status).toBe(200);
    const limited = await start();
    expect(limited.status).toBe(429);

    resetRateLimitsForTests();
    vi.stubEnv('NEXTSTIAN_TRUST_PROXY', '1');
    try {
      const started = (await start(undefined, { 'x-forwarded-for': '203.0.113.7' })).body;
      expect((await openPage(alice, started.user_code)).html).toContain('203.0.113.7');
      const fromProxy = (deviceCode: string) => tokenPOST(form('/api/oauth/token', [
        ['grant_type', DEVICE_GRANT_TYPE], ['device_code', deviceCode], ['client_id', started.client_id],
      ], { 'x-forwarded-for': '203.0.113.7' })).then((response) => response.json());
      for (let attempt = 0; attempt < 60; attempt += 1) expect((await fromProxy('nt_odc_bogus')).error).toBe('invalid_grant');
      expect((await fromProxy('nt_odc_bogus')).error).toBe('slow_down');
      await waitInterval();
      expect((await fromProxy(started.device_code)).error).toBe('authorization_pending');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('applies edits and revocation from /keys on the next request', async () => {
    const { token, grant } = await pair(alice, [['grant_space', 'space_a'], ['grant_space', 'space_b'], ['grant_days', '7']]);
    expect((await readDoc(token, 'beta', 'notes')).ok).toBe(true);

    const listed = await (await asSession(alice, () => grantsGet(json('/api/admin/oauth-grants')))).json();
    expect(listed.grants).toHaveLength(1);
    expect(listed.grants[0]).toMatchObject({ id: grant.id, client: { name: 'Codex (cloud)', redirectUris: [] }, spaceIds: ['space_a', 'space_b'] });

    const narrowed = await asSession(alice, () => grantsPatch(json('/api/admin/oauth-grants', { method: 'PATCH', body: { id: grant.id, spaceIds: ['space_a'], expiresInDays: 90 } })));
    expect(narrowed.status).toBe(200);
    expect((await readDoc(token, 'beta', 'notes')).ok).toBe(false);
    expect((await readDoc(token, 'alpha', 'guides/intro')).ok).toBe(true);
    const [access] = await db.select().from(schema.oauthAccessTokens).where(eq(schema.oauthAccessTokens.familyId, grant.id));
    expect(access.expiresAt.getTime() - Date.now()).toBeGreaterThan(89 * 86_400_000);

    const revoked = await asSession(alice, () => grantsDelete(json('/api/admin/oauth-grants', { method: 'DELETE', body: { id: grant.id } })));
    expect(revoked.status).toBe(200);
    expect((await mcp(token, 'tools/list')).status).toBe(401);
    expect(await verifyOAuthAccessToken(token)).toBeNull();
  });

  it('ends approved but unredeemed requests when the user revokes all delegations', async () => {
    const started = (await start()).body;
    await decide(alice, started.user_code, 'approve', [['grant_space', 'space_a']]);
    await revokeUserOAuthGrants(db, alice.userId);
    expect((await poll(started)).body.error).toBe('access_denied');
  });

  it('makes a new client for every pairing and ignores client_id', async () => {
    const mine = await pair(alice, [['grant_space', 'space_a']]);
    const other = await start([['client_id', mine.started.client_id], ['client_name', 'Someone else']]);
    expect(other.status).toBe(200);
    expect(other.body.client_id).not.toBe(mine.started.client_id);
    const page = await openPage(alice, other.body.user_code);
    expect(page.html).toContain('Someone else');
    expect(page.html).not.toContain('Codex (cloud)');
    const nameless = await start([['client_id', mine.started.client_id]]);
    expect(nameless.status).toBe(400);
    expect(nameless.body.error).toBe('invalid_request');
    const [client] = await db.select().from(schema.oauthClients).where(eq(schema.oauthClients.id, mine.started.client_id));
    expect(client.name).toBe('Codex (cloud)');
    const browser = await registerOAuthClient({ name: 'Desktop', redirectUris: ['http://127.0.0.1:8770/callback'] });
    const stolen = await poll({ device_code: other.body.device_code, client_id: browser.clientId });
    expect(stolen.body.error).toBe('invalid_grant');
  });

  it('keeps answering real codes while unknown codes flood the shared poll limit', async () => {
    const legit = (await start()).body;
    for (let attempt = 0; attempt < 600; attempt += 1) {
      await tokenPOST(form('/api/oauth/token', [['grant_type', DEVICE_GRANT_TYPE], ['device_code', 'nt_odc_bogus'], ['client_id', 'x']]));
    }
    const flooded = await tokenPOST(form('/api/oauth/token', [['grant_type', DEVICE_GRANT_TYPE], ['device_code', 'nt_odc_bogus'], ['client_id', 'x']]));
    expect((await flooded.json()).error).toBe('slow_down');
    await waitInterval();
    expect((await poll(legit)).body.error).toBe('authorization_pending');
    await decide(alice, legit.user_code, 'approve', [['grant_space', 'space_a']]);
    await waitInterval();
    expect((await poll(legit)).status).toBe(200);
  });

  it('redeems once under concurrent polls and decides once under concurrent approvals', async () => {
    const started = (await start()).body;
    const alicePage = await openPage(alice, started.user_code);
    const ownerPage = await openPage(owner, started.user_code);
    const decisions = await Promise.all([
      decide(alice, started.user_code, 'approve', [['grant_space', 'space_a']], alicePage.token),
      decide(owner, started.user_code, 'approve', [['grant_space', 'space_b']], ownerPage.token),
    ]);
    expect(decisions.filter((result) => result.html.includes('已允许访问'))).toHaveLength(1);
    await waitInterval();
    const polls = await Promise.all(Array.from({ length: 6 }, () => poll(started)));
    expect(polls.filter((result) => result.status === 200)).toHaveLength(1);
    expect(await db.select().from(schema.oauthAccessTokens)).toHaveLength(1);
    expect(await db.select().from(schema.oauthGrants)).toHaveLength(1);
  });

  it('keeps codes and tokens out of logs', async () => {
    const lines: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')); }));
    try {
      const { started, token } = await pair(alice, [['grant_space', 'space_a']]);
      await waitInterval();
      await poll(started);
      await tokenPOST(form('/api/oauth/token', [['grant_type', DEVICE_GRANT_TYPE], ['device_code', `${started.device_code}x`], ['client_id', 'nope']]));
      const all = lines.join('\n');
      for (const secret of [started.device_code, token, started.user_code, started.user_code.replace('-', '')]) expect(all).not.toContain(secret);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });
  it('normalizes typed codes', () => {
    expect(normalizeUserCode(' bcdf-ghjk ')).toBe('BCDFGHJK');
    expect(normalizeUserCode('BCDFGHJ')).toBeNull();
    expect(normalizeUserCode('ABCD-EFGH')).toBeNull();
  });
});
