import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ANONYMOUS_PRINCIPAL, createApiKeyPrincipal, createUserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import * as docs from '@/lib/docs/service';
import { getTrashItem, listTrash, purgeTrashItem, restoreTrashItem } from '@/lib/docs/trash';
import { createSpace } from '@/lib/spaces/service';

const user = (id: string, role: 'owner' | 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });
const owner = user('trash-owner', 'owner');
const editor = user('trash-editor', 'member');
const viewer = user('trash-viewer', 'member');

const key = (id: string, scopes: Array<'read' | 'write' | 'delete' | 'admin'>, options: { writeMode?: 'direct' | 'propose'; pathPrefixes?: string[] } = {}) =>
  createApiKeyPrincipal({
    keyId: id,
    keyName: id,
    userId: owner.userId,
    userRole: 'owner',
    scopes,
    pathPrefixes: options.pathPrefixes ?? [''],
    spaceIds: [DEFAULT_SPACE_ID],
    writeMode: options.writeMode ?? 'direct',
  });

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
let db: AppDb;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

beforeEach(async () => {
  db = await resetDbForTests({ dataDir: 'memory://' });
  for (const item of [owner, editor, viewer]) {
    await db
      .insert(schema.user)
      .values({ id: item.userId, name: item.name, email: item.email, emailVerified: true, role: item.role });
  }
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
  ]);
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

const create = (path: string, parentId?: string, space = 'main') =>
  docs.createDoc(owner, {
    space,
    path,
    title: path,
    content: `## ${path}\n\nbody of ${path}\n`,
    ...(parentId ? { parentId } : {}),
  });

const remove = (principal: typeof owner, page: { path: string; version: number }, space = 'main') =>
  docs.deleteDoc(principal, { space, path: page.path, expectedVersion: page.version });

