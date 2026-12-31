import { describe, expect, it } from 'vitest';
import {
  collectPageNodes,
  findPageBreadcrumbs,
  MOVE_TO_ROOT,
  nestPageChildren,
  pageAfterDelete,
  pageLink,
  resolveMoveChoice,
  splitPageLink,
  type PageLeaf,
  type PageTreeNode,
} from '@/lib/client/page-tree';

const page = (
  id: string,
  parentId: string | null,
  name: string,
  path = `${name.toLowerCase()}.mdx`,
): PageTreeNode => ({
  type: 'page',
  id,
  parentId,
  name,
  path,
  url: `/docs/main/${path.replace(/\.mdx$/, '')}`,
});

describe('Notion-style page tree projection', () => {
  it('nests page nodes by parentId while preserving legacy folders', () => {
    const tree: PageTreeNode[] = [
      { type: 'folder', name: 'guide', children: [page('child', 'root', 'Child', 'guide/child.mdx')] },
      page('root', null, 'Root', 'root.mdx'),
    ];

    const nested = nestPageChildren(tree);
    expect(nested).toHaveLength(1);
    expect(nested[0]).toMatchObject({ type: 'page', id: 'root', name: 'Root' });
    expect(nested[0].type === 'page' ? nested[0].children : undefined).toMatchObject([
      { type: 'page', id: 'child', name: 'Child' },
    ]);
    expect(collectPageNodes(nested).map((item) => item.id)).toEqual(['root', 'child']);
  });

  it('keeps orphaned parent references in their legacy location', () => {
    const nested = nestPageChildren([page('child', 'missing', 'Child')]);
    expect(nested).toMatchObject([{ type: 'page', id: 'child', parentId: 'missing' }]);
  });

  it('includes page nodes in breadcrumbs and edit routes', () => {
    const nested = nestPageChildren([
      page('root', null, 'Root', 'root.mdx'),
      page('child', 'root', 'Child', 'root/child.mdx'),
    ]);
    expect(findPageBreadcrumbs(nested, '/docs/main/root/child')).toEqual(['Root', 'Child']);
    expect(findPageBreadcrumbs(nested, '/edit/main/root/child')).toEqual(['Root', 'Child']);
  });
});

describe('move dialog choice', () => {
  const nested = { path: 'guides/intro.mdx', parentId: 'guides' };
  const legacyFolderPage = { path: 'guides/intro.mdx', parentId: null };

  it('does nothing until a destination is chosen', () => {
    expect(resolveMoveChoice(nested, '')).toBeNull();
    expect(resolveMoveChoice(legacyFolderPage, '')).toBeNull();
  });

  it('does nothing for the current location', () => {
    expect(resolveMoveChoice(nested, 'guides')).toBeNull();
    expect(resolveMoveChoice({ path: 'intro.mdx' }, MOVE_TO_ROOT)).toBeNull();
    expect(resolveMoveChoice({ path: 'guides/index.mdx' }, MOVE_TO_ROOT)).toBeNull();
  });

  it('moves to the root only when the root is picked', () => {
    expect(resolveMoveChoice(nested, MOVE_TO_ROOT)).toEqual({ parentId: null });
    expect(resolveMoveChoice(legacyFolderPage, MOVE_TO_ROOT)).toEqual({ parentId: null });
    expect(resolveMoveChoice(nested, 'other')).toEqual({ parentId: 'other' });
  });
});

describe('page links', () => {
  it('builds the URL shown to the user', () => {
    expect(pageLink('main', 'guides/intro.mdx')).toBe('/docs/main/guides/intro');
    expect(pageLink('main', 'guides/index.mdx', '/edit')).toBe('/edit/main/guides');
    expect(pageLink('main', 'index.mdx')).toBe('/docs/main');
  });

  it('splits off the editable last segment and fixes the home page link', () => {
    expect(splitPageLink('a/b/c.md')).toEqual({ folder: 'a/b', slug: 'c' });
    expect(splitPageLink('guides/index.mdx')).toEqual({ folder: '', slug: 'guides' });
    expect(splitPageLink('index.mdx')).toBeNull();
  });
});
describe('page to show after deleting the open page', () => {
  const home: PageTreeNode = { ...page('home', null, 'Home', 'index.mdx'), url: '/docs/main' } as PageTreeNode;
  const guides = page('guides', null, 'Guides', 'guides.mdx');
  const intro = page('intro', null, 'Intro', 'guides/intro.mdx');
  const child = page('child', 'intro', 'Child', 'elsewhere/child.mdx');
  const tree: PageTreeNode[] = [home, guides, { type: 'folder', name: 'guides', children: [intro, child] }];
  const after = (target: PageTreeNode, nodes = tree) =>
    target.type === 'page' ? pageAfterDelete(nodes, 'main', target) : '';

  it('prefers the parent page, then the directory page, then the space home', () => {
    expect(after(child)).toBe('/docs/main/guides/intro');
    expect(after(intro)).toBe('/docs/main/guides');
    expect(after(guides)).toBe('/docs/main');
  });

  it('uses a directory home page that the tree only lists as a folder', () => {
    const folder: PageTreeNode = { type: 'folder', name: 'Guides', index: guides as PageLeaf, children: [intro] };
    expect(after(intro, [home, folder])).toBe('/docs/main/guides');
  });

  it('falls back to another page, or the editor for an empty space', () => {
    expect(after(home, [home, intro])).toBe('/docs/main/guides/intro');
    expect(after(home, [home])).toBe('/edit/main');
  });
});
