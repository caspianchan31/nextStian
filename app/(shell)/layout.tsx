import type { ReactNode } from 'react';
import type * as PageTree from 'fumadocs-core/page-tree';
import { AppShell, type NavNode } from '@/components/app-shell';
import { contentSignature } from '@/lib/docs/signature';
import { getSource } from '@/lib/docs/source';

function serializeTree(nodes: PageTree.Node[]): NavNode[] {
  const result: NavNode[] = [];
  for (const node of nodes) {
    if (node.type === 'page') {
      result.push({
        type: 'page',
        name: typeof node.name === 'string' ? node.name : node.url,
        url: node.url,
      });
    } else if (node.type === 'folder') {
      result.push({
        type: 'folder',
        name: typeof node.name === 'string' ? node.name : '目录',
        indexUrl: node.index?.url,
        children: serializeTree(node.children),
      });
    }
  }
  return result;
}

export default async function Layout({ children }: { children: ReactNode }) {
  const source = await getSource();
  const tree = serializeTree(source.getPageTree().children);
  const signature = contentSignature(source.getPages().map((page) => page.data.summary));

  return (
    <AppShell tree={tree} rendered={signature}>
      {children}
    </AppShell>
  );
}
