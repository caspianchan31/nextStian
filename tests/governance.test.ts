import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { GET as auditExportGet } from '@/app/api/admin/spaces/[slug]/audit/export/route';
import { GET as docsExportGet } from '@/app/api/admin/export/route';
import { PATCH as keysPatch } from '@/app/api/admin/keys/route';
import { PATCH as usersPatch } from '@/app/api/admin/users/route';
import { POST as mcpPost } from '@/app/api/mcp/route';
import { GET as searchGet } from '@/app/api/search/route';
import { exportSiteAudit, exportSpaceAudit, auditCsv } from '@/lib/audit/export';
import { purgeAuditEvents } from '@/lib/audit/retention';
import { recordAuditEvent } from '@/lib/audit/service';
import { issueKey, listKeys, revealKeySecret, rotateKey, storeKeySecret, transferKey, updateKey, verifyToken } from '@/lib/auth/keys';
import { syncOidcGroupMemberships } from '@/lib/auth/oidc-groups';
import * as principalMod from '@/lib/auth/principal';
import { createAuthorizationCode, redeemAuthorizationCode, registerOAuthClient } from '@/lib/auth/oauth';
import { createUserPrincipal, type Principal, type UserPrincipal, type UserRole } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { updatePageAccess, type PagePermissionGrant } from '@/lib/docs/page-permissions';
import { exportToZip } from '@/lib/docs/import-export';
import * as docs from '@/lib/docs/service';
import { clearSearchCacheForTests } from '@/lib/docs/source';
import { DocsError } from '@/lib/errors';
import { approveAccessReview, decideAccessReview, getAccessReview, startAccessReview } from '@/lib/governance/access-review';
import { runOidcSync } from '@/lib/governance/oidc-admin';
import { recoverAccount } from '@/lib/governance/recovery';
import { addSpaceMember, listSpaceMembers, removeSpaceMember, updateSpaceMemberRole } from '@/lib/spaces/service';

const SPACE = 'space_gov';
const OTHER = 'space_other';
const HOST = '127.0.0.1:3000';

let db: AppDb;
let owner: UserPrincipal;
let lead: UserPrincipal;
let writer: UserPrincipal;

function person(id: string, role: UserRole = 'member'): UserPrincipal {
  return createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });
}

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

/** Route handlers that use the session are driven with a stubbed signed-in user. */
async function asSession<T>(user: UserPrincipal, run: () => Promise<T>): Promise<T> {
  const spies = [
    vi.spyOn(principalMod, 'requireUser').mockResolvedValue(user),
    vi.spyOn(principalMod, 'requireAdmin').mockResolvedValue(user),
  ];
  try {
    return await run();
  } finally {
    spies.forEach((spy) => spy.mockRestore());
  }
}

async function expectCode(promise: Promise<unknown>, ...codes: DocsError['code'][]) {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(DocsError);
  expect(codes).toContain((error as DocsError).code);
}

async function mcpCall(token: string, name: string, args: Record<string, unknown>) {
  const response = await mcpPost(
    request('/api/mcp', {
      method: 'POST',
      token,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    }),
  );
  return { status: response.status, text: await response.text() };
}

async function searchHits(token: string): Promise<string> {
  clearSearchCacheForTests();
  const response = await searchGet(request('/api/search?query=zebrafish&space=gov', { token }));
  return response.text();
}

async function docsExport(user: UserPrincipal) {
  return asSession(user, () => docsExportGet(request('/api/admin/export?space=gov')));
}

async function expire(userId: string, spaceId = SPACE) {
  await db
    .update(schema.spaceMemberGrants)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(and(eq(schema.spaceMemberGrants.spaceId, spaceId), eq(schema.spaceMemberGrants.userId, userId)));
}

async function pageAccess(documentId: string, accessMode: 'inherit' | 'restricted', grants: PagePermissionGrant[]) {
  const [document] = await db.select().from(schema.documents).where(eq(schema.documents.id, documentId));
  const space = { id: SPACE, visibility: 'private' as const, allowMcpWrite: true };
  return updatePageAccess(db, owner, space, 'owner', document, { accessMode, grants });
}

async function createPage(path: string, title: string, parentId?: string) {
  const created = await docs.createDoc(owner, {
    space: 'gov',
    path,
    title,
    content: `## ${title}\n\nzebrafish ${title}\n`,
    ...(parentId ? { parentId } : {}),
  });
  const [row] = await db
    .select()
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, SPACE), eq(schema.documents.path, created.path)));
  return row;
}

const oidcConfig = (groupSpaceRoles: Array<{ groupName: string; spaceSlug: string; role: 'admin' | 'editor' | 'viewer' }>) => ({
  providerId: 'oidc',
  name: 'OIDC',
  discoveryUrl: 'https://id.example.com',
  clientId: 'id',
  clientSecret: 'secret',
  scopes: ['openid'],
  autoProvision: true,
  groupsClaim: 'groups',
  groupSpaceRoles,
});

