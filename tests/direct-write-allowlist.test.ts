import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deleteAsset, uploadAsset } from '@/lib/assets/service';
import { setAssetStorageDriverForTests, type AssetStorageDriver } from '@/lib/assets/storage';
import { issueKey, listKeys, revokeKey, transferKey, verifyToken } from '@/lib/auth/keys';
import {
  createAuthorizationCode,
  redeemAuthorizationCode,
  refreshOAuthToken,
  registerOAuthClient,
  revokeOAuthGrant,
  verifyOAuthAccessToken,
} from '@/lib/auth/oauth';
import { createDeviceAuthorization, decideDeviceRequest, normalizeUserCode, redeemDeviceCode } from '@/lib/auth/oauth-device';
import { createUserPrincipal, type ApiKeyPrincipal, type UserPrincipal } from '@/lib/auth/types';
import { listInbox } from '@/lib/collab/inbox';
import { closeDb, createPgPool, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { createDatabaseView, updateDatabaseDefinition } from '@/lib/docs/database';
import {
  addDirectWrite,
  approveDirectWrite,
  listDirectWrites,
  MAX_PENDING_DIRECT_WRITE_REQUESTS,
  proposalNote,
  rejectDirectWrite,
  requestDirectWrite,
  revokeDirectWrite,
  type DirectWriteRequestResult,
} from '@/lib/docs/direct-write-requests';
import { describeEffectiveAccess } from '@/lib/docs/effective-access';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import * as docs from '@/lib/docs/service';
import { clearSearchCacheForTests } from '@/lib/docs/source';
import { getAccessReview, startAccessReview } from '@/lib/governance/access-review';
import { getProposal } from '@/lib/proposals/service';
import { PATCH as decideDirectWriteRoute, POST as addDirectWriteRoute } from '@/app/api/admin/direct-writes/route';

const person = (id: string, role: 'owner' | 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });
const siteOwner = person('dw_site_owner', 'owner');
const editor = person('dw_editor', 'member');
const colleague = person('dw_colleague', 'member');
const admin = person('dw_admin', 'owner');

const MCP = { viaMcp: true } as const;
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

const prevSkipStarterSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
let db: AppDb;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

afterAll(async () => {
  setAssetStorageDriverForTests(null);
  if (prevSkipStarterSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = prevSkipStarterSeed;
  await closeDb();
});

beforeEach(async () => {
  clearSearchCacheForTests();
  const objects = new Map<string, Uint8Array>();
  const driver: AssetStorageDriver = {
    async put(key, bytes) {
      objects.set(key, new Uint8Array(bytes));
    },
    async get(key) {
      return objects.get(key) ?? null;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
  setAssetStorageDriverForTests(driver);
  db = await resetDbForTests({ dataDir: 'memory://' });
  await db.insert(schema.user).values(
    [siteOwner, editor, colleague, admin].map((user) => ({ id: user.userId, name: user.name, email: user.email, emailVerified: true, role: user.role })),
  );
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: siteOwner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: colleague.userId, role: 'editor' },
  ]);
  for (const [path, title] of [
    ['docs/a.mdx', 'A'],
    ['docs-old/b.mdx', 'B'],
    ['other/c.mdx', 'C'],
  ]) {
    await docs.createDoc(siteOwner, { space: 'main', path, title, content: '## One\n\nFirst.\n' });
  }
});

async function proposeKey(owner: UserPrincipal = editor, pathPrefixes = ['*']): Promise<ApiKeyPrincipal> {
  const issued = await issueKey(owner, {
    name: `Bot of ${owner.userId}`,
    scopes: ['read', 'write', 'tree', 'delete'],
    pathPrefixes,
    spaceIds: [DEFAULT_SPACE_ID],
    writeMode: 'propose',
  });
  return (await verifyToken(issued.token))!;
}

async function allow(principal: ApiKeyPrincipal, owner: UserPrincipal, target: { folder: string } | { path: string }) {
  const requested = (await requestDirectWrite(principal, { space: 'main', ...target, reason: 'Fix typos' })) as DirectWriteRequestResult;
  expect(requested.status).toBe('pending');
  await approveDirectWrite(owner, requested.id, 7);
  return requested.id;
}

