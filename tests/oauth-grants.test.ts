import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { DELETE as grantsDelete, GET as grantsGet, PATCH as grantsPatch } from '@/app/api/admin/oauth-grants/route';
import { POST as mcpPost } from '@/app/api/mcp/route';
import { GET as pagesGet, POST as pagesPost } from '@/app/api/v1/pages/route';
import {
  createAuthorizationCode,
  listUserOAuthGrants,
  redeemAuthorizationCode,
  refreshOAuthToken,
  registerOAuthClient,
  verifyOAuthAccessToken,
  type OAuthGrantChoice,
} from '@/lib/auth/oauth';
import * as principalMod from '@/lib/auth/principal';
import { createUserPrincipal, type UserPrincipal } from '@/lib/auth/types';
import { closeDb, resetDbForTests, schema, type AppDb } from '@/lib/db';
import * as docs from '@/lib/docs/service';
import { clearSearchCacheForTests } from '@/lib/docs/source';

const HOST = '127.0.0.1:3000';
const REDIRECT = 'http://127.0.0.1:8770/callback';
const VERIFIER = 'grant-verifier-' + 'g'.repeat(50);

let db: AppDb;
let owner: UserPrincipal;
let alice: UserPrincipal;
let bob: UserPrincipal;

const person = (id: string, role: 'owner' | 'member' = 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });

const request = (path: string, options: { method?: string; body?: unknown; token?: string } = {}) =>
  new Request(`http://${HOST}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      host: HOST,
      origin: `http://${HOST}`,
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      accept: 'application/json, text/event-stream',
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });

