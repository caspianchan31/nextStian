import { describe, expect, it } from 'vitest';
import {
  findFolderNode,
  folderLink,
  indexTree,
  planRootDrop,
  planTreeDrop,
  treeRowKey,
  treeStepPlans,
  type PageLeaf,
  type PageTreeNode,
} from '@/lib/client/page-tree';

const page = (id: string, path: string, extra: Partial<PageLeaf> = {}): PageLeaf => ({
  type: 'page',
  id,
  name: id,
  path,
  url: `/docs/main/${path.replace(/(?:\/index)?\.mdx$/, '')}`,
  ...extra,
});

const a = page('a', 'a.mdx', { children: [page('a1', 'a/a1.mdx', { parentId: 'a' }), page('a2', 'a/a2.mdx', { parentId: 'a' })] });
const b = page('b', 'b.mdx');
const guides = { type: 'folder' as const, name: 'Guides', path: 'guides', index: page('g', 'guides/index.mdx'), children: [page('g1', 'guides/g1.mdx')] };
const loose = { type: 'folder' as const, name: 'Loose', path: 'loose', children: [page('l1', 'loose/l1.mdx'), page('l2', 'loose/l2.mdx')] };
const tree: PageTreeNode[] = [page('home', 'index.mdx'), a, b, guides, loose];
const index = indexTree(tree);
const key = (node: PageTreeNode) => treeRowKey(node);

describe('sidebar drop planning', () => {
  it('reorders among siblings without changing the parent', () => {
    expect(planTreeDrop(index, 'b', key(a), 'reorder-before')).toEqual({ type: 'reorder', beforeId: 'a' });
    expect(planTreeDrop(index, 'a2', key(a.children![0]), 'reorder-before')).toEqual({ type: 'reorder', beforeId: 'a1' });
  });

  it('ignores drops that leave the order as it is', () => {
    expect(planTreeDrop(index, 'a', key(b), 'reorder-before')).toBeNull();
    expect(planTreeDrop(index, 'b', key(a), 'reorder-after')).toBeNull();
  });

  it('moves under another page, after its last child, in one request', () => {
    expect(planTreeDrop(index, 'b', key(a), 'combine')).toEqual({ type: 'move', parentId: 'a', afterId: 'a2' });
    expect(planTreeDrop(index, 'b', key(guides), 'combine')).toEqual({ type: 'move', parentId: 'g', afterId: 'g1' });
    expect(planTreeDrop(index, 'a1', key(guides.children[0]), 'reorder-after')).toEqual({
      type: 'move',
      parentId: 'g',
      afterId: 'g1',
    });
  });

  it('never drops a page into itself, its subtree or its current parent', () => {
    expect(planTreeDrop(index, 'a', key(a.children![1]), 'reorder-after')).toBeNull();
    expect(planTreeDrop(index, 'a', key(a), 'combine')).toBeNull();
    expect(planTreeDrop(index, 'a1', key(a), 'combine')).toBeNull();
  });

  it('keeps the space home page in place', () => {
    expect(planTreeDrop(index, 'home', key(b), 'reorder-after')).toBeNull();
    expect(planRootDrop(index, 'home')).toBeNull();
  });

  it('places pages after the space home page by the next page', () => {
    expect(planTreeDrop(index, 'b', key(tree[0]!), 'reorder-before')).toBeNull();
    expect(planTreeDrop(index, 'b', key(tree[0]!), 'reorder-after')).toEqual({ type: 'reorder', beforeId: 'a' });
    expect(planTreeDrop(index, 'a', key(tree[0]!), 'reorder-after')).toBeNull();
    expect(planTreeDrop(index, 'a1', key(tree[0]!), 'reorder-after')).toEqual({ type: 'move', parentId: null, beforeId: 'a' });
    expect(treeStepPlans(index, 'a')).toEqual({ down: { afterId: 'b' } });
    const onlyHome = indexTree([page('home', 'index.mdx'), { ...loose, children: [page('l1', 'loose/l1.mdx')] }, a]);
    expect(planRootDrop(onlyHome, 'a1')).toEqual({ type: 'move', parentId: null, afterId: 'a' });
    expect(planTreeDrop(onlyHome, 'a', key(loose), 'reorder-before')).toBeNull();
  });

  it('only reorders inside a directory without a home page', () => {
    expect(planTreeDrop(index, 'l2', key(loose.children[0]), 'reorder-before')).toEqual({ type: 'reorder', beforeId: 'l1' });
    expect(planTreeDrop(index, 'b', key(loose.children[0]), 'reorder-before')).toBeNull();
    expect(planTreeDrop(index, 'b', key(loose), 'combine')).toBeNull();
  });

  it('places next to a directory without a home page by its neighbouring page', () => {
    expect(planTreeDrop(index, 'a', key(loose), 'reorder-before')).toEqual({ type: 'reorder', afterId: 'g' });
    expect(planTreeDrop(index, 'b', key(loose), 'reorder-after')).toBeNull();
  });

  it('respects edit and manage rights', () => {
    const locked = indexTree([page('x', 'x.mdx', { canEdit: false }), page('y', 'y.mdx'), page('z', 'z.mdx', { canManage: false })]);
    expect(planTreeDrop(locked, 'y', 'page:x', 'combine')).toBeNull();
    expect(planTreeDrop(locked, 'z', 'page:x', 'reorder-before')).toBeNull();
    expect(treeStepPlans(locked, 'z')).toEqual({});
  });

  it('moves to the end of the root from the heading', () => {
    expect(planRootDrop(index, 'a1')).toEqual({ type: 'move', parentId: null, afterId: 'g' });
    expect(planRootDrop(index, 'b')).toBeNull();
  });

  it('offers one step up and down from the menu', () => {
    expect(treeStepPlans(index, 'b')).toEqual({ up: { beforeId: 'a' }, down: { afterId: 'g' } });
    expect(treeStepPlans(index, 'a1')).toEqual({ down: { afterId: 'a2' } });
    expect(treeStepPlans(index, 'l1')).toEqual({ down: { afterId: 'l2' } });
  });
});

describe('directories without a home page', () => {
  it('open at their own link and are found by path', () => {
    expect(folderLink('main', loose)).toBe('/docs/main/loose');
    expect(folderLink('main', guides)).toBe('/docs/main/guides');
    expect(findFolderNode(tree, 'loose')).toBe(loose);
    expect(findFolderNode(tree, 'missing')).toBeNull();
  });
});
