import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  consumeAssetUploadToken,
  deleteAsset,
  getAssetContent,
  issueAssetUploadToken,
  listAssets,
  listDeletedAssets,
  restoreAsset,
  uploadAsset,
} from '@/lib/assets/service';
import { setAssetStorageDriverForTests, type AssetStorageDriver } from '@/lib/assets/storage';
import { issueKey, verifyToken } from '@/lib/auth/keys';
import { ANONYMOUS_PRINCIPAL, createUserPrincipal, type ApiKeyPrincipal, type Principal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import * as docs from '@/lib/docs/service';
import { clearSearchCacheForTests } from '@/lib/docs/source';
import { purgeTrashItem, restoreTrashItem } from '@/lib/docs/trash';
import { approveProposal } from '@/lib/proposals/service';
import { createSpace, deleteSpace } from '@/lib/spaces/service';

const PNG_HEADER = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
];
const png = () => Uint8Array.from(PNG_HEADER);

const owner = createUserPrincipal({ id: 'u_pp_owner', email: 'pp-owner@example.com', name: 'Owner', role: 'owner' });
const admin = createUserPrincipal({ id: 'u_pp_admin', email: 'pp-admin@example.com', name: 'Admin', role: 'member' });
const editor = createUserPrincipal({ id: 'u_pp_editor', email: 'pp-editor@example.com', name: 'Editor', role: 'member' });
const viewer = createUserPrincipal({ id: 'u_pp_viewer', email: 'pp-viewer@example.com', name: 'Viewer', role: 'member' });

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
    [owner, admin, editor, viewer].map((user) => ({ id: user.userId, name: user.name, email: user.email, emailVerified: true, role: user.role })),
  );
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: admin.userId, role: 'admin' },
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
  ]);
});

async function proposeKey(name: string): Promise<ApiKeyPrincipal> {
  const issued = await issueKey(owner, {
    name,
    scopes: ['read', 'write', 'delete'],
    pathPrefixes: ['*'],
    spaceIds: [DEFAULT_SPACE_ID],
    writeMode: 'propose',
  });
  return (await verifyToken(issued.token))!;
}

async function visibleTo(principal: Principal, assetId: string, space = 'main'): Promise<boolean> {
  const listed = (await listAssets(principal, space)).some((asset) => asset.id === assetId);
  const readable = await getAssetContent(principal, space, assetId).then(
    () => true,
    (error) => {
      expect(error).toMatchObject({ code: 'not_found' });
      return false;
    },
  );
  expect(listed).toBe(readable);
  return readable;
}

async function assetRow(id: string) {
  const [row] = await db.select().from(schema.assets).where(eq(schema.assets.id, id));
  return row;
}

async function restrict(page: { docId: string; path: string }, grants: Parameters<typeof updatePageAccess>[5]['grants'] = []) {
  const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
  await updatePageAccess(db, owner, space!, 'owner', {
    id: page.docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit', path: page.path,
  }, { accessMode: 'restricted', grants });
}

async function softDelete(path: string, space = 'main') {
  const page = await docs.readDoc(owner, path, space);
  await docs.deleteDoc(owner, { space, path, expectedVersion: page.version });
  return page;
}

