import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createUserPrincipal } from '@/lib/auth/types';
import { collectPageNodes, indexTree, planTreeDrop, treeRowKey, type PageTreeNode } from '@/lib/client/page-tree';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { buildNavTree } from '@/lib/docs/nav-tree';
import { buildSource, createLlms } from '@/lib/docs/source';
import * as docs from '@/lib/docs/service';

const owner = createUserPrincipal({
  id: 'order-owner',
  email: 'order-owner@example.com',
  name: 'Order owner',
  role: 'owner',
});

let db: AppDb;

async function page(path: string, parentId?: string) {
  const title = path.replace(/\.mdx$/, '');
  return docs.createDoc(owner, {
    space: 'main',
    path,
    title,
    content: `---\ntitle: ${title}\n---\n\nBody of ${title}.\n`,
    ...(parentId ? { parentId } : {}),
  });
}

async function setFolderPages(folder: string, pages: string[]) {
  await db
    .insert(schema.folderMeta)
    .values({ spaceId: DEFAULT_SPACE_ID, folder, meta: { pages }, version: 1, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [schema.folderMeta.spaceId, schema.folderMeta.folder],
      set: { meta: { pages }, version: 2 },
    });
}

const OWN_PAGES = new Set(['index.mdx', 'a.mdx', 'm.mdx', 'z.mdx', 'm/child.mdx']);

/** Paths of the rows the fixture made, in sidebar order. The starter docs of a new space are left out. */
const names = (nodes: PageTreeNode[]) =>
  nodes.flatMap((node) => (node.type === 'page' && OWN_PAGES.has(node.path) ? [node.path] : []));

const anchorId = (node: PageTreeNode) => (node.type === 'page' ? node.id : node.index?.id);

async function navTree() {
  return buildNavTree(await buildSource(owner, 'main'));
}

/** Page links in the order `/llms.txt` lists them. */
async function llmsOrder() {
  const source = await buildSource(owner, 'main');
  const text = await (await createLlms(() => Promise.resolve(source)).serve('/llms.txt'))!.text();
  return [...text.matchAll(/\((\/docs\/main[^)]*)\.md\)/g)].map((match) => match[1]);
}

async function fixture() {
  if (!(await db.select().from(schema.documents)).some((row) => row.path === 'index.mdx')) await page('index.mdx');
  const a = await page('a.mdx');
  const m = await page('m.mdx');
  await page('m/child.mdx', m.docId);
  const z = await page('z.mdx');
  return { a, m, z };
}

const childrenOf = (tree: PageTreeNode[], path: string) =>
  names(tree.find((node) => node.type === 'page' && node.path === path)?.children ?? []);

describe('sidebar order of pages with subpages', () => {
  beforeEach(async () => {
    db = await resetDbForTests({ dataDir: 'memory://' });
    await db.insert(schema.user).values({
      id: owner.userId,
      name: owner.name,
      email: owner.email,
      emailVerified: true,
      role: owner.role,
    });
    await db.insert(schema.spaceMembers).values({ spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' });
  });

  afterAll(async () => {
    await closeDb();
  });

  it('keeps the default order without a saved order', async () => {
    await fixture();
    const tree = await navTree();
    expect(names(tree)).toEqual(['index.mdx', 'a.mdx', 'm.mdx', 'z.mdx']);
    expect(childrenOf(tree, 'm.mdx')).toEqual(['m/child.mdx']);
    expect(await llmsOrder()).toEqual(collectPageNodes(tree).map((node) => node.url));

    await setFolderPages('', ['...', 'm']);
    expect(names(await navTree())).toEqual(['index.mdx', 'a.mdx', 'z.mdx', 'm.mdx']);
    await setFolderPages('', ['z', 'm']);
    expect(names(await navTree())).toEqual(['index.mdx', 'z.mdx', 'm.mdx']);
    expect(childrenOf(await navTree(), 'm.mdx')).toEqual(['m/child.mdx']);
  });

  it('shows a page with subpages where the saved order lists it', async () => {
    await fixture();
    await setFolderPages('', ['m', 'z', 'a', '...']);
    const tree = await navTree();
    expect(names(tree)).toEqual(['index.mdx', 'm.mdx', 'z.mdx', 'a.mdx']);
    expect(tree[0]).toMatchObject({ path: 'index.mdx' });
    expect(childrenOf(tree, 'm.mdx')).toEqual(['m/child.mdx']);
    expect(await llmsOrder()).toEqual(collectPageNodes(tree).map((node) => node.url));
  });

  it('keeps pages with subpages in place on the first drag inside a page', async () => {
    const parent = await page('p.mdx');
    const a = await page('p/a.mdx', parent.docId);
    const m = await page('p/m.mdx', parent.docId);
    await page('p/m/child.mdx', m.docId);
    const z = await page('p/z.mdx', parent.docId);
    await docs.moveDoc(owner, { space: 'main', from: a.path, to: a.path, afterId: z.docId });
    const tree = await navTree();
    const children = tree.find((node) => node.type === 'page' && node.path === 'p.mdx')?.children ?? [];
    const paths = (nodes: PageTreeNode[] = []) => nodes.map((node) => node.path);
    expect(paths(children)).toEqual(['p/m.mdx', 'p/z.mdx', 'p/a.mdx']);
    expect(paths((children[0] as { children?: PageTreeNode[] }).children)).toEqual(['p/m/child.mdx']);
  });

  it('keeps pages with subpages and the home page in place on the first drag', async () => {
    const { a, z } = await fixture();
    await docs.moveDoc(owner, { space: 'main', from: a.path, to: a.path, afterId: z.docId });
    const tree = await navTree();
    expect(names(tree)).toEqual(['index.mdx', 'm.mdx', 'z.mdx', 'a.mdx']);
    expect(tree[0]).toMatchObject({ path: 'index.mdx' });
    expect(childrenOf(tree, 'm.mdx')).toEqual(['m/child.mdx']);
    expect(await llmsOrder()).toEqual(collectPageNodes(tree).map((node) => node.url));
  });

  it('places a page dropped next to the home page right after it', async () => {
    const { z } = await fixture();
    const tree = await navTree();
    const index = indexTree(tree);
    const homeKey = treeRowKey(tree[0]!);
    expect(tree[0]).toMatchObject({ path: 'index.mdx' });
    expect(planTreeDrop(index, z.docId, homeKey, 'reorder-before')).toBeNull();
    const plan = planTreeDrop(index, z.docId, homeKey, 'reorder-after');
    const firstAnchor = tree.slice(1).map(anchorId).find(Boolean);
    expect(plan).toEqual({ type: 'reorder', beforeId: firstAnchor });
    await docs.moveDoc(owner, { space: 'main', from: z.path, to: z.path, beforeId: (plan as { beforeId: string }).beforeId });
    const after = await navTree();
    expect(after[0]).toMatchObject({ path: 'index.mdx' });
    expect(after.map(anchorId).indexOf(z.docId)).toBe(after.map(anchorId).indexOf(firstAnchor) - 1);
    expect(names(after)).toEqual(['index.mdx', 'z.mdx', 'a.mdx', 'm.mdx']);
  });
});