const memberOf = async (userId: string, spaceId = SPACE) =>
  (
    await db
      .select()
      .from(schema.spaceMembers)
      .where(and(eq(schema.spaceMembers.spaceId, spaceId), eq(schema.spaceMembers.userId, userId)))
  )[0];

beforeEach(async () => {
  process.env.BETTER_AUTH_SECRET = 'governance-test-secret-nextstian-v16-0001';
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  clearSearchCacheForTests();
  db = await resetDbForTests();
  owner = person('gov_owner', 'owner');
  lead = person('gov_lead');
  writer = person('gov_writer');
  await db.insert(schema.user).values(
    [owner, lead, writer, person('gov_outsider')].map((user) => ({
      id: user.userId,
      name: user.name,
      email: user.email,
      emailVerified: true,
      role: user.role,
    })),
  );
  await db.insert(schema.spaces).values([
    { id: SPACE, slug: 'gov', name: 'Governance', visibility: 'private' },
    { id: OTHER, slug: 'other', name: 'Other', visibility: 'private' },
  ]);
  await db.insert(schema.spaceStats).values([{ spaceId: SPACE }, { spaceId: OTHER }]);
  await db.insert(schema.spaceMembers).values([
    { spaceId: SPACE, userId: owner.userId, role: 'owner' },
    { spaceId: SPACE, userId: lead.userId, role: 'admin' },
    { spaceId: SPACE, userId: writer.userId, role: 'editor' },
    { spaceId: OTHER, userId: owner.userId, role: 'owner' },
  ]);
});

afterEach(() => {
  delete process.env.NEXTSTIAN_AUDIT_RETENTION_DAYS;
  delete process.env.NEXTSTIAN_OIDC_DISCOVERY_URL;
  delete process.env.NEXTSTIAN_OIDC_CLIENT_ID;
  delete process.env.NEXTSTIAN_OIDC_CLIENT_SECRET;
  delete process.env.NEXTSTIAN_OIDC_GROUP_SPACE_ROLES;
});

afterAll(async () => {
  await closeDb();
});

describe('OIDC group removal and manual grants', () => {
  const config = oidcConfig([
    { groupName: 'eng', spaceSlug: 'gov', role: 'viewer' },
    { groupName: 'leads', spaceSlug: 'gov', role: 'editor' },
    { groupName: 'eng', spaceSlug: 'other', role: 'viewer' },
  ]);

  it('revokes a group grant after repeated logins and records it', async () => {
    const id = 'gov_outsider';
    await syncOidcGroupMemberships(db, id, ['eng', 'leads'], config);
    await syncOidcGroupMemberships(db, id, ['eng', 'leads'], config);
    expect(await memberOf(id)).toMatchObject({ role: 'editor', source: 'oidc' });

    await syncOidcGroupMemberships(db, id, ['eng'], config);
    expect(await memberOf(id)).toMatchObject({ role: 'viewer', source: 'oidc' });

    await syncOidcGroupMemberships(db, id, [], config);
    expect(await memberOf(id)).toBeUndefined();
    expect(await memberOf(id, OTHER)).toBeUndefined();
    const revoked = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.eventType, 'member.revoked'));
    expect(revoked.map((event) => event.spaceId).sort()).toEqual([OTHER, SPACE].sort());
  });

  it('keeps manual grants, including ones an administrator took over from a group', async () => {
    await syncOidcGroupMemberships(db, writer.userId, ['eng'], config);
    await syncOidcGroupMemberships(db, writer.userId, [], config);
    expect(await memberOf(writer.userId)).toMatchObject({ role: 'editor', source: 'manual' });
    expect(await memberOf(writer.userId, OTHER)).toBeUndefined();

    const id = 'gov_outsider';
    await syncOidcGroupMemberships(db, id, ['eng'], config);
    await updateSpaceMemberRole(owner, 'gov', id, 'viewer');
    await syncOidcGroupMemberships(db, id, [], config);
    expect(await memberOf(id)).toMatchObject({ role: 'viewer', source: 'manual' });

    await syncOidcGroupMemberships(db, id, ['leads'], config);
    expect(await memberOf(id)).toMatchObject({ role: 'viewer', source: 'manual' });
    await updateSpaceMemberRole(owner, 'gov', id, 'viewer', { source: 'oidc' });
    expect(await memberOf(id)).toMatchObject({ role: 'editor', source: 'oidc' });
    await syncOidcGroupMemberships(db, id, [], config);
    expect(await memberOf(id)).toBeUndefined();
  });

  it('previews exactly what applying a changed mapping then does', async () => {
    process.env.NEXTSTIAN_OIDC_DISCOVERY_URL = 'https://id.example.com/.well-known/openid-configuration';
    process.env.NEXTSTIAN_OIDC_CLIENT_ID = 'id';
    process.env.NEXTSTIAN_OIDC_CLIENT_SECRET = 'secret';
    process.env.NEXTSTIAN_OIDC_GROUP_SPACE_ROLES = 'eng=gov:editor';
    await syncOidcGroupMemberships(db, 'gov_outsider', ['eng'], oidcConfig([{ groupName: 'eng', spaceSlug: 'gov', role: 'editor' }]));
    await syncOidcGroupMemberships(db, writer.userId, ['eng'], oidcConfig([{ groupName: 'eng', spaceSlug: 'gov', role: 'editor' }]));
    const key = await issueKey(person('gov_outsider'), {
      name: 'sso key',
      scopes: ['read'],
      pathPrefixes: ['*'],
      spaceSlugs: ['gov'],
    });

    const preview = await runOidcSync(owner, { dryRun: true, mapping: 'eng=other:viewer' });
    expect(preview.changes.map((change) => [change.userId, change.spaceSlug, change.change]).sort()).toEqual([
      ['gov_outsider', 'gov', 'revoke'],
      ['gov_outsider', 'other', 'grant'],
      [writer.userId, 'gov', 'keep_manual'],
      [writer.userId, 'other', 'grant'],
    ]);
    expect(preview.changes.find((change) => change.change === 'revoke')?.affectedKeys.map((item) => item.id)).toEqual([key.key.id]);
    expect(await memberOf('gov_outsider')).toBeDefined();
    await expectCode(runOidcSync(owner, { dryRun: false, mapping: 'eng=other:viewer' }), 'bad_request');
    await expectCode(runOidcSync(lead, { dryRun: true }), 'forbidden');

    process.env.NEXTSTIAN_OIDC_GROUP_SPACE_ROLES = 'eng=other:viewer';
    const applied = await runOidcSync(owner, { dryRun: false });
    expect(applied.changes).toEqual(preview.changes);
    expect(await memberOf('gov_outsider')).toBeUndefined();
    expect(await memberOf(writer.userId)).toMatchObject({ source: 'manual' });
    await expectCode(docs.getTree(await verifyToken(key.token) as Principal, '', 'gov'), 'not_found', 'forbidden');
  });
});