describe('space recycle bin', () => {
  it('lists who deleted a page, when, and where it comes back', async () => {
    const parent = await create('guides.mdx');
    const child = await create('guides/setup.mdx', parent.docId);
    await remove(editor, child);

    const listing = await listTrash(editor, 'main');
    expect(listing.canPurge).toBe(false);
    expect(listing.items).toHaveLength(1);
    expect(listing.items[0]).toMatchObject({
      docId: child.docId,
      path: 'guides/setup.mdx',
      status: 'restorable',
      deletedBy: { type: 'user', id: editor.userId, name: editor.name },
      parent: { docId: parent.docId, path: 'guides.mdx', deleted: false },
    });
    expect((await listTrash(owner, 'main')).canPurge).toBe(true);

    const preview = await getTrashItem(editor, 'main', child.docId);
    expect(preview.content).toContain('body of guides/setup.mdx');

    const restored = await restoreTrashItem(editor, 'main', child.docId);
    expect(restored.path).toBe('guides/setup.mdx');
    expect((await docs.readDoc(editor, 'guides/setup.mdx', 'main')).content).toContain('body of guides/setup.mdx');
    expect((await listTrash(editor, 'main')).items).toEqual([]);
  });

  it('explains a taken path and a deleted parent instead of failing at restore', async () => {
    const parent = await create('team.mdx');
    const child = await create('team/notes.mdx', parent.docId);
    await remove(owner, child);
    const parentDeleted = await remove(owner, parent);

    const items = (await listTrash(owner, 'main')).items;
    expect(items.find((item) => item.docId === child.docId)).toMatchObject({
      status: 'parent_deleted',
      parent: { docId: parent.docId, deleted: true },
    });
    await expect(restoreTrashItem(owner, 'main', child.docId)).rejects.toMatchObject({
      code: 'bad_request',
      details: { reason: 'parent_deleted', parentId: parent.docId },
    });

    const squatter = await create('team.mdx');
    expect((await listTrash(owner, 'main')).items.find((item) => item.docId === parent.docId)?.status).toBe('path_taken');
    await expect(restoreTrashItem(owner, 'main', parent.docId)).rejects.toMatchObject({
      code: 'already_exists',
      details: { reason: 'path_taken' },
    });

    await remove(owner, squatter);
    const trash = (await listTrash(owner, 'main')).items;
    expect(trash.find((item) => item.docId === squatter.docId)?.status).toBe('restorable');
    expect(trash.find((item) => item.docId === parent.docId)?.status).toBe('superseded');
    await expect(restoreTrashItem(owner, 'main', parent.docId)).rejects.toMatchObject({
      details: { reason: 'superseded' },
    });
    expect(parentDeleted.version).toBeGreaterThan(parent.version);
  });

  it('keeps unreadable pages, other spaces and missing permissions out', async () => {
    const open = await create('open.mdx');
    const secret = await create('secret.mdx');
    const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, secret.docId));
    await updatePageAccess(db, owner, { id: DEFAULT_SPACE_ID, visibility: 'public', allowMcpWrite: true }, 'owner', row, {
      accessMode: 'restricted',
      grants: [],
    });
    await remove(owner, open);
    await remove(owner, (await docs.readDoc(owner, 'secret.mdx', 'main')));

    expect((await listTrash(owner, 'main')).items.map((item) => item.docId).sort()).toEqual([open.docId, secret.docId].sort());
    expect((await listTrash(editor, 'main')).items.map((item) => item.docId)).toEqual([open.docId]);
    await expect(getTrashItem(editor, 'main', secret.docId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(restoreTrashItem(editor, 'main', secret.docId)).rejects.toMatchObject({ code: 'not_found' });

    await expect(listTrash(viewer, 'main')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(getTrashItem(viewer, 'main', open.docId)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(listTrash(ANONYMOUS_PRINCIPAL, 'main')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(listTrash(key('trash-propose', ['read', 'write', 'delete', 'admin'], { writeMode: 'propose' }), 'main')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(listTrash(key('trash-delete-only', ['read', 'write', 'delete']), 'main')).rejects.toMatchObject({ code: 'forbidden' });

    const adminKey = key('trash-admin', ['read', 'write', 'delete', 'admin']);
    expect((await listTrash(adminKey, 'main')).items.map((item) => item.docId)).toEqual([open.docId]);
    expect((await listTrash(adminKey, 'main')).canPurge).toBe(false);
    const narrowKey = key('trash-narrow', ['read', 'write', 'delete', 'admin'], { pathPrefixes: ['other'] });
    expect((await listTrash(narrowKey, 'main')).items).toEqual([]);

    await createSpace(owner, { slug: 'team', name: 'Team', visibility: 'private' });
    const teamPage = await create('plan.mdx', undefined, 'team');
    await remove(owner, teamPage, 'team');
    expect((await listTrash(owner, 'main')).items.map((item) => item.docId)).not.toContain(teamPage.docId);
    await expect(getTrashItem(owner, 'main', teamPage.docId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(purgeTrashItem(owner, 'main', teamPage.docId, teamPage.path)).rejects.toMatchObject({ code: 'not_found' });
    await expect(listTrash(editor, 'team')).rejects.toMatchObject({ code: 'not_found' });
    await expect(getTrashItem(editor, 'team', teamPage.docId)).rejects.toMatchObject({ code: 'not_found' });
    expect((await listTrash(owner, 'team')).items.map((item) => item.docId)).toEqual([teamPage.docId]);
  });

  it('purges only for space managers, after the path is repeated', async () => {
    const parent = await create('old.mdx');
    const child = await create('old/page.mdx', parent.docId);
    await remove(owner, child);
    await remove(owner, parent);

    await expect(purgeTrashItem(editor, 'main', parent.docId, parent.path)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(purgeTrashItem(key('trash-purge-key', ['read', 'write', 'delete', 'admin']), 'main', parent.docId, parent.path)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(purgeTrashItem(owner, 'main', parent.docId, undefined)).rejects.toMatchObject({ code: 'confirmation_required' });
    await expect(purgeTrashItem(owner, 'main', parent.docId, 'other.mdx')).rejects.toMatchObject({ code: 'confirmation_required' });
    await expect(purgeTrashItem(owner, 'main', parent.docId, parent.path)).rejects.toMatchObject({ code: 'has_children' });

    await expect(purgeTrashItem(owner, 'main', child.docId, child.path)).resolves.toMatchObject({ purged: true });
    await expect(purgeTrashItem(owner, 'main', parent.docId, parent.path)).resolves.toMatchObject({ purged: true });
    expect(await db.select().from(schema.documents).where(eq(schema.documents.id, parent.docId))).toEqual([]);
    expect(await db.select().from(schema.revisions).where(eq(schema.revisions.documentId, parent.docId))).toEqual([]);
    const audit = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.eventType, 'page.purged'), eq(schema.auditEvents.targetId, parent.docId)));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: owner.userId, spaceId: DEFAULT_SPACE_ID });
    expect((await listTrash(owner, 'main')).items).toEqual([]);
  });

  it('does not purge a restricted parent whose child would lose the restriction', async () => {
    const parent = await create('private.mdx');
    const child = await create('private/notes.mdx', parent.docId);
    const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, parent.docId));
    await updatePageAccess(db, owner, { id: DEFAULT_SPACE_ID, visibility: 'public', allowMcpWrite: true }, 'owner', row, {
      accessMode: 'restricted',
      grants: [],
    });
    await remove(owner, child);
    await remove(owner, await docs.readDoc(owner, 'private.mdx', 'main'));

    expect((await listTrash(editor, 'main')).items).toEqual([]);
    await expect(purgeTrashItem(owner, 'main', parent.docId, parent.path)).rejects.toMatchObject({ code: 'has_children' });
    expect((await listTrash(editor, 'main')).items).toEqual([]);
  });
});
