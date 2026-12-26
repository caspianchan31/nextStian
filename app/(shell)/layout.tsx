import type { ReactNode } from 'react';
import type * as PageTree from 'fumadocs-core/page-tree';
import { AppShell, type NavNode } from '@/components/app-shell';
import { resolvePrincipal } from '@/lib/auth/principal';
import { contentSignature } from '@/lib/docs/signature';
import { getSource } from '@/lib/docs/source';
import { DocsError } from '@/lib/errors';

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
  const principal = await resolvePrincipal();
  let tree: NavNode[] = [];
  let signature = '';

  try {
    const source = await getSource(principal);
    tree = serializeTree(source.getPageTree().children);
    signature = contentSignature(source.getPages().map((page) => page.data.summary));
  } catch (error) {
    if (!(error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden'))) {
      throw error;
    }
  }

  const initialUser =
    principal.kind === 'user'
      ? {
          id: principal.userId,
          email: principal.email,
          name: principal.name,
          role: principal.role,
        }
      : null;

  return (
    <AppShell tree={tree} rendered={signature} initialUser={initialUser}>
      {children}
    </AppShell>
  );
}
