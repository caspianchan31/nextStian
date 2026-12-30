import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  closeDb,
  ensureDbReady,
  resetDbForTests,
  schema,
} from '@/lib/db';
import { createUserPrincipal } from '@/lib/auth/types';
import {
  createDoc,
  getPageBreadcrumbs,
  listPageChildren,
  moveDoc,
} from '@/lib/docs/service';

const owner = createUserPrincipal({
  id: 'hierarchy-owner',
  email: 'hierarchy-owner@example.com',
  name: 'Hierarchy Owner',
  role: 'owner',
});

describe('page hierarchy contract', () => {
  beforeEach(async () => {
    await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
  });

  afterAll(async () => {
    await closeDb();
  });

  it('creates a child page with a stable parent ID and returns breadcrumbs', async () => {
    const parent = await createDoc(owner, {
      space: 'main',
      path: 'hierarchy-parent.mdx',
      title: 'Parent page',
      content: 'Parent body',
    });
    const child = await createDoc(owner, {
      space: 'main',
      path: 'hierarchy-child.mdx',
      title: 'Child page',
      content: 'Child body',
      parentId: parent.docId,
    });

    const db = await ensureDbReady();
    const [row] = await db
      .select({ parentId: schema.documents.parentId })
      .from(schema.documents)
      .where(eq(schema.documents.id, child.docId));
    expect(row?.parentId).toBe(parent.docId);

    const children = await listPageChildren(owner, parent.docId, 'main');
    expect(children.map((item) => item.id)).toEqual([child.docId]);

    const breadcrumbs = await getPageBreadcrumbs(owner, child.docId, 'main');
    expect(breadcrumbs.map((item) => item.id)).toEqual([parent.docId, child.docId]);
  });

  it('rejects a missing parent page without creating an orphan relation', async () => {
    await expect(
      createDoc(owner, {
        space: 'main',
        path: 'hierarchy-orphan.mdx',
        title: 'Orphan page',
        content: 'Orphan body',
        parentId: 'missing-parent',
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('returns a uniform not-found error for missing breadcrumb pages', async () => {
    await expect(getPageBreadcrumbs(owner, 'missing-page', 'main')).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('moves a page subtree while preserving child IDs and relative paths', async () => {
    const parent = await createDoc(owner, {
      space: 'main',
      path: 'hierarchy-move-parent.mdx',
      title: 'Movable parent',
      content: 'Parent body',
    });
    const child = await createDoc(owner, {
      space: 'main',
      path: 'hierarchy-move-parent/child.mdx',
      title: 'Movable child',
      content: 'Child body',
      parentId: parent.docId,
    });
    const db = await ensureDbReady();
    await db.insert(schema.folderMeta).values({
      spaceId: 'space_main',
      folder: 'hierarchy-move-parent',
      meta: { pages: ['child'] },
      version: 1,
      updatedAt: new Date(),
    });

    const moved = await moveDoc(owner, {
      space: 'main',
      from: 'hierarchy-move-parent.mdx',
      to: 'hierarchy-move-new.mdx',
      expectedVersion: 1,
    });
    expect(moved.docId).toBe(parent.docId);
    expect(moved.path).toBe('hierarchy-move-new.mdx');

    const rows = await db
      .select({ id: schema.documents.id, path: schema.documents.path, version: schema.documents.version })
      .from(schema.documents)
      .where(eq(schema.documents.spaceId, 'space_main'));
    expect(rows.find((row) => row.id === parent.docId)).toMatchObject({
      path: 'hierarchy-move-new.mdx',
      version: 2,
    });
    expect(rows.find((row) => row.id === child.docId)).toMatchObject({
      path: 'hierarchy-move-new/child.mdx',
      version: 2,
    });
    const [movedMeta] = await db
      .select({ folder: schema.folderMeta.folder, meta: schema.folderMeta.meta })
      .from(schema.folderMeta)
      .where(eq(schema.folderMeta.folder, 'hierarchy-move-new'));
    expect(movedMeta?.meta).toMatchObject({ pages: ['child'] });

    const breadcrumbs = await getPageBreadcrumbs(owner, child.docId, 'main');
    expect(breadcrumbs.map((item) => item.path)).toEqual([
      'hierarchy-move-new.mdx',
      'hierarchy-move-new/child.mdx',
    ]);
  });

  it('moves by stable parent ID, updates the subtree path, and rejects descendant targets', async () => {
    const source = await createDoc(owner, {
      space: 'main',
      path: 'parent-picker-source.mdx',
      title: 'Source',
      content: 'Source body',
    });
    const child = await createDoc(owner, {
      space: 'main',
      path: 'parent-picker-source/child.mdx',
      title: 'Child',
      content: 'Child body',
      parentId: source.docId,
    });
    const target = await createDoc(owner, {
      space: 'main',
      path: 'parent-picker-target.mdx',
      title: 'Target',
      content: 'Target body',
    });

    const moved = await moveDoc(owner, {
      space: 'main',
      from: source.path,
      to: 'ignored-by-parent-picker.mdx',
      parentId: target.docId,
      expectedVersion: source.version,
    });
    expect(moved.path).toBe('parent-picker-target/parent-picker-source.mdx');

    const db = await ensureDbReady();
    const rows = await db
      .select({ id: schema.documents.id, parentId: schema.documents.parentId, path: schema.documents.path })
      .from(schema.documents)
      .where(eq(schema.documents.spaceId, 'space_main'));
    expect(rows.find((row) => row.id === source.docId)).toMatchObject({
      parentId: target.docId,
      path: 'parent-picker-target/parent-picker-source.mdx',
    });
    expect(rows.find((row) => row.id === child.docId)?.path).toBe(
      'parent-picker-target/parent-picker-source/child.mdx',
    );

    await expect(
      moveDoc(owner, {
        space: 'main',
        from: 'parent-picker-target/parent-picker-source.mdx',
        to: 'ignored-by-parent-picker.mdx',
        parentId: child.docId,
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('rejects legacy path moves through an index page alias and preserves the hierarchy', async () => {
    const source = await createDoc(owner, {
      space: 'main',
      path: 'idx/index.mdx',
      title: 'Index source',
      content: 'Index body',
    });
    const child = await createDoc(owner, {
      space: 'main',
      path: 'idx/child.mdx',
      title: 'Index child',
      content: 'Child body',
      parentId: source.docId,
    });

    await expect(
      moveDoc(owner, {
        space: 'main',
        from: 'IDX/INDEX.MDX',
        to: 'idx/child/index.mdx',
      }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    const db = await ensureDbReady();
    const rows = await db
      .select({ id: schema.documents.id, parentId: schema.documents.parentId, path: schema.documents.path })
      .from(schema.documents)
      .where(eq(schema.documents.spaceId, 'space_main'));
    expect(rows.find((row) => row.id === source.docId)).toMatchObject({
      path: 'idx/index.mdx',
      parentId: null,
    });
    expect(rows.find((row) => row.id === child.docId)).toMatchObject({
      path: 'idx/child.mdx',
      parentId: source.docId,
    });
  });
});