describe('expired grants stop working immediately', () => {
  it('cuts off read, write, search, export, MCP and API keys the moment a space grant lapses', async () => {
    const page = await createPage('alpha.mdx', 'Alpha');
    const expiresAt = new Date(Date.now() + 2500).toISOString();
    await updateSpaceMemberRole(owner, 'gov', writer.userId, 'editor', { expiresAt });
    await updateSpaceMemberRole(owner, 'gov', lead.userId, 'admin', { expiresAt });
    const { token } = await issueKey(writer, {
      name: 'writer key',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'direct',
      spaceSlugs: ['gov'],
    });

    expect((await docs.readDoc(writer, page.path, 'gov')).title).toBe('Alpha');
    expect(await searchHits(token)).toContain('alpha');
    expect((await mcpCall(token, 'read_doc', { space: 'gov', path: page.path })).text).toContain('zebrafish');
    expect((await exportToZip(writer, 'gov')).byteLength).toBeGreaterThan(0);
    expect((await docsExport(lead)).status).toBe(200);

    await new Promise((resolve) => setTimeout(resolve, 2700));

    await expectCode(docs.readDoc(writer, page.path, 'gov'), 'not_found');
    await expectCode(
      docs.createDoc(writer, { space: 'gov', path: 'late.mdx', title: 'Late', content: 'Body.' }),
      'not_found',
      'forbidden',
    );
    expect(await searchHits(token)).not.toContain('alpha');
    expect((await mcpCall(token, 'read_doc', { space: 'gov', path: page.path })).text).not.toContain('zebrafish');
    expect((await mcpCall(token, 'create_doc', { space: 'gov', path: 'x.mdx', title: 'X', content: 'x' })).text).toMatch(
      /not_found|forbidden|unauthorized/i,
    );
    await expectCode(exportToZip(writer, 'gov'), 'not_found', 'forbidden');
    expect((await docsExport(lead)).status).toBe(404);
    const principal = await verifyToken(token);
    if (principal) await expectCode(docs.readDoc(principal, page.path, 'gov'), 'not_found', 'forbidden');
    expect(await db.select().from(schema.documents).where(eq(schema.documents.spaceId, SPACE))).toHaveLength(1);

    const { members } = await listSpaceMembers(owner, 'gov');
    expect(members.find((member) => member.userId === writer.userId)).toMatchObject({ expired: true });
    await updateSpaceMemberRole(owner, 'gov', writer.userId, 'editor', { expiresAt: null });
    expect((await docs.readDoc(writer, page.path, 'gov')).title).toBe('Alpha');
  });

  it('expires page grants on restricted pages and keeps the expiry of grants saved without one', async () => {
    const page = await createPage('secret.mdx', 'Secret');
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    await pageAccess(page.id, 'restricted', [{ subjectType: 'user', subjectId: writer.userId, role: 'editor', expiresAt: soon }]);
    expect((await docs.readDoc(writer, page.path, 'gov')).title).toBe('Secret');

    const saved = await pageAccess(page.id, 'restricted', [{ subjectType: 'user', subjectId: writer.userId, role: 'editor' }]);
    expect(saved.grants).toEqual([expect.objectContaining({ expiresAt: soon })]);

    await db.update(schema.documentPermissionGrants).set({ expiresAt: new Date(Date.now() - 1000) });
    await expectCode(docs.readDoc(writer, page.path, 'gov'), 'not_found');
    expect(await db.select().from(schema.documentPermissions)).toHaveLength(0);

    await pageAccess(page.id, 'restricted', [{ subjectType: 'user', subjectId: writer.userId, role: 'viewer', expiresAt: null }]);
    expect((await docs.readDoc(writer, page.path, 'gov')).title).toBe('Secret');
    await expectCode(
      pageAccess(page.id, 'restricted', [
        { subjectType: 'user', subjectId: writer.userId, role: 'viewer', expiresAt: '2000-01-01T00:00:00Z' },
      ]),
      'bad_request',
    );
  });

  it('lets code that only sees unexpired rows grant again over a lapsed grant', async () => {
    const page = await createPage('rollback.mdx', 'Rollback');
    await pageAccess(page.id, 'restricted', [{ subjectType: 'user', subjectId: writer.userId, role: 'viewer' }]);
    await db.update(schema.documentPermissionGrants).set({ expiresAt: new Date(Date.now() - 1000) });
    await expire(writer.userId);

    // What a rolled-back release does: the view shows nothing, so it inserts.
    await db.insert(schema.spaceMembers).values({ spaceId: SPACE, userId: writer.userId, role: 'viewer' });
    await db
      .insert(schema.documentPermissions)
      .values({ spaceId: SPACE, documentId: page.id, subjectType: 'user', subjectId: writer.userId, role: 'editor' });

    expect(await memberOf(writer.userId)).toMatchObject({ role: 'viewer', expiresAt: null });
    expect(await db.select().from(schema.documentPermissionGrants)).toEqual([expect.objectContaining({ role: 'editor', expiresAt: null })]);
    await expect(db.insert(schema.spaceMembers).values({ spaceId: SPACE, userId: writer.userId, role: 'editor' })).rejects.toThrow();
  });

  it('does not make a lapsed page grant permanent when the page is saved without a date', async () => {
    const page = await createPage('stale.mdx', 'Stale');
    const grant = { subjectType: 'user' as const, subjectId: writer.userId, role: 'viewer' as const };
    await pageAccess(page.id, 'restricted', [{ ...grant, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }]);
    await db.update(schema.documentPermissionGrants).set({ expiresAt: new Date(Date.now() - 1000) });

    const saved = await pageAccess(page.id, 'restricted', [grant]);
    expect(Date.parse(saved.grants[0].expiresAt!)).toBeLessThan(Date.now());
    await expectCode(docs.readDoc(writer, page.path, 'gov'), 'not_found');
    const events = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.targetId, page.id));
    const changes = events.filter((event) => event.eventType === 'page.access_changed');
    expect(changes.flatMap((event) => event.metadata.added as unknown[])).toHaveLength(1);
  });

  it('keeps a lapsed page grant lapsed when another save happens before the stale one', async () => {
    const page = await createPage('two-editors.mdx', 'Two editors');
    const grant = { subjectType: 'user' as const, subjectId: writer.userId, role: 'viewer' as const };
    await pageAccess(page.id, 'restricted', [{ ...grant, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }]);
    await db.update(schema.documentPermissionGrants).set({ expiresAt: new Date(Date.now() - 1000) });

    // Someone who opened the dialog after the expiry saves a list without the lapsed grant.
    await pageAccess(page.id, 'restricted', []);
    // Then someone whose dialog predates the expiry saves it back, without a date.
    await pageAccess(page.id, 'restricted', [grant]);
    await expectCode(docs.readDoc(writer, page.path, 'gov'), 'not_found');

    await pageAccess(page.id, 'restricted', [{ ...grant, expiresAt: null }]);
    expect((await docs.readDoc(writer, page.path, 'gov')).title).toBe('Two editors');
  });

  it('replaces an expired grant on re-adding and never lets an owner expire', async () => {
    await expire(writer.userId);
    await addSpaceMember(owner, 'gov', { userId: writer.userId, role: 'viewer' });
    expect(await memberOf(writer.userId)).toMatchObject({ role: 'viewer', expiresAt: null });
    await expire(writer.userId);
    await removeSpaceMember(owner, 'gov', writer.userId);
    expect(await db.select().from(schema.spaceMemberGrants).where(eq(schema.spaceMemberGrants.userId, writer.userId))).toHaveLength(0);

    const future = new Date(Date.now() + 3_600_000).toISOString();
    await expectCode(updateSpaceMemberRole(owner, 'gov', owner.userId, 'owner', { expiresAt: future }), 'bad_request');
    await updateSpaceMemberRole(owner, 'gov', lead.userId, 'admin', { expiresAt: future });
    await updateSpaceMemberRole(owner, 'gov', lead.userId, 'owner');
    expect(await memberOf(lead.userId)).toMatchObject({ role: 'owner', expiresAt: null });
  });
});

