import type * as PageTree from 'fumadocs-core/page-tree';
import { nestPageChildren, type PageLeaf, type PageTreeNode } from '../client/page-tree';
import { pageIconOf } from './page-icon';
import type { Loader } from './source';

type PageByUrl = ReadonlyMap<
  string,
  { id: string; parentId?: string | null; path: string; version: number; canEdit?: boolean; canManage?: boolean }
>;

/** Icons stay plain strings here: the tree is sent to the client as data, and the client renders them. */
function iconField(icon: PageTree.Node['icon']): { icon?: string } {
  const value = pageIconOf(icon);
  return value ? { icon: value } : {};
}

function serializePage(node: PageTree.Item, pageByUrl: PageByUrl): PageLeaf {
  return {
    type: 'page',
    id: pageByUrl.get(node.url)?.id,
    parentId: pageByUrl.get(node.url)?.parentId,
    canEdit: pageByUrl.get(node.url)?.canEdit,
    canManage: pageByUrl.get(node.url)?.canManage,
    name: typeof node.name === 'string' ? node.name : node.url,
    url: node.url,
    path: pageByUrl.get(node.url)?.path ?? (node.url.split('/').slice(3).join('/') || 'index.mdx'),
    version: pageByUrl.get(node.url)?.version,
    ...iconField(node.icon),
  };
}

function serializeTree(nodes: PageTree.Node[], pageByUrl: PageByUrl): PageTreeNode[] {
  const result: PageTreeNode[] = [];
  for (const node of nodes) {
    if (node.type === 'page') {
      result.push(serializePage(node, pageByUrl));
    } else if (node.type === 'folder') {
      result.push({
        type: 'folder',
        name: typeof node.name === 'string' ? node.name : '目录',
        ...(node.$ref?.folder ? { path: node.$ref.folder } : {}),
        ...iconField(node.icon),
        index: node.index && pageByUrl.has(node.index.url) ? serializePage(node.index, pageByUrl) : undefined,
        children: serializeTree(node.children, pageByUrl),
      });
    }
  }
  return result;
}

/** The sidebar tree of one space: folders from `meta.json` and pages nested under their parent page. */
export function buildNavTree(source: Loader): PageTreeNode[] {
  const pageByUrl = new Map(
    source.getPages().map((page) => [
      page.data.summary.url,
      {
        id: page.data.summary.docId,
        parentId: page.data.summary.parentId,
        path: page.data.summary.path,
        version: page.data.summary.version,
        canEdit: page.data.summary.canEdit,
        canManage: page.data.summary.canManage,
      },
    ]),
  );
  return nestPageChildren(serializeTree(source.getPageTree().children, pageByUrl));
}
