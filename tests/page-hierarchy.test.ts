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
});