describe('access review', () => {
  it('snapshots grants, applies approved revocations once and leaves changed grants alone', async () => {
    const page = await createPage('reviewed.mdx', 'Reviewed');
    await pageAccess(page.id, 'restricted', [{ subjectType: 'user', subjectId: writer.userId, role: 'viewer' }]);
    const { key, token } = await issueKey(writer, {
      name: 'bot',
      scopes: ['read'],
      pathPrefixes: ['*'],
      spaceSlugs: ['gov'],
    });
    await addSpaceMember(owner, 'gov', { userId: 'gov_outsider', role: 'viewer' });

    const review = await startAccessReview(lead, 'gov');
    await expectCode(startAccessReview(owner, 'gov'), 'already_exists');
    await expectCode(startAccessReview(writer, 'gov'), 'forbidden');
    await expectCode(getAccessReview(lead, 'other', review.id), 'not_found');
    await expectCode(approveAccessReview(lead, 'gov', review.id), 'bad_request');

    const find = (kind: string, subjectId: string) =>
      review.items.find((item) => item.kind === kind && item.subjectId === subjectId)!;
    expect(find('api_key', key.id).ownerName).toBe(writer.name);
    const revoke = new Set([
      find('member', 'gov_outsider').id,
      find('member', writer.userId).id,
      find('page_grant', writer.userId).id,
      find('api_key', key.id).id,
    ]);
    await decideAccessReview(
      lead,
      'gov',
      review.id,
      review.items.map((item) => ({ itemId: item.id, decision: revoke.has(item.id) ? 'revoke' : 'keep' })),
    );
    await updateSpaceMemberRole(owner, 'gov', 'gov_outsider', 'editor');

    const done = await approveAccessReview(lead, 'gov', review.id);
    expect(done.status).toBe('completed');
    const outcome = (kind: string, subjectId: string) =>
      done.items.find((item) => item.kind === kind && item.subjectId === subjectId)!.outcome;
    expect(outcome('member', 'gov_outsider')).toBe('changed');
    expect(outcome('member', writer.userId)).toBe('revoked');
    expect(outcome('page_grant', writer.userId)).toBe('revoked');
    expect(outcome('api_key', key.id)).toBe('revoked');
    expect(await memberOf('gov_outsider')).toMatchObject({ role: 'editor' });
    expect(await memberOf(writer.userId)).toBeUndefined();
    expect(await verifyToken(token)).toBeNull();
    await expectCode(approveAccessReview(lead, 'gov', review.id), 'bad_request');
  });

  it('does not let a space admin revoke the key of a site owner or another admin', async () => {
    const boss = person('gov_boss', 'owner');
    await db.insert(schema.user).values({ id: boss.userId, name: boss.name, email: boss.email, emailVerified: true, role: boss.role });
    await addSpaceMember(owner, 'gov', { userId: boss.userId, role: 'editor' });
    const { key, token } = await issueKey(boss, { name: 'boss key', scopes: ['read'], pathPrefixes: ['*'], spaceSlugs: ['gov'] });
    const review = await startAccessReview(lead, 'gov');
    await decideAccessReview(
      lead,
      'gov',
      review.id,
      review.items.map((item) => ({ itemId: item.id, decision: item.subjectId === key.id ? 'revoke' : 'keep' })),
    );

    await expectCode(approveAccessReview(lead, 'gov', review.id), 'forbidden');
    expect(await verifyToken(token)).not.toBeNull();
    await approveAccessReview(owner, 'gov', review.id);
    expect(await verifyToken(token)).toBeNull();
  });

  it('treats a key handed over or re-scoped after the snapshot as changed', async () => {
    const issue = async (name: string) =>
      (await issueKey(writer, { name, scopes: ['read'], pathPrefixes: ['*'], spaceSlugs: ['gov'] })).key;
    const [moved, narrowed, untouched] = [await issue('moved'), await issue('narrowed'), await issue('untouched')];
    const review = await startAccessReview(owner, 'gov');
    expect(JSON.stringify(review)).not.toContain('grantState');
    await transferKey(owner, moved.id, lead.userId);
    await updateKey(writer, { id: narrowed.id, name: 'narrowed', scopes: ['read'], pathPrefixes: ['gov/open'], spaceSlugs: ['gov'] });
    await decideAccessReview(
      owner,
      'gov',
      review.id,
      review.items.map((item) => ({ itemId: item.id, decision: item.kind === 'api_key' ? 'revoke' : 'keep' })),
    );

    const done = await approveAccessReview(owner, 'gov', review.id);
    const outcome = (id: string) => done.items.find((item) => item.kind === 'api_key' && item.subjectId === id)!.outcome;
    expect([outcome(moved.id), outcome(narrowed.id), outcome(untouched.id)]).toEqual(['changed', 'changed', 'revoked']);
  });

  it('does not let a space admin revoke an owner', async () => {
    const review = await startAccessReview(lead, 'gov');
    await decideAccessReview(
      lead,
      'gov',
      review.id,
      review.items.map((item) => ({ itemId: item.id, decision: item.subjectId === owner.userId ? 'revoke' : 'keep' })),
    );
    await expectCode(approveAccessReview(lead, 'gov', review.id), 'forbidden');
    expect(await memberOf(owner.userId)).toMatchObject({ role: 'owner' });
  });
});

