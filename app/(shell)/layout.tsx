import type { ReactNode } from 'react';
import { unstable_rethrow } from 'next/navigation';
import { cookies } from 'next/headers';
import { asc, eq } from 'drizzle-orm';
import type * as PageTree from 'fumadocs-core/page-tree';
import { AppShell, type NavNode } from '@/components/app-shell';
import { resolvePrincipal } from '@/lib/auth/principal';
import {
  canManageSpace,
  canReadSpaceWithRole,
  effectiveSpaceRole,
  type Principal,
  type SpaceRole,
} from '@/lib/auth/types';
import type { SpaceNavItem } from '@/lib/client/spaces';
import { SKY_THEME, SKY_THEME_COOKIE } from '@/lib/client/theme';
import { DEFAULT_SPACE_SLUG, ensureDbReady, schema } from '@/lib/db';
import { contentSignature } from '@/lib/docs/signature';
import { getSource } from '@/lib/docs/source';
import { DocsError } from '@/lib/errors';
import { nestPageChildren, type PageLeaf } from '@/lib/client/page-tree';

type PageByUrl = ReadonlyMap<string, { id: string; parentId?: string | null; path: string; version: number; canEdit?: boolean; canManage?: boolean }>;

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
  };
}

function serializeTree(nodes: PageTree.Node[], pageByUrl: PageByUrl): NavNode[] {
  const result: NavNode[] = [];
  for (const node of nodes) {
    if (node.type === 'page') {
      result.push(serializePage(node, pageByUrl));
    } else if (node.type === 'folder') {
      result.push({
        type: 'folder',
        name: typeof node.name === 'string' ? node.name : '目录',
        index: node.index && pageByUrl.has(node.index.url) ? serializePage(node.index, pageByUrl) : undefined,
        children: serializeTree(node.children, pageByUrl),
      });
    }
  }
  return result;
}

async function loadVisibleSpaces(principal: Principal): Promise<SpaceNavItem[]> {
  try {
    const db = await ensureDbReady();
    const [allSpaces, memberRows] = await Promise.all([
      db
        .select({
          id: schema.spaces.id,
          slug: schema.spaces.slug,
          name: schema.spaces.name,
          description: schema.spaces.description,
          visibility: schema.spaces.visibility,
          allowMcpWrite: schema.spaces.allowMcpWrite,
        })
        .from(schema.spaces)
        .orderBy(asc(schema.spaces.slug)),
      principal.kind === 'user' || principal.kind === 'api_key'
        ? db
            .select({
              spaceId: schema.spaceMembers.spaceId,
              role: schema.spaceMembers.role,
            })
            .from(schema.spaceMembers)
            .where(eq(schema.spaceMembers.userId, principal.userId))
        : Promise.resolve([]),
    ]);

    const roleBySpaceId = new Map<string, SpaceRole>();
    for (const row of memberRows) {
      roleBySpaceId.set(row.spaceId, row.role);
    }

    const visible: SpaceNavItem[] = [];
    for (const space of allSpaces) {
      const memberRole = roleBySpaceId.get(space.id) ?? null;
      if (!canReadSpaceWithRole(principal, space, memberRole)) {
        continue;
      }
      visible.push({
        id: space.id,
        slug: space.slug,
        name: space.name,
        description: space.description,
        visibility: space.visibility,
        allowMcpWrite: space.allowMcpWrite,
        myRole:
          principal.kind === 'user'
            ? effectiveSpaceRole(principal.role, memberRole)
            : null,
        canManage: canManageSpace(principal, memberRole),
      });
    }

    visible.sort((a, b) => {
      if (a.slug === DEFAULT_SPACE_SLUG) return -1;
      if (b.slug === DEFAULT_SPACE_SLUG) return 1;
      return a.slug.localeCompare(b.slug);
    });

    return visible;
  } catch (error) {
    unstable_rethrow(error);
    return [];
  }
}

export default async function Layout({ children }: { children: ReactNode }) {
  const principal = await resolvePrincipal();
  const spaces = await loadVisibleSpaces(principal);

  const treesBySpace: Record<string, NavNode[]> = {};
  const signaturesBySpace: Record<string, string> = {};

  await Promise.all(
    spaces.map(async (space) => {
      try {
        const source = await getSource(principal, space.slug);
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
        treesBySpace[space.slug] = nestPageChildren(serializeTree(source.getPageTree().children, pageByUrl));
        signaturesBySpace[space.slug] = contentSignature(
          source.getPages().map((page) => page.data.summary),
        );
      } catch (error) {
        unstable_rethrow(error);
        if (
          !(error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden'))
        ) {
          throw error;
        }
        treesBySpace[space.slug] = [];
        signaturesBySpace[space.slug] = '';
      }
    }),
  );

  const defaultSlug = spaces.find((s) => s.slug === DEFAULT_SPACE_SLUG)?.slug ?? spaces[0]?.slug ?? DEFAULT_SPACE_SLUG;
  const tree = treesBySpace[defaultSlug] ?? [];
  const signature = signaturesBySpace[defaultSlug] ?? '';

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
    <AppShell
      initialSky={(await cookies()).get(SKY_THEME_COOKIE)?.value === SKY_THEME}
      tree={tree}
      rendered={signature}
      initialUser={initialUser}
      spaces={spaces}
      treesBySpace={treesBySpace}
      signaturesBySpace={signaturesBySpace}
    >
      {children}
    </AppShell>
  );
}