async function version(path: string): Promise<number> {
  return (await docs.readDoc(siteOwner, path, 'main')).version;
}

const replace = (principal: ApiKeyPrincipal, path: string, expectedVersion: number, options: { viaMcp?: boolean } = MCP) =>
  docs.replaceDoc(principal, { space: 'main', path, content: '---\ntitle: New\n---\n\nChanged.\n', expectedVersion }, options);

const proposed = (result: object) => docs.isProposedWriteResult(result as Parameters<typeof docs.isProposedWriteResult>[0]);

describe('direct-write allowlist for a proposal-mode API key', () => {
  it('writes directly inside the folder and files proposals elsewhere, including a folder with the same prefix', async () => {
    const bot = await proposeKey();
    const queued = await replace(bot, 'docs/a.mdx', 1);
    expect(proposed(queued)).toBe(true);
    await allow(bot, editor, { folder: 'docs' });

    const created = await docs.createDoc(bot, { space: 'main', path: 'docs/new.mdx', title: 'New', content: 'Hello' }, MCP);
    expect(proposed(created)).toBe(false);
    expect(await version('docs/new.mdx')).toBe(1);
    expect(
      proposed(await docs.patchSection(bot, { space: 'main', path: 'docs/a.mdx', heading: 'One', content: 'Patched.', expectedVersion: 1 }, MCP)),
    ).toBe(false);
    expect(proposed(await replace(bot, 'docs/a.mdx', 2))).toBe(false);
    expect(proposed(await docs.updateFrontmatter(bot, { space: 'main', path: 'docs/a.mdx', set: { description: 'D' } }, MCP))).toBe(false);
    expect(await version('docs/a.mdx')).toBe(4);

    const parent = await docs.readDoc(siteOwner, 'docs/a.mdx', 'main');
    const child = await docs.createDoc(bot, { space: 'main', parentId: parent.docId, title: 'Child', content: 'Under A' }, MCP);
    expect(proposed(child)).toBe(false);

    expect(proposed(await replace(bot, 'docs-old/b.mdx', 1))).toBe(true);
    expect(proposed(await docs.createDoc(bot, { space: 'main', path: 'docs-old/x.mdx', title: 'X', content: 'x' }, MCP))).toBe(true);
    expect(proposed(await replace(bot, 'other/c.mdx', 1))).toBe(true);
    expect(await version('docs-old/b.mdx')).toBe(1);

    // Not MCP: unchanged proposal behavior.
    expect(proposed(await replace(bot, 'docs/a.mdx', 4, {}))).toBe(true);
    // A proposal filed before the approval stays pending.
    expect((await getProposal(siteOwner, (queued as unknown as { proposalId: string }).proposalId)).status).toBe('pending');
  });

  it('follows a page by its ID across a link change, and drops a page moved out of the folder', async () => {
    const bot = await proposeKey();
    await allow(bot, editor, { path: 'other/c.mdx' });
    await allow(bot, editor, { folder: 'docs' });
    await docs.moveDoc(siteOwner, { space: 'main', from: 'other/c.mdx', to: 'other/renamed.mdx' });
    expect(proposed(await replace(bot, 'other/renamed.mdx', await version('other/renamed.mdx')))).toBe(false);

    await docs.moveDoc(siteOwner, { space: 'main', from: 'docs/a.mdx', to: 'outside/a.mdx' });
    expect(proposed(await replace(bot, 'outside/a.mdx', await version('outside/a.mdx')))).toBe(true);
  });

  it('needs the parent page inside the allowlist too when a new page names one', async () => {
    const bot = await proposeKey();
    await allow(bot, editor, { folder: 'docs' });
    const outside = await docs.readDoc(siteOwner, 'other/c.mdx', 'main');
    await expect(
      docs.createDoc(bot, { space: 'main', path: 'docs/under-other.mdx', parentId: outside.docId, title: 'X', content: 'x' }, MCP),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(docs.readDoc(siteOwner, 'docs/under-other.mdx', 'main')).rejects.toMatchObject({ code: 'not_found' });

    const table = await docs.createDoc(siteOwner, { space: 'main', path: 'other/tasks.mdx', title: 'Tasks', content: 'Tasks\n' });
    await updateDatabaseDefinition(siteOwner, 'main', table.docId, {
      properties: [{ key: 'status', name: 'Status', type: 'select', options: ['open'] }],
      expectedVersion: table.version,
    });
    await expect(
      docs.createDoc(bot, { space: 'main', path: 'docs/row.mdx', parentId: table.docId, title: 'Row', content: 'r' }, MCP),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      docs.createDoc(bot, { space: 'main', parentId: table.docId, title: 'Row two', content: 'r' }, MCP),
    ).rejects.toMatchObject({ code: 'bad_request' });
    const rows = await db.select({ id: schema.documents.id }).from(schema.documents).where(eq(schema.documents.parentId, table.docId));
    expect(rows).toHaveLength(0);

    const inside = await docs.readDoc(siteOwner, 'docs/a.mdx', 'main');
    expect(
      proposed(await docs.createDoc(bot, { space: 'main', path: 'docs/child.mdx', parentId: inside.docId, title: 'C', content: 'c' }, MCP)),
    ).toBe(false);
  });

  it('writes a batch directly only when every operation is covered', async () => {
    const bot = await proposeKey();
    await allow(bot, editor, { folder: 'docs' });
    const direct = await docs.batchWriteDocs(
      bot,
      {
        space: 'main',
        operations: [
          { action: 'replace_doc', path: 'docs/a.mdx', content: '---\ntitle: A2\n---\n\nBatch.\n', expectedVersion: 1 },
          { action: 'create_doc', path: 'docs/z.mdx', title: 'Z', content: 'z' },
        ],
      },
      MCP,
    );
    expect(direct.mode).toBe('direct');

    const mixed = await docs.batchWriteDocs(
      bot,
      {
        space: 'main',
        operations: [
          { action: 'replace_doc', path: 'docs/a.mdx', content: '---\ntitle: A3\n---\n\nBatch.\n', expectedVersion: 2 },
          { action: 'replace_doc', path: 'other/c.mdx', content: '---\ntitle: C2\n---\n\nBatch.\n', expectedVersion: 1 },
        ],
      },
      MCP,
    );
    expect(mixed.mode).toBe('propose');
    expect(mixed.count).toBe(2);
    expect(await version('docs/a.mdx')).toBe(2);
    expect(await version('other/c.mdx')).toBe(1);
  });

  it('still refuses moves, reordering, deletion, restores, attachment deletion, page permissions and database views', async () => {
    const bot = await proposeKey();
    await allow(bot, editor, { folder: 'docs' });
    const page = await docs.readDoc(siteOwner, 'docs/a.mdx', 'main');
    await expect(docs.moveDoc(bot, { space: 'main', from: 'docs/a.mdx', to: 'docs/a2.mdx' }, MCP)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(docs.reorderTree(bot, { space: 'main', folder: 'docs', pages: ['...'] }, MCP)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(docs.deleteDoc(bot, { space: 'main', path: 'docs/a.mdx' }, MCP)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(docs.restoreRevision(bot, { space: 'main', path: 'docs/a.mdx', version: 1 }, MCP)).rejects.toMatchObject({ code: 'forbidden' });

    const { asset } = await uploadAsset(bot, 'main', { filename: 'shot.png', bytes: PNG });
    await expect(deleteAsset(bot, 'main', asset.id)).rejects.toMatchObject({ code: 'forbidden' });

    const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    await expect(
      updatePageAccess(db, bot, space!, 'editor', { id: page.docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit', path: page.path }, { accessMode: 'restricted', grants: [] }),
    ).rejects.toMatchObject({ code: expect.stringMatching(/forbidden|not_found/) });

    const table = await docs.createDoc(siteOwner, { space: 'main', path: 'docs/tasks.mdx', title: 'Tasks', content: 'Tasks\n' });
    await updateDatabaseDefinition(siteOwner, 'main', table.docId, {
      properties: [{ key: 'status', name: 'Status', type: 'select', options: ['open'] }],
      expectedVersion: table.version,
    });
    await expect(createDatabaseView(bot, 'main', table.docId, { name: 'Mine' })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('publishes the writer’s own pending image used by a direct write', async () => {
    const bot = await proposeKey();
    await allow(bot, editor, { folder: 'docs' });
    const { asset, markdownRef } = await uploadAsset(bot, 'main', { filename: 'diagram.png', bytes: PNG });
    expect(asset.pendingReview).toBe(true);
    const created = await docs.createDoc(bot, { space: 'main', path: 'docs/pic.mdx', title: 'Pic', content: markdownRef }, MCP);
    expect(proposed(created)).toBe(false);
    const [row] = await db.select().from(schema.assets).where(eq(schema.assets.id, asset.id));
    expect(row.pendingOwner).toBeNull();
    expect(row.documentId).toBe(created.docId);
  });
});

describe('who may approve, and what an entry may cover', () => {
  it('lets only the credential owner decide, and only within what the credential reaches', async () => {
    const bot = await proposeKey(editor, ['docs']);
    const requested = (await requestDirectWrite(bot, { space: 'main', folder: 'docs/guides', reason: 'Docs' })) as DirectWriteRequestResult;
    await expect(approveDirectWrite(colleague, requested.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(rejectDirectWrite(colleague, requested.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(revokeDirectWrite(siteOwner, requested.id)).rejects.toMatchObject({ code: 'not_found' });

    const colleagueBot = await proposeKey(colleague);
    await expect(
      addDirectWrite(colleague, { credentialType: 'api_key', credentialId: bot.keyId, space: 'main', folder: 'docs' }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      addDirectWrite(editor, { credentialType: 'api_key', credentialId: colleagueBot.keyId, space: 'main', folder: 'docs' }),
    ).rejects.toMatchObject({ code: 'not_found' });

    await expect(requestDirectWrite(bot, { space: 'main', folder: 'other', reason: 'x' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(requestDirectWrite(bot, { space: 'main', folder: 'docs-old', reason: 'x' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(addDirectWrite(editor, { credentialType: 'api_key', credentialId: bot.keyId, space: 'main', folder: 'other' })).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(requestDirectWrite(bot, { space: 'main', folder: '/', reason: 'x' })).rejects.toMatchObject({ code: 'bad_request' });

    const entry = await approveDirectWrite(editor, requested.id, 30);
    expect(entry.status).toBe('approved');
    expect(new Date(entry.expiresAt!).getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);
  });

  it('does not let a key approve or add entries for itself over REST', async () => {
    const issued = await issueKey(editor, {
      name: 'Self approver',
      scopes: ['read', 'write', 'tree', 'delete'],
      pathPrefixes: ['*'],
      spaceIds: [DEFAULT_SPACE_ID],
      writeMode: 'propose',
    });
    const bot = (await verifyToken(issued.token))!;
    const requested = (await requestDirectWrite(bot, { space: 'main', folder: 'docs', reason: 'x' })) as DirectWriteRequestResult;
    const call = (method: string, body: unknown) =>
      new Request('http://127.0.0.1:3000/api/admin/direct-writes', {
        method,
        headers: { host: '127.0.0.1:3000', authorization: `Bearer ${issued.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    expect((await decideDirectWriteRoute(call('PATCH', { action: 'approve', id: requested.id, days: 30 }))).ok).toBe(false);
    expect(
      (await addDirectWriteRoute(call('POST', { credentialType: 'api_key', credentialId: bot.keyId, space: 'main', folder: 'other' }))).ok,
    ).toBe(false);
    const [row] = await db.select().from(schema.directWriteAllowlist).where(eq(schema.directWriteAllowlist.id, requested.id));
    expect(row.status).toBe('pending');
    expect(proposed(await replace(bot, 'docs/a.mdx', 1))).toBe(true);
    expect((await listDirectWrites(editor)).entries).toHaveLength(1);
  });

  it('answers the same for a page the owner cannot see as for a missing one when adding by path', async () => {
    const bot = await proposeKey();
    await db.insert(schema.spaces).values({ id: 'space_dw_secret', slug: 'dw-secret', name: 'Secret', visibility: 'private' });
    await db.insert(schema.spaceMembers).values({ spaceId: 'space_dw_secret', userId: siteOwner.userId, role: 'owner' });
    await docs.createDoc(siteOwner, { space: 'dw-secret', path: 'plans.mdx', title: 'Plans', content: 'p' });
    const add = (space: string, path: string) =>
      addDirectWrite(editor, { credentialType: 'api_key', credentialId: bot.keyId, space, path }).then(
        () => 'added',
        (error: { code?: string; message?: string }) => `${error.code}: ${error.message}`,
      );
    const missingSpace = await add('dw-nowhere', 'plans.mdx');
    expect(missingSpace).toMatch(/^not_found/);
    expect(await add('dw-secret', 'plans.mdx')).toBe(missingSpace);
    expect(await add('dw-secret', 'nothing.mdx')).toBe(missingSpace);

    const page = await docs.readDoc(siteOwner, 'other/c.mdx', 'main');
    const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    await updatePageAccess(db, siteOwner, space!, 'owner', { id: page.docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit', path: page.path }, {
      accessMode: 'restricted',
      grants: [{ subjectType: 'user', subjectId: colleague.userId, role: 'editor' }],
    });
    const missingPage = await add('main', 'other/none.mdx');
    expect(missingPage).toMatch(/^not_found/);
    expect(await add('main', 'other/c.mdx')).toBe(missingPage);
    expect(await add('main', 'docs/a.mdx')).toBe('added');
  });

  it('refuses a page the credential cannot edit and an approver without edit rights', async () => {
    const bot = await proposeKey();
    const page = await docs.readDoc(siteOwner, 'other/c.mdx', 'main');
    const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    const requested = (await requestDirectWrite(bot, { space: 'main', path: 'other/c.mdx', reason: 'x' })) as DirectWriteRequestResult;
    await updatePageAccess(db, siteOwner, space!, 'owner', { id: page.docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit', path: page.path }, {
      accessMode: 'restricted',
      grants: [{ subjectType: 'user', subjectId: editor.userId, role: 'editor' }],
    });
    await expect(approveDirectWrite(editor, requested.id)).rejects.toMatchObject({ code: 'forbidden' });

    const folder = (await requestDirectWrite(bot, { space: 'main', folder: 'docs', reason: 'x' })) as DirectWriteRequestResult;
    await db.update(schema.spaceMemberGrants).set({ role: 'viewer' }).where(eq(schema.spaceMemberGrants.userId, editor.userId));
    await expect(approveDirectWrite(editor, folder.id)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('stops applying at once when the page permission, space role, entry, key or expiry changes', async () => {
    const bot = await proposeKey();
    const entryId = await allow(bot, editor, { folder: 'docs' });
    expect(proposed(await replace(bot, 'docs/a.mdx', 1))).toBe(false);

    await db
      .update(schema.directWriteAllowlist)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.directWriteAllowlist.id, entryId));
    expect(proposed(await replace(bot, 'docs/a.mdx', 2))).toBe(true);
    await db
      .update(schema.directWriteAllowlist)
      .set({ expiresAt: new Date(Date.now() + 86_400_000) })
      .where(eq(schema.directWriteAllowlist.id, entryId));
    expect(proposed(await replace(bot, 'docs/a.mdx', 2))).toBe(false);

    const page = await docs.readDoc(siteOwner, 'docs/a.mdx', 'main');
    const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    await updatePageAccess(db, siteOwner, space!, 'owner', { id: page.docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit', path: page.path }, {
      accessMode: 'restricted',
      grants: [{ subjectType: 'user', subjectId: editor.userId, role: 'editor' }],
    });
    await expect(replace(bot, 'docs/a.mdx', 3)).rejects.toMatchObject({ code: expect.stringMatching(/forbidden|not_found/) });
    await updatePageAccess(db, siteOwner, space!, 'owner', { id: page.docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'restricted', path: page.path }, {
      accessMode: 'inherit',
      grants: [],
    });

    await db.update(schema.spaceMemberGrants).set({ role: 'viewer' }).where(eq(schema.spaceMemberGrants.userId, editor.userId));
    await expect(replace(bot, 'docs/a.mdx', 3)).rejects.toMatchObject({ code: 'forbidden' });
    await db.update(schema.spaceMemberGrants).set({ role: 'editor' }).where(eq(schema.spaceMemberGrants.userId, editor.userId));
    expect(proposed(await replace(bot, 'docs/a.mdx', 3))).toBe(false);

    await revokeDirectWrite(editor, entryId);
    expect(proposed(await replace(bot, 'docs/a.mdx', 4))).toBe(true);

    const other = await proposeKey();
    await allow(other, editor, { folder: 'docs' });
    await revokeKey(editor, other.keyId);
    // A principal resolved before the revoke no longer writes directly.
    expect(proposed(await replace(other, 'docs/a.mdx', 4))).toBe(true);
    expect(await version('docs/a.mdx')).toBe(4);
  });

  it('clears the allowlist when the key moves to another owner', async () => {
    const bot = await proposeKey();
    await allow(bot, editor, { folder: 'docs' });
    expect((await listKeys(editor)).find((key) => key.id === bot.keyId)?.directWrites).toBe(1);
    await transferKey(admin, bot.keyId, colleague.userId);
    const [row] = await db.select().from(schema.directWriteAllowlist).where(eq(schema.directWriteAllowlist.credentialId, bot.keyId));
    expect(row.status).toBe('revoked');
    expect((await listDirectWrites(editor)).entries).toHaveLength(0);
    expect((await listDirectWrites(colleague)).entries).toHaveLength(0);
  });
});

describe('asking again', () => {
  it('returns the open entry, blocks a rejected target for a day, and allows a new request after expiry or removal', async () => {
    const bot = await proposeKey();
    const first = (await requestDirectWrite(bot, { space: 'main', folder: 'docs', reason: 'x' })) as DirectWriteRequestResult;
    const again = (await requestDirectWrite(bot, { space: 'main', folder: 'docs/', reason: 'y' })) as DirectWriteRequestResult;
    expect(again.id).toBe(first.id);
    expect(again.status).toBe('pending');

    await approveDirectWrite(editor, first.id);
    const approved = (await requestDirectWrite(bot, { space: 'main', folder: 'docs', reason: 'z' })) as DirectWriteRequestResult;
    expect(approved).toMatchObject({ id: first.id, status: 'approved' });

    await revokeDirectWrite(editor, first.id);
    const afterRemoval = (await requestDirectWrite(bot, { space: 'main', folder: 'docs', reason: 'again' })) as DirectWriteRequestResult;
    expect(afterRemoval.id).not.toBe(first.id);

    await rejectDirectWrite(editor, afterRemoval.id);
    await expect(requestDirectWrite(bot, { space: 'main', folder: 'docs', reason: 'please' })).rejects.toMatchObject({ code: 'forbidden' });
    await db
      .update(schema.directWriteAllowlist)
      .set({ decidedAt: new Date(Date.now() - 25 * 3_600_000) })
      .where(eq(schema.directWriteAllowlist.id, afterRemoval.id));
    const afterCooldown = (await requestDirectWrite(bot, { space: 'main', folder: 'docs', reason: 'later' })) as DirectWriteRequestResult;
    expect(afterCooldown.status).toBe('pending');

    await approveDirectWrite(editor, afterCooldown.id, 1);
    await db
      .update(schema.directWriteAllowlist)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.directWriteAllowlist.id, afterCooldown.id));
    const afterExpiry = (await requestDirectWrite(bot, { space: 'main', folder: 'docs', reason: 'renew' })) as DirectWriteRequestResult;
    expect(afterExpiry.id).not.toBe(afterCooldown.id);
  });

  it('caps open requests, lets them lapse after a day, and notifies the owner', async () => {
    const bot = await proposeKey();
    const ids: string[] = [];
    for (let index = 0; index < MAX_PENDING_DIRECT_WRITE_REQUESTS; index += 1) {
      ids.push(((await requestDirectWrite(bot, { space: 'main', folder: `f${index}`, reason: `<b>${index}</b>` })) as DirectWriteRequestResult).id);
    }
    await expect(requestDirectWrite(bot, { space: 'main', folder: 'f9', reason: 'x' })).rejects.toMatchObject({ code: 'bad_request' });
    const inbox = await listInbox(editor);
    const notices = inbox.items.filter((item) => item.type === 'direct_write_request');
    expect(notices).toHaveLength(MAX_PENDING_DIRECT_WRITE_REQUESTS);
    expect(notices[0].url).toMatch(/^\/keys\?directWrite=dw_/);
    expect((await listInbox(colleague)).items.filter((item) => item.type === 'direct_write_request')).toHaveLength(0);
    expect((await listDirectWrites(editor)).entries.find((entry) => entry.id === ids[0])?.reason).toBe('<b>0</b>');

    await db
      .update(schema.directWriteAllowlist)
      .set({ createdAt: new Date(Date.now() - 25 * 3_600_000) })
      .where(eq(schema.directWriteAllowlist.id, ids[0]));
    await expect(approveDirectWrite(editor, ids[0])).rejects.toMatchObject({ code: 'bad_request' });
    expect((await requestDirectWrite(bot, { space: 'main', folder: 'f9', reason: 'x' }) as DirectWriteRequestResult).status).toBe('pending');
    expect((await listInbox(editor)).items.filter((item) => item.type === 'direct_write_request')).toHaveLength(MAX_PENDING_DIRECT_WRITE_REQUESTS);
  });
});

describe('app authorizations', () => {
  async function authorize(requestedWriteMode: 'direct' | 'propose') {
    const client = await registerOAuthClient({ name: 'Agent', redirectUris: ['http://127.0.0.1:43999/callback'] });
    const verifier = 'verifier-' + 'c'.repeat(50);
    const code = await createAuthorizationCode({
      clientId: client.clientId,
      user: editor,
      redirectUri: client.redirectUris[0],
      codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
      scopes: ['read', 'write', 'offline_access'],
      writeMode: requestedWriteMode,
      choice: { spaceIds: [DEFAULT_SPACE_ID], scopes: ['read', 'write'], writeMode: 'propose' },
    });
    const tokens = await redeemAuthorizationCode({ code, clientId: client.clientId, redirectUri: client.redirectUris[0], codeVerifier: verifier });
    return { client, tokens, principal: (await verifyOAuthAccessToken(tokens.access_token))! };
  }

  it('keeps the allowlist on the grant across token refresh and ends it with the grant', async () => {
    const { client, tokens, principal } = await authorize('direct');
    expect(principal.writeMode).toBe('propose');
    await allow(principal, editor, { folder: 'docs' });
    const refreshed = (await verifyOAuthAccessToken((await refreshOAuthToken({ refreshToken: tokens.refresh_token!, clientId: client.clientId })).access_token))!;
    expect(refreshed.keyId).not.toBe(principal.keyId);
    expect(proposed(await replace(refreshed, 'docs/a.mdx', 1))).toBe(false);
    expect(proposed(await replace(refreshed, 'other/c.mdx', 1))).toBe(true);
    expect(await proposalNote(refreshed)).toMatch(/request_direct_write/);

    await revokeOAuthGrant(editor, principal.grantFamilyId);
    expect(proposed(await replace(refreshed, 'docs/a.mdx', 2))).toBe(true);
  });

  it('refuses an allowlist for an app that asked for proposals only', async () => {
    const { principal } = await authorize('propose');
    await expect(requestDirectWrite(principal, { space: 'main', folder: 'docs', reason: 'x' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      addDirectWrite(editor, { credentialType: 'oauth_grant', credentialId: principal.grantFamilyId, space: 'main', folder: 'docs' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(await proposalNote(principal)).toMatch(/write_mode=propose/);
    expect((await listDirectWrites(editor)).credentials.find((item) => item.id === principal.grantFamilyId)?.allowlistable).toBe(false);
  });

  it('works for a pairing-code authorization', async () => {
    const started = await createDeviceAuthorization({ clientName: 'Remote agent', scope: 'read write', requestIp: null });
    await decideDeviceRequest(editor, normalizeUserCode(started.userCode)!, {
      approve: true,
      choice: { spaceIds: [DEFAULT_SPACE_ID], scopes: ['read', 'write'], writeMode: 'propose' },
    });
    const tokens = await redeemDeviceCode({ deviceCode: started.deviceCode, clientId: started.clientId });
    const principal = (await verifyOAuthAccessToken(tokens.access_token))!;
    expect(principal.writeMode).toBe('propose');
    expect(proposed(await replace(principal, 'docs/a.mdx', 1))).toBe(true);
    await allow(principal, editor, { path: 'docs/a.mdx' });
    expect(proposed(await replace(principal, 'docs/a.mdx', 1))).toBe(false);
    const listed = await listDirectWrites(editor);
    expect(listed.entries[0]).toMatchObject({ credential: { type: 'oauth_grant', name: 'Remote agent' }, target: { type: 'page', path: 'docs/a.mdx' } });
  });
});

describe('where the allowlist shows up', () => {
  it('appears in the page access view and the access review', async () => {
    const bot = await proposeKey();
    await allow(bot, editor, { folder: 'docs' });
    const page = await docs.readDoc(siteOwner, 'docs/a.mdx', 'main');
    const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    await updatePageAccess(db, siteOwner, space!, 'owner', { id: page.docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit', path: page.path }, {
      accessMode: 'restricted',
      grants: [{ subjectType: 'api_key', subjectId: bot.keyId, role: 'editor' }],
    });
    const effective = await describeEffectiveAccess(db, { principal: siteOwner, space: space!, memberRole: 'owner', documentId: page.docId });
    expect(effective.subjects?.find((subject) => subject.subjectId === bot.keyId)?.writeMode).toBe('allowlist');

    const review = await startAccessReview(siteOwner, 'main');
    const item = review.items.find((entry) => entry.kind === 'api_key' && entry.subjectId === bot.keyId);
    expect(item).toMatchObject({ writeMode: 'propose', directWrite: ['docs/'] });
    const again = await getAccessReview(siteOwner, 'main', review.id);
    expect(again.items.find((entry) => entry.subjectId === bot.keyId)).toMatchObject({ directWrite: ['docs/'] });
  });
});

describe.runIf(Boolean(process.env.DATABASE_URL))('removing an entry while a write waits (PostgreSQL)', () => {
  it('files the waiting write as a proposal', async () => {
    const bot = await proposeKey();
    const entryId = await allow(bot, editor, { folder: 'docs' });
    const observer = createPgPool(process.env.DATABASE_URL!, { max: 1 });
    let write!: Promise<unknown>;
    try {
      await db.transaction(async (tx) => {
        const holder = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
        const holderPid = Number((holder as unknown as { rows: Array<{ pid: number }> }).rows[0].pid);
        await docs.lockSpaceForWriteTx(tx, DEFAULT_SPACE_ID);
        write = replace(bot, 'docs/a.mdx', 1);
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const blocked = await observer.query(
            'SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))',
            [holderPid],
          );
          if (Number(blocked.rows[0].waiting) > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await tx
          .update(schema.directWriteAllowlist)
          .set({ status: 'revoked' })
          .where(and(eq(schema.directWriteAllowlist.id, entryId)));
      });
    } finally {
      await observer.end();
    }
    expect(proposed((await write) as object)).toBe(true);
    expect(await version('docs/a.mdx')).toBe(1);
  });
});