describe('audit export', () => {
  const note = (spaceId: string, metadata: Record<string, unknown>, targetType = 'space', targetId = spaceId) =>
    recordAuditEvent(db, { spaceId, actorType: 'user', actorId: 'x', actorName: 'x@example.com', eventType: 'test.note', targetType, targetId, metadata });

  it('stays inside one space, redacts secrets and is refused to non-managers', async () => {
    await note(SPACE, { marker: 'gov-only', secret: 'whsec_do_not_leak', contact: 'someone@corp.com', nested: { token: 'abc' }, url: 'https://u:p@hooks.example.com/path?key=1' });
    await note(OTHER, { marker: 'other-only' });

    const response = await auditExportGet(request('/api/admin/spaces/gov/audit/export?format=csv'), {
      params: Promise.resolve({ slug: 'gov' }),
    });
    expect(response.status).toBe(401);

    const result = await exportSpaceAudit(lead, 'gov');
    const text = JSON.stringify(result) + auditCsv(result.events);
    expect(text).toContain('gov-only');
    expect(text).not.toMatch(/other-only|whsec_do_not_leak|someone@corp|x@example|u:p|path\?key|"abc"/);
    expect(text).toContain('s***@corp.com');
    await expectCode(exportSpaceAudit(writer, 'gov'), 'forbidden');
    await expectCode(exportSpaceAudit(lead, 'other'), 'not_found');
    await expectCode(exportSiteAudit(lead), 'forbidden');
    expect(auditCsv([{ ...result.events[0], actorName: '=HYPERLINK("x")' }])).toContain('"\'=HYPERLINK(""x"")"');
  });

  it('keeps the other spaces of a shared key out of the export', async () => {
    const grant = { name: 'shared', scopes: ['read'], pathPrefixes: ['*'], spaceSlugs: ['gov', 'other'] };
    const { key } = await issueKey(owner, grant);
    await updateKey(owner, { ...grant, id: key.id, scopes: ['read', 'write'] });

    const exported = await exportSpaceAudit(lead, 'gov');
    expect(exported.events.map((event) => event.eventType)).toContain('key.updated');
    expect(JSON.stringify(exported)).not.toContain(OTHER);
  });

  it('filters page events by the page ancestor chain for restricted API keys', async () => {
    const open = await createPage('open.mdx', 'Open');
    const vault = await createPage('vault.mdx', 'Vault');
    const child = await createPage('vault/child.mdx', 'Child', vault.id);
    await pageAccess(vault.id, 'restricted', []);
    for (const page of [open, vault, child]) await note(SPACE, { marker: `page-${page.title}` }, 'document', page.id);

    const { token } = await issueKey(owner, { name: 'siem', scopes: ['read', 'admin'], pathPrefixes: ['*'], writeMode: 'direct', spaceSlugs: ['gov'] });
    const exported = await (
      await auditExportGet(request('/api/admin/spaces/gov/audit/export', { token }), { params: Promise.resolve({ slug: 'gov' }) })
    ).text();
    expect(exported).toContain('page-Open');
    expect(exported).not.toMatch(/page-Vault|page-Child/);
    await expectCode(exportSpaceAudit((await verifyToken(token))!, 'gov', { pageId: vault.id }), 'not_found');

    const narrowed = await issueKey(owner, { name: 'narrow', scopes: ['admin', 'read'], pathPrefixes: ['gov/open'], writeMode: 'direct', spaceSlugs: ['gov'] });
    const scoped = await exportSpaceAudit((await verifyToken(narrowed.token))!, 'gov');
    expect(scoped.events.every((event) => event.targetType === 'document' && event.targetId === open.id)).toBe(true);

    const all = JSON.stringify(await exportSpaceAudit(lead, 'gov'));
    expect(all).toMatch(/page-Child/);
    const subtree = await exportSpaceAudit(lead, 'gov', { pageId: vault.id });
    expect(new Set(subtree.events.map((event) => event.targetId))).toEqual(new Set([vault.id, child.id]));
  });

  it('deletes events past the operator retention window and nothing else', async () => {
    const old = await note(SPACE, { marker: 'ancient' });
    await db.update(schema.auditEvents).set({ createdAt: new Date(Date.now() - 100 * 86_400_000) }).where(eq(schema.auditEvents.id, old.id));
    await note(SPACE, { marker: 'recent' });

    expect(await purgeAuditEvents()).toEqual({ events: 0, reviews: 0 });
    process.env.NEXTSTIAN_AUDIT_RETENTION_DAYS = '1';
    expect(await purgeAuditEvents()).toEqual({ events: 0, reviews: 0 });
    process.env.NEXTSTIAN_AUDIT_RETENTION_DAYS = '90';
    expect(JSON.stringify(await exportSpaceAudit(lead, 'gov'))).not.toContain('ancient');
    expect((await purgeAuditEvents()).events).toBe(1);
    expect(JSON.stringify(await exportSpaceAudit(lead, 'gov'))).toContain('recent');
  });
});