describe('assets of a permanently deleted page', () => {
  it('keeps a restricted page\u2019s assets from people who could not read the page', async () => {
    const page = await docs.createDoc(owner, { space: 'main', path: 'private.mdx', title: 'Private', content: '## Private' });
    await restrict(page);
    const only = await uploadAsset(owner, 'main', { filename: 'only.png', bytes: png(), documentId: page.docId });
    const shared = await uploadAsset(owner, 'main', { filename: 'shared.png', bytes: png(), documentId: page.docId });
    await docs.createDoc(owner, { space: 'main', path: 'open.mdx', title: 'Open', content: `## Open\n\n${shared.markdownRef}` });
    const token = await issueAssetUploadToken(owner, 'main', { filename: 'later.png', documentId: page.docId });
    expect(await visibleTo(editor, only.asset.id)).toBe(false);

    await softDelete('private.mdx');
    expect(await visibleTo(owner, only.asset.id)).toBe(false);
    const result = await purgeTrashItem(owner, 'main', page.docId, page.path);
    expect(result).toMatchObject({ purged: true });

    const onlyRow = await assetRow(only.asset.id);
    expect(onlyRow).toMatchObject({ documentId: null, deletedByName: owner.name });
    expect(onlyRow.deletedAt).not.toBeNull();
    expect(onlyRow.pagePurgedAt).not.toBeNull();
    const sharedRow = await assetRow(shared.asset.id);
    expect(sharedRow.deletedAt).toBeNull();
    expect(sharedRow.pagePurgedAt).not.toBeNull();

    for (const principal of [editor, viewer, ANONYMOUS_PRINCIPAL]) {
      expect(await visibleTo(principal, shared.asset.id)).toBe(false);
    }
    expect(await visibleTo(owner, shared.asset.id)).toBe(true);
    expect(await visibleTo(admin, shared.asset.id)).toBe(true);
    await expect(deleteAsset(editor, 'main', shared.asset.id)).rejects.toMatchObject({ code: 'not_found' });

    expect((await listDeletedAssets(editor, 'main')).map((asset) => asset.id)).not.toContain(only.asset.id);
    await expect(restoreAsset(editor, 'main', only.asset.id)).rejects.toMatchObject({ code: 'not_found' });
    expect((await listDeletedAssets(admin, 'main')).map((asset) => asset.id)).toContain(only.asset.id);
    await restoreAsset(admin, 'main', only.asset.id);
    expect(await visibleTo(editor, only.asset.id)).toBe(false);
    expect(await visibleTo(admin, only.asset.id)).toBe(true);
    await expect(deleteAsset(admin, 'main', shared.asset.id)).resolves.toMatchObject({ deleted: true });

    await expect(consumeAssetUploadToken(token.uploadToken, png())).rejects.toBeTruthy();
    expect(await assetRow(token.assetId)).toBeUndefined();

    const [audit] = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.eventType, 'page.purged'), eq(schema.auditEvents.targetId, page.docId)));
    expect(audit?.metadata).toMatchObject({ assetsTrashed: 1, assetsKept: 1 });
  });

  it('counts references from deleted pages and pending proposals as uses', async () => {
    const bot = await proposeKey('Purge Bot');
    const page = await docs.createDoc(owner, { space: 'main', path: 'gone.mdx', title: 'Gone', content: '## Gone' });
    const byDeleted = await uploadAsset(owner, 'main', { filename: 'deleted.png', bytes: png(), documentId: page.docId });
    const byProposal = await uploadAsset(owner, 'main', { filename: 'proposal.png', bytes: png(), documentId: page.docId });
    await docs.createDoc(owner, { space: 'main', path: 'old.mdx', title: 'Old', content: `## Old\n\n${byDeleted.markdownRef}` });
    await softDelete('old.mdx');
    const other = await docs.createDoc(owner, { space: 'main', path: 'other.mdx', title: 'Other', content: '## Other\n\nText.' });
    await docs.patchSection(bot, {
      space: 'main',
      path: other.path,
      heading: 'Other',
      content: `Text with ${byProposal.markdownRef}`,
      expectedVersion: other.version,
    });

    await softDelete('gone.mdx');
    await purgeTrashItem(owner, 'main', page.docId, page.path);
    for (const id of [byDeleted.asset.id, byProposal.asset.id]) {
      const row = await assetRow(id);
      expect(row.deletedAt).toBeNull();
      expect(row.pagePurgedAt).not.toBeNull();
      expect(await visibleTo(editor, id)).toBe(false);
    }
  });

  it('lets managers remove the assets of a page in the recycle bin and restores the page unchanged', async () => {
    const page = await docs.createDoc(owner, { space: 'main', path: 'bin.mdx', title: 'Bin', content: '## Bin' });
    const first = await uploadAsset(owner, 'main', { filename: 'first.png', bytes: png(), documentId: page.docId });
    const second = await uploadAsset(owner, 'main', { filename: 'second.png', bytes: png(), documentId: page.docId });
    await softDelete('bin.mdx');

    expect(await visibleTo(owner, first.asset.id)).toBe(false);
    await expect(deleteAsset(viewer, 'main', first.asset.id)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(deleteAsset(owner, 'main', first.asset.id)).resolves.toMatchObject({ deleted: true });
    expect((await listDeletedAssets(owner, 'main')).map((asset) => asset.id)).toContain(first.asset.id);

    await restoreTrashItem(owner, 'main', page.docId);
    expect(await visibleTo(viewer, second.asset.id)).toBe(true);
    expect(await visibleTo(viewer, first.asset.id)).toBe(false);
    expect((await assetRow(second.asset.id)).pagePurgedAt).toBeNull();
  });

  it('hides unreviewed images only the page\u2019s proposals used and keeps the rest with their other proposal', async () => {
    const bot = await proposeKey('Review Bot');
    const page = await docs.createDoc(owner, { space: 'main', path: 'secret.mdx', title: 'Secret', content: '## One\n\nFirst.' });
    await restrict(page, [{ subjectType: bot.pagePermissionSubject.type, subjectId: bot.pagePermissionSubject.id, role: 'editor' }]);
    const other = await docs.createDoc(owner, { space: 'main', path: 'public.mdx', title: 'Public', content: '## One\n\nFirst.' });
    const only = await uploadAsset(bot, 'main', { filename: 'only.png', bytes: png() });
    const shared = await uploadAsset(bot, 'main', { filename: 'shared.png', bytes: png() });
    const onPage = (await docs.patchSection(bot, {
      space: 'main',
      path: page.path,
      heading: 'One',
      content: `First with ${only.markdownRef} and ${shared.markdownRef}`,
      expectedVersion: page.version,
    })) as { proposalId: string };
    const onOther = (await docs.patchSection(bot, {
      space: 'main',
      path: other.path,
      heading: 'One',
      content: `First with ${shared.markdownRef}`,
      expectedVersion: other.version,
    })) as { proposalId: string };
    expect(await visibleTo(editor, only.asset.id)).toBe(false);

    await softDelete('secret.mdx');
    await purgeTrashItem(owner, 'main', page.docId, page.path);

    const onlyRow = await assetRow(only.asset.id);
    expect(onlyRow.deletedAt).not.toBeNull();
    expect(onlyRow.pagePurgedAt).not.toBeNull();
    expect(await visibleTo(editor, only.asset.id)).toBe(false);
    expect((await listDeletedAssets(editor, 'main')).map((asset) => asset.id)).not.toContain(only.asset.id);
    expect(await db.select().from(schema.proposalAssets).where(eq(schema.proposalAssets.proposalId, onPage.proposalId))).toEqual([]);

    expect((await assetRow(shared.asset.id)).pagePurgedAt).toBeNull();
    expect(await visibleTo(editor, shared.asset.id)).toBe(true);
    expect((await approveProposal(owner, onPage.proposalId)).conflict).toBe(true);
    expect((await approveProposal(owner, onOther.proposalId)).conflict).toBe(false);
    expect(await visibleTo(viewer, shared.asset.id)).toBe(true);
  });

  it('clears the hold when a pending proposal for another page is approved', async () => {
    const bot = await proposeKey('Hold Bot');
    const page = await docs.createDoc(owner, { space: 'main', path: 'draft.mdx', title: 'Draft', content: '## One\n\nFirst.' });
    const other = await docs.createDoc(owner, { space: 'main', path: 'final.mdx', title: 'Final', content: '## One\n\nFirst.' });
    const image = await uploadAsset(bot, 'main', { filename: 'image.png', bytes: png(), documentId: page.docId });
    const proposal = (await docs.patchSection(bot, {
      space: 'main',
      path: other.path,
      heading: 'One',
      content: `First with ${image.markdownRef}`,
      expectedVersion: other.version,
    })) as { proposalId: string };

    await softDelete('draft.mdx');
    await purgeTrashItem(owner, 'main', page.docId, page.path);
    expect((await assetRow(image.asset.id)).pagePurgedAt).not.toBeNull();
    expect(await visibleTo(editor, image.asset.id)).toBe(false);

    expect((await approveProposal(owner, proposal.proposalId)).conflict).toBe(false);
    expect(await assetRow(image.asset.id)).toMatchObject({ pendingOwner: null, documentId: other.docId, pagePurgedAt: null });
    expect(await visibleTo(viewer, image.asset.id)).toBe(true);
  });

  it('still deletes a whole space after one of its pages was purged', async () => {
    await createSpace(owner, { slug: 'team', name: 'Team', visibility: 'private' });
    const page = await docs.createDoc(owner, { space: 'team', path: 'plan.mdx', title: 'Plan', content: '## Plan' });
    const kept = await uploadAsset(owner, 'team', { filename: 'kept.png', bytes: png(), documentId: page.docId });
    await docs.createDoc(owner, { space: 'team', path: 'notes.mdx', title: 'Notes', content: kept.markdownRef });
    await softDelete('plan.mdx', 'team');
    await purgeTrashItem(owner, 'team', page.docId, page.path);
    expect((await assetRow(kept.asset.id)).pagePurgedAt).not.toBeNull();

    await expect(deleteSpace(owner, 'team')).resolves.toMatchObject({ deleted: true });
    expect(await assetRow(kept.asset.id)).toBeUndefined();
  });
});
