import { describe, expect, it } from 'vitest';
import {
  collectPageNodes,
  findPageBreadcrumbs,
  nestPageChildren,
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