describe('emergency key rotation and access revocation', () => {
  it('kills the old secret at once and keeps the key page grants', async () => {
    const page = await createPage('keyed.mdx', 'Keyed');
    const issued = await issueKey(writer, { name: 'svc', scopes: ['read'], pathPrefixes: ['*'], spaceSlugs: ['gov'] });
    await pageAccess(page.id, 'restricted', [{ subjectType: 'api_key', subjectId: issued.key.id, role: 'viewer' }]);

    await expectCode(rotateKey(owner, issued.key.id), 'forbidden');
    const response = await asSession(writer, () =>
      keysPatch(request('/api/admin/keys', { method: 'PATCH', body: { id: issued.key.id, action: 'rotate' } })),
    );
    const rotated = (await response.json()) as { token: string; key: { id: string; rotatedAt?: string } };
    expect(rotated.key.id).toBe(issued.key.id);
    expect(rotated.key.rotatedAt).toBeTruthy();
    expect(await verifyToken(issued.token)).toBeNull();
    expect((await mcpCall(issued.token, 'read_doc', { space: 'gov', path: page.path })).text).not.toContain('zebrafish');
    expect((await docs.readDoc((await verifyToken(rotated.token))!, page.path, 'gov')).title).toBe('Keyed');

    await expectCode(transferKey(writer, issued.key.id, lead.userId), 'forbidden');
    await expectCode(transferKey(owner, issued.key.id, 'gov_outsider'), 'bad_request');
    expect(await revealKeySecret(writer, issued.key.id)).toBe(rotated.token);
    const moved = await transferKey(owner, issued.key.id, lead.userId);
    expect(moved).toMatchObject({ userId: lead.userId, pendingRotation: true });
    expect(await verifyToken(rotated.token)).toBeNull();
    expect(moved.recoverable).toBe(false);
    await expectCode(revealKeySecret(writer, issued.key.id), 'not_found');
    await expectCode(revealKeySecret(lead, issued.key.id), 'not_found');
    await expectCode(storeKeySecret(lead, issued.key.id, rotated.token), 'bad_request');
    const renewed = await rotateKey(lead, issued.key.id);
    expect(await revealKeySecret(lead, issued.key.id)).toBe(renewed.token);
    expect(await verifyToken(renewed.token)).not.toBeNull();
    expect((await listKeys(lead)).find((key) => key.id === issued.key.id)).toMatchObject({ pendingRotation: false });

    const events = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.targetId, issued.key.id));
    expect(events.map((event) => event.eventType)).toEqual(
      expect.arrayContaining(['key.issued', 'key.rotated', 'key.transferred']),
    );
    expect(JSON.stringify(events)).not.toContain('sk_doc_');
  });

  async function oauthToken(user: UserPrincipal) {
    const redirectUri = 'http://127.0.0.1:8765/callback';
    const verifier = 'v'.repeat(64);
    const { createHash } = await import('node:crypto');
    const client = await registerOAuthClient({ name: 'cli', redirectUris: [redirectUri] });
    const code = await createAuthorizationCode({
      clientId: client.clientId,
      user,
      redirectUri,
      codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
      scopes: ['read'],
    });
    const tokens = await redeemAuthorizationCode({ code, clientId: client.clientId, redirectUri, codeVerifier: verifier });
    return tokens.access_token;
  }

  const patchUser = (actor: UserPrincipal, body: Record<string, unknown>) =>
    asSession(actor, () => usersPatch(request('/api/admin/users', { method: 'PATCH', body })));

  it('ends sessions, OAuth grants and optionally keys, and does not revive OAuth after re-enabling', async () => {
    const token = await oauthToken(writer);
    const key = await issueKey(writer, { name: 'svc', scopes: ['read'], pathPrefixes: ['*'], spaceSlugs: ['gov'] });
    await db.insert(schema.session).values({ id: 's1', token: 't1', userId: writer.userId, expiresAt: new Date(Date.now() + 3_600_000) });

    const kept = await (await patchUser(owner, { id: writer.userId, action: 'revoke-access' })).json();
    expect(kept).toMatchObject({ ok: true, sessions: 1, keys: 0 });
    expect(await verifyToken(token)).toBeNull();
    expect(await verifyToken(key.token)).not.toBeNull();
    await patchUser(owner, { id: writer.userId, action: 'revoke-access', revokeKeys: true });
    expect(await verifyToken(key.token)).toBeNull();

    const second = await oauthToken(writer);
    await patchUser(owner, { id: writer.userId, action: 'disable' });
    await patchUser(owner, { id: writer.userId, action: 'enable' });
    expect(await verifyToken(second)).toBeNull();
  });

  it('ends OAuth grants that an earlier release left behind when the account is enabled', async () => {
    const token = await oauthToken(writer);
    await db.update(schema.user).set({ disabledAt: new Date() }).where(eq(schema.user.id, writer.userId));
    await patchUser(owner, { id: writer.userId, action: 'enable' });
    expect(await verifyToken(token)).toBeNull();
  });

  it('leaves the OAuth grants of an account that was never disabled alone on enable', async () => {
    const token = await oauthToken(writer);
    await patchUser(owner, { id: writer.userId, action: 'enable' });
    expect(await verifyToken(token)).not.toBeNull();
  });

  it('recovers an account from the server shell and audits it at site level', async () => {
    await db.update(schema.user).set({ disabledAt: new Date() }).where(eq(schema.user.id, lead.userId));
    await db.insert(schema.session).values({ id: 's2', token: 't2', userId: lead.userId, expiresAt: new Date(Date.now() + 3_600_000) });

    const result = await recoverAccount({ email: lead.email, password: 'NewPassword123!', enable: true });
    expect(result.sessions).toBe(1);
    const [user] = await db.select().from(schema.user).where(eq(schema.user.id, lead.userId));
    expect(user.disabledAt).toBeNull();
    const site = await exportSiteAudit(owner);
    expect(site.events.map((event) => event.eventType)).toContain('user.password_recovered');
    expect(JSON.stringify(site)).not.toContain('NewPassword123!');
    expect(JSON.stringify(await exportSpaceAudit(lead, 'gov'))).not.toContain('user.password_recovered');
    await expectCode(recoverAccount({ email: 'nobody@example.com' }), 'not_found');
  });
});