async function asSession<T>(user: UserPrincipal, run: () => Promise<T>): Promise<T> {
  const spy = vi.spyOn(principalMod, 'requireUser').mockResolvedValue(user);
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

async function connect(user: UserPrincipal, choice: OAuthGrantChoice, request: { scope?: string; writeMode?: 'propose'; pathPrefixes?: string[] } = {}) {
  const client = await registerOAuthClient({ name: 'Agent', redirectUris: [REDIRECT] });
  const code = await createAuthorizationCode({
    clientId: client.clientId,
    user,
    redirectUri: REDIRECT,
    codeChallenge: createHash('sha256').update(VERIFIER).digest('base64url'),
    scopes: (request.scope ?? 'read write tree delete offline_access').split(' '),
    writeMode: request.writeMode,
    pathPrefixes: request.pathPrefixes,
    choice,
  });
  const tokens = await redeemAuthorizationCode({ code, clientId: client.clientId, redirectUri: REDIRECT, codeVerifier: VERIFIER });
  const [grant] = await db.select().from(schema.oauthGrants).where(eq(schema.oauthGrants.clientId, client.clientId));
  return { clientId: client.clientId, tokens, grantId: grant.id };
}

async function restList(token: string, space: string) {
  clearSearchCacheForTests();
  const response = await pagesGet(request(`/api/v1/pages?space=${space}`, { token }));
  const body = await response.json();
  return { status: response.status, paths: (body.pages ?? []).map((page: { path: string }) => page.path) as string[] };
}

async function restCreate(token: string, space: string, path: string) {
  const response = await pagesPost(request('/api/v1/pages', { method: 'POST', token, body: { space, path, title: path, content: 'Body.' } }));
  return { status: response.status, body: await response.json() };
}

async function mcp(token: string, name: string, args: Record<string, unknown>) {
  const response = await mcpPost(request('/api/mcp', {
    method: 'POST',
    token,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  }));
  const text = await response.text();
  const failed = response.status !== 200 || /"isError":\s*true/.test(text) || /"error":\s*\{/.test(text);
  return { status: response.status, ok: !failed, text };
}

const patchGrant = (user: UserPrincipal, body: Record<string, unknown>, token?: string) =>
  asSession(user, () => grantsPatch(request('/api/admin/oauth-grants', { method: 'PATCH', body, token })));

beforeEach(async () => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  clearSearchCacheForTests();
  db = await resetDbForTests();
  owner = person('grant_owner', 'owner');
  alice = person('grant_alice');
  bob = person('grant_bob');
  await db.insert(schema.user).values([owner, alice, bob].map((user) => ({ id: user.userId, name: user.name, email: user.email, emailVerified: true, role: user.role })));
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

describe('OAuth grant choices', () => {
  it('refuses unchosen spaces, permissions and pages over REST and MCP', async () => {
    const { tokens } = await connect(alice, { spaceIds: ['space_a'], scopes: ['read'], pathPrefixes: ['guides'], writeMode: 'direct' });
    const token = tokens.access_token;

    const listed = await restList(token, 'alpha');
    expect(listed.status).toBe(200);
    expect(listed.paths).toContain('guides/intro.mdx');
    expect(listed.paths).not.toContain('other/secret.mdx');
    expect((await restList(token, 'beta')).status).toBeGreaterThanOrEqual(400);
    expect((await restCreate(token, 'alpha', 'guides/new.mdx')).status).toBe(403);

    expect((await mcp(token, 'read_doc', { space: 'alpha', path: 'guides/intro' })).ok).toBe(true);
    expect((await mcp(token, 'read_doc', { space: 'alpha', path: 'other/secret' })).ok).toBe(false);
    expect((await mcp(token, 'read_doc', { space: 'beta', path: 'notes' })).ok).toBe(false);
    expect((await mcp(token, 'create_doc', { space: 'alpha', path: 'guides/new.mdx', title: 'New', content: 'x' })).ok).toBe(false);
  });

  it('turns writes into proposals by default and writes directly once changed', async () => {
    const { tokens, grantId } = await connect(alice, { spaceIds: ['space_a'], scopes: ['read', 'write', 'delete'] });
    const token = tokens.access_token;
    expect((await verifyOAuthAccessToken(token))?.writeMode).toBe('propose');

    const proposed = await restCreate(token, 'alpha', 'guides/rest.mdx');
    expect(proposed.body).toMatchObject({ proposed: true });
    const viaMcp = await mcp(token, 'create_doc', { space: 'alpha', path: 'guides/mcp.mdx', title: 'MCP', content: 'x' });
    expect(viaMcp.text).toContain('proposalId');
    expect((await mcp(token, 'delete_doc', { space: 'alpha', path: 'guides/intro' })).ok).toBe(false);
    expect((await db.select().from(schema.proposals)).length).toBe(2);

    const changed = await patchGrant(alice, { id: grantId, spaceIds: ['space_a'], scopes: ['read', 'write'], writeMode: 'direct', pathPrefixes: [] });
    expect(changed.status).toBe(200);
    const direct = await restCreate(token, 'alpha', 'guides/direct.mdx');
    expect(direct.status).toBe(201);
    expect(direct.body.proposed).toBeFalsy();
  });

  it('applies narrowing and revocation from /keys on the next request', async () => {
    const { tokens, grantId } = await connect(alice, { spaceIds: ['space_a', 'space_b'], scopes: ['read', 'write'], writeMode: 'direct' });
    const token = tokens.access_token;
    expect((await restList(token, 'beta')).status).toBe(200);
    expect((await mcp(token, 'read_doc', { space: 'beta', path: 'notes' })).ok).toBe(true);

    const listed = await (await asSession(alice, () => grantsGet(request('/api/admin/oauth-grants')))).json();
    expect(listed.grants).toHaveLength(1);
    expect(listed.grants[0]).toMatchObject({ id: grantId, spaceIds: ['space_a', 'space_b'], scopes: ['read', 'write'], writeMode: 'direct', pathPrefixes: [] });

    const narrowed = await patchGrant(alice, { id: grantId, spaceIds: ['space_a'], scopes: ['read'], writeMode: 'direct', pathPrefixes: ['guides'] });
    expect(narrowed.status).toBe(200);
    expect((await restList(token, 'beta')).status).toBeGreaterThanOrEqual(400);
    expect((await mcp(token, 'read_doc', { space: 'beta', path: 'notes' })).ok).toBe(false);
    expect((await mcp(token, 'read_doc', { space: 'alpha', path: 'other/secret' })).ok).toBe(false);
    expect((await restCreate(token, 'alpha', 'guides/late.mdx')).status).toBe(403);

    // The copy on each token follows the edit, so a build without the grant table enforces it as well.
    const copies = [
      ...(await db.select().from(schema.oauthAccessTokens).where(eq(schema.oauthAccessTokens.familyId, grantId))),
      ...(await db.select().from(schema.oauthRefreshTokens).where(eq(schema.oauthRefreshTokens.familyId, grantId))),
    ];
    for (const copy of copies) {
      expect(copy.scopes).toEqual(['read', 'offline_access']);
      expect(copy.spaceIds).toEqual(['space_a']);
      expect(copy.pathPrefixes).toEqual(['space:space_a:guides']);
    }

    const revoked = await asSession(alice, () => grantsDelete(request('/api/admin/oauth-grants', { method: 'DELETE', body: { id: grantId } })));
    expect(revoked.status).toBe(200);
    expect((await restList(token, 'alpha')).paths).toEqual([]);
    expect((await mcp(token, 'read_doc', { space: 'alpha', path: 'guides/intro' })).status).toBe(401);
    await expect(refreshOAuthToken({ refreshToken: tokens.refresh_token, clientId: (await listClient(grantId)) })).rejects.toThrow();
    expect((await listUserOAuthGrants(alice)).grants).toEqual([]);
  });

  it('still intersects the grant with the current space role', async () => {
    const { tokens } = await connect(alice, { spaceIds: ['space_a'], scopes: ['read', 'write'], writeMode: 'direct' });
    await db.update(schema.spaceMembers).set({ role: 'viewer' }).where(eq(schema.spaceMembers.userId, alice.userId));
    expect((await restCreate(tokens.access_token, 'alpha', 'guides/viewer.mdx')).status).toBe(403);
    expect((await restList(tokens.access_token, 'alpha')).status).toBe(200);
  });

  it('stops at the chosen expiry and refresh never extends it', async () => {
    const { tokens, grantId, clientId } = await connect(alice, { spaceIds: ['space_a'], scopes: ['read'], expiresInDays: 7 });
    const [grant] = await db.select().from(schema.oauthGrants).where(eq(schema.oauthGrants.id, grantId));
    const refreshed = await refreshOAuthToken({ refreshToken: tokens.refresh_token, clientId });
    const [latest] = await db
      .select()
      .from(schema.oauthRefreshTokens)
      .where(eq(schema.oauthRefreshTokens.tokenHash, createHash('sha256').update(refreshed.refresh_token).digest('hex')));
    expect(latest.expiresAt.getTime()).toBe(grant.expiresAt!.getTime());

    await db.update(schema.oauthGrants).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.oauthGrants.id, grantId));
    expect(await verifyOAuthAccessToken(refreshed.access_token)).toBeNull();
    expect((await mcp(refreshed.access_token, 'read_doc', { space: 'alpha', path: 'guides/intro' })).status).toBe(401);
    await expect(refreshOAuthToken({ refreshToken: refreshed.refresh_token, clientId })).rejects.toThrow('Authorization expired');
  });

  it('lets only the signed-in owner edit, within the request and their role', async () => {
    const { tokens, grantId } = await connect(alice, { spaceIds: ['space_a'], scopes: ['read'] }, { scope: 'read write', writeMode: 'propose', pathPrefixes: ['guides'] });
    const base = { id: grantId, spaceIds: ['space_a'], scopes: ['read'], writeMode: 'propose', pathPrefixes: [] };

    const byToken = await grantsPatch(request('/api/admin/oauth-grants', { method: 'PATCH', body: base, token: tokens.access_token }));
    expect(byToken.status).toBe(401);
    expect((await patchGrant(bob, base)).status).toBe(404);
    expect((await patchGrant(alice, { ...base, scopes: ['read', 'delete'] })).status).toBe(403);
    expect((await patchGrant(alice, { ...base, writeMode: 'direct' })).status).toBe(403);
    expect((await patchGrant(alice, { ...base, pathPrefixes: ['other'] })).status).toBe(403);
    expect((await patchGrant(alice, { ...base, spaceIds: [] })).status).toBe(400);
    await db.delete(schema.spaceMembers).where(eq(schema.spaceMembers.spaceId, 'space_b'));
    expect((await patchGrant(alice, { ...base, spaceIds: ['space_b'] })).status).toBe(403);
    expect((await patchGrant(alice, { ...base, expiresInDays: 365 })).status).toBe(400);

    const ok = await patchGrant(alice, { ...base, scopes: ['read', 'write'], pathPrefixes: ['guides/sub'], expiresInDays: 90 });
    expect(ok.status).toBe(200);
    expect((await ok.json()).grant).toMatchObject({ scopes: ['read', 'write'], writeMode: 'propose', pathPrefixes: ['guides/sub'] });
    const byBobDelete = await asSession(bob, () => grantsDelete(request('/api/admin/oauth-grants', { method: 'DELETE', body: { id: grantId } })));
    expect(byBobDelete.status).toBe(404);
  });

  it('keeps fields left out of an edit and refuses directories that would be rewritten', async () => {
    const { grantId } = await connect(alice, { spaceIds: ['space_a', 'space_b'], scopes: ['read', 'write'], writeMode: 'direct', pathPrefixes: ['guides'] });

    const narrowed = await patchGrant(alice, { id: grantId, scopes: ['read'] });
    expect(narrowed.status).toBe(200);
    expect((await narrowed.json()).grant).toMatchObject({ spaceIds: ['space_a', 'space_b'], scopes: ['read'], writeMode: 'direct', pathPrefixes: ['guides'] });

    for (const pathPrefixes of [['content/docs'], ['content/docs/guides'], ['/']]) {
      const refused = await patchGrant(alice, { id: grantId, pathPrefixes });
      expect(refused.status).toBe(400);
      expect((await refused.json()).field).toBe('pathPrefixes');
    }
    const [unchanged] = await db.select().from(schema.oauthGrants).where(eq(schema.oauthGrants.id, grantId));
    expect(unchanged.pathPrefixes).toEqual(['space:space_a:guides', 'space:space_b:guides']);

    await docs.createDoc(owner, { space: 'alpha', path: 'docs/inside.mdx', title: 'Inside', content: 'x' });
    const kept = await patchGrant(alice, { id: grantId, pathPrefixes: ['docs'] });
    expect((await kept.json()).grant.pathPrefixes).toEqual(['docs']);
    const token = (await connect(alice, { spaceIds: ['space_a'], scopes: ['read'], pathPrefixes: ['docs'] })).tokens.access_token;
    expect((await restList(token, 'alpha')).paths).toEqual(['docs/inside.mdx']);
  });

  it('keeps an edit or revocation that races a refresh', async () => {
    for (let round = 0; round < 6; round += 1) {
      const { tokens, grantId, clientId } = await connect(alice, { spaceIds: ['space_a', 'space_b'], scopes: ['read', 'write'], writeMode: 'direct' });
      const [refreshed, edited] = await Promise.allSettled([
        refreshOAuthToken({ refreshToken: tokens.refresh_token, clientId }),
        patchGrant(alice, { id: grantId, spaceIds: ['space_a'], scopes: ['read'], pathPrefixes: ['guides'] }),
      ]);
      expect(edited.status).toBe('fulfilled');
      expect(edited.status === 'fulfilled' && edited.value.status).toBe(200);
      const next = refreshed.status === 'fulfilled' ? refreshed.value : tokens;
      expect(await verifyOAuthAccessToken(next.access_token)).toMatchObject({ scopes: ['read'], spaceIds: ['space_a'], pathPrefixes: ['space:space_a:guides'] });
      for (const row of await db.select().from(schema.oauthRefreshTokens).where(eq(schema.oauthRefreshTokens.familyId, grantId))) {
        expect(row.spaceIds).toEqual(['space_a']);
      }

      const [rotated, revoked] = await Promise.allSettled([
        refreshOAuthToken({ refreshToken: next.refresh_token, clientId }),
        asSession(alice, () => grantsDelete(request('/api/admin/oauth-grants', { method: 'DELETE', body: { id: grantId } }))),
      ]);
      expect(revoked.status === 'fulfilled' && revoked.value.status).toBe(200);
      if (rotated.status === 'fulfilled') {
        expect(await verifyOAuthAccessToken(rotated.value.access_token)).toBeNull();
        await expect(refreshOAuthToken({ refreshToken: rotated.value.refresh_token, clientId })).rejects.toThrow();
      }
      expect(await verifyOAuthAccessToken(next.access_token)).toBeNull();
    }
  });
});

async function listClient(grantId: string): Promise<string> {
  const [grant] = await db.select().from(schema.oauthGrants).where(eq(schema.oauthGrants.id, grantId));
  return grant.clientId;
}

describe('OAuth grants made before grant choices', () => {
  async function legacyFamily() {
    const client = await registerOAuthClient({ name: 'Old Agent', redirectUris: [REDIRECT] });
    const familyId = 'family_legacy_1';
    const now = Date.now();
    const copied = {
      familyId,
      clientId: client.clientId,
      userId: alice.userId,
      scopes: ['read', 'write', 'offline_access'],
      spaceIds: ['space_a', 'space_b'],
      pathPrefixes: ['space:space_a:', 'space:space_b:'],
      writeMode: 'direct' as const,
    };
    const access = 'nt_oat_legacy' + 'a'.repeat(40);
    const refresh = 'nt_ort_legacy' + 'b'.repeat(40);
    const digest = (value: string) => createHash('sha256').update(value).digest('hex');
    await db.insert(schema.oauthAccessTokens).values({ id: 'oauth_access_legacy', tokenHash: digest(access), tokenPrefix: access.slice(0, 14), ...copied, expiresAt: new Date(now + 3_600_000) });
    await db.insert(schema.oauthRefreshTokens).values({ id: 'oauth_refresh_legacy', tokenHash: digest(refresh), ...copied, expiresAt: new Date(now + 86_400_000) });
    return { clientId: client.clientId, familyId, access, refresh };
  }

  it('keeps scope, connection and sliding refresh until the user edits it', async () => {
    const legacy = await legacyFamily();
    const principal = await verifyOAuthAccessToken(legacy.access);
    expect(principal).toMatchObject({ spaceIds: ['space_a', 'space_b'], writeMode: 'direct', pathPrefixes: ['space:space_a:', 'space:space_b:'] });
    expect(principal!.scopes).toEqual(['read', 'write']);
    expect((await restList(legacy.access, 'beta')).status).toBe(200);
    expect((await mcp(legacy.access, 'read_doc', { space: 'alpha', path: 'other/secret' })).ok).toBe(true);

    const refreshed = await refreshOAuthToken({ refreshToken: legacy.refresh, clientId: legacy.clientId });
    const [grant] = await db.select().from(schema.oauthGrants).where(eq(schema.oauthGrants.id, legacy.familyId));
    expect(grant).toMatchObject({ expiresAt: null, scopes: ['read', 'write', 'offline_access'], spaceIds: ['space_a', 'space_b'], writeMode: 'direct', requestedPathPrefixes: [] });
    const after = await verifyOAuthAccessToken(refreshed.access_token);
    expect(after).toMatchObject({ spaceIds: ['space_a', 'space_b'], writeMode: 'direct' });
    const [rotated] = await db
      .select()
      .from(schema.oauthRefreshTokens)
      .where(eq(schema.oauthRefreshTokens.tokenHash, createHash('sha256').update(refreshed.refresh_token).digest('hex')));
    expect(rotated.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);

    const [summary] = (await listUserOAuthGrants(alice)).grants;
    expect(summary).toMatchObject({ id: legacy.familyId, expiresAt: null });
    const edited = await patchGrant(alice, { id: legacy.familyId, spaceIds: ['space_a'], scopes: ['read'], writeMode: 'direct', pathPrefixes: [] });
    expect(edited.status).toBe(200);
    const fixed = (await edited.json()).grant.expiresAt as string;
    expect(Date.parse(fixed)).toBeLessThan(Date.now() + 31 * 86_400_000);
    const again = await refreshOAuthToken({ refreshToken: refreshed.refresh_token, clientId: legacy.clientId });
    const [latest] = await db
      .select()
      .from(schema.oauthRefreshTokens)
      .where(eq(schema.oauthRefreshTokens.tokenHash, createHash('sha256').update(again.refresh_token).digest('hex')));
    expect(latest.expiresAt.toISOString()).toBe(new Date(fixed).toISOString());
    expect(latest.spaceIds).toEqual(['space_a']);
  });

  it('backfills grant rows with the same scope in the migration', async () => {
    const legacy = await legacyFamily();
    const migration = readFileSync('drizzle/0021_oauth_grants.sql', 'utf8').split('--> statement-breakpoint');
    const backfill = migration.find((statement) => statement.includes('INSERT INTO "oauth_grants"'))!;
    await db.execute(sql.raw(backfill));
    const [grant] = await db.select().from(schema.oauthGrants).where(eq(schema.oauthGrants.id, legacy.familyId));
    expect(grant).toMatchObject({
      clientId: legacy.clientId,
      userId: alice.userId,
      requestedScopes: ['read', 'write', 'offline_access'],
      requestedPathPrefixes: [],
      requestedWriteMode: 'direct',
      scopes: ['read', 'write', 'offline_access'],
      spaceIds: ['space_a', 'space_b'],
      pathPrefixes: ['space:space_a:', 'space:space_b:'],
      writeMode: 'direct',
      expiresAt: null,
    });
    expect(await verifyOAuthAccessToken(legacy.access)).toMatchObject({ spaceIds: ['space_a', 'space_b'], writeMode: 'direct' });
  });

  it('makes tokens inserted by an older build follow the grant row', async () => {
    const { grantId, clientId } = await connect(alice, { spaceIds: ['space_a'], scopes: ['read'], expiresInDays: 7 });
    const [grant] = await db.select().from(schema.oauthGrants).where(eq(schema.oauthGrants.id, grantId));
    // An older build copies the scope from the refresh token it rotates and adds 30 days.
    await db.insert(schema.oauthRefreshTokens).values({
      id: 'oauth_refresh_old_build',
      tokenHash: 'f'.repeat(64),
      familyId: grantId,
      clientId,
      userId: alice.userId,
      scopes: ['read', 'write', 'tree', 'delete'],
      spaceIds: ['space_a', 'space_b'],
      pathPrefixes: ['space:space_a:', 'space:space_b:'],
      writeMode: 'direct',
      expiresAt: new Date(Date.now() + 30 * 86_400_000),
    });
    const [row] = await db.select().from(schema.oauthRefreshTokens).where(eq(schema.oauthRefreshTokens.id, 'oauth_refresh_old_build'));
    expect(row).toMatchObject({ scopes: grant.scopes, spaceIds: ['space_a'], pathPrefixes: grant.pathPrefixes, writeMode: grant.writeMode });
    expect(row.expiresAt.getTime()).toBe(grant.expiresAt!.getTime());
  });

  it('keeps an edit when an older build rotates the same family at the same time', async () => {
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    // Both orders: the older build writes its new token before the edit starts, or after the edit has locked the grant.
    for (const insertFirst of [true, false]) {
      const { grantId, clientId } = await connect(alice, { spaceIds: ['space_a', 'space_b'], scopes: ['read', 'write'], writeMode: 'direct' });
      const id = `oauth_refresh_old_${insertFirst ? 'a' : 'b'}`;
      const olderBuild = db.transaction(async (tx) => {
        await tx.update(schema.oauthRefreshTokens).set({ usedAt: new Date() }).where(eq(schema.oauthRefreshTokens.familyId, grantId));
        if (!insertFirst) await pause(150);
        await tx.insert(schema.oauthRefreshTokens).values({
          id,
          tokenHash: (insertFirst ? 'a' : 'b').repeat(64),
          familyId: grantId,
          clientId,
          userId: alice.userId,
          scopes: ['read', 'write', 'offline_access'],
          spaceIds: ['space_a', 'space_b'],
          pathPrefixes: ['space:space_a:', 'space:space_b:'],
          writeMode: 'direct',
          expiresAt: new Date(Date.now() + 30 * 86_400_000),
        });
        if (insertFirst) await pause(150);
      });
      const edit = pause(50).then(() => patchGrant(alice, { id: grantId, spaceIds: ['space_a'], scopes: ['read'] }));
      const [rotation, edited] = await Promise.allSettled([olderBuild, edit]);
      expect(rotation.status).toBe('fulfilled');
      expect(edited.status === 'fulfilled' && edited.value.status).toBe(200);
      const [row] = await db.select().from(schema.oauthRefreshTokens).where(eq(schema.oauthRefreshTokens.id, id));
      expect(row).toMatchObject({ spaceIds: ['space_a'], scopes: ['read', 'offline_access'] });
    }
  });
});