describe('migration', () => {
  it('marks only the memberships group sync recorded as creating as group-managed', async () => {
    const raw = new PGlite();
    const files = readdirSync('drizzle').filter((name) => name.endsWith('.sql')).sort();
    const apply = async (names: string[]) => {
      for (const name of names) await raw.exec(readFileSync(`drizzle/${name}`, 'utf8'));
    };
    await apply(files.filter((name) => name < '0016'));
    await raw.exec(`
      INSERT INTO "user" (id, name, email) VALUES ('made', 'a', 'a@x.test'), ('sso', 'b', 'b@x.test');
      INSERT INTO spaces (id, slug, name) VALUES ('s', 's', 's');
      INSERT INTO space_members (space_id, user_id, role) VALUES ('s', 'made', 'viewer'), ('s', 'sso', 'viewer');
      INSERT INTO oidc_group_memberships (user_id, space_id, group_name, role, created_member)
        VALUES ('made', 's', 'eng', 'viewer', true), ('sso', 's', 'eng', 'viewer', false);
    `);
    await apply(files.filter((name) => name.startsWith('0016')));

    const { rows } = await raw.query('SELECT user_id, source FROM space_member_grants ORDER BY user_id');
    expect(rows).toEqual([
      { user_id: 'made', source: 'oidc' },
      { user_id: 'sso', source: 'manual' },
    ]);
    await raw.close();
  });

  it('keeps the views in step with their grant tables', async () => {
    expect(await db.select().from(schema.spaceMembers).where(eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID))).toBeDefined();
    await db.insert(schema.spaceMembers).values({ spaceId: SPACE, userId: 'gov_outsider', role: 'viewer' }).onConflictDoNothing();
    await db.insert(schema.spaceMembers).values({ spaceId: SPACE, userId: 'gov_outsider', role: 'editor' }).onConflictDoNothing();
    expect(await memberOf('gov_outsider')).toMatchObject({ role: 'viewer', source: 'manual' });
    await expect(
      db.insert(schema.spaceMemberGrants).values({ spaceId: OTHER, userId: 'gov_outsider', role: 'owner', expiresAt: new Date() }),
    ).rejects.toThrow();
  });
});
