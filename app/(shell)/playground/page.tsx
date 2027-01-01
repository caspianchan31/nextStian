import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import { asc, eq } from 'drizzle-orm';
import { Playground } from '@/components/playground';
import { ViewPage } from '@/components/view-page';
import { resolvePrincipal } from '@/lib/auth/principal';
import {
  canManageSpace,
  canReadSpaceWithRole,
  effectiveSpaceRole,
  type SpaceRole,
} from '@/lib/auth/types';
import type { SpaceNavItem } from '@/lib/client/spaces';
import { DEFAULT_SPACE_SLUG, ensureDbReady, schema } from '@/lib/db';

export const metadata: Metadata = { title: 'MCP 演练台' };

async function loadVisibleSpacesForPlayground(): Promise<SpaceNavItem[]> {
  const principal = await resolvePrincipal();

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

    const roleMap = new Map<string, SpaceRole>();
    for (const row of memberRows) roleMap.set(row.spaceId, row.role);

    const visible: SpaceNavItem[] = [];
    for (const space of allSpaces) {
      const memberRole = roleMap.get(space.id) ?? null;
      if (!canReadSpaceWithRole(principal, space, memberRole)) continue;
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

export default async function Page() {
  const spaces = await loadVisibleSpacesForPlayground();

  return (
    <ViewPage
      eyebrow="POST /api/mcp · Streamable HTTP · Bearer"
      title="MCP 实时演练台"
      description="使用已签发的 Bearer API Key 向 Streamable HTTP MCP 端点发起 JSON-RPC 工具调用，实时验证多空间权限交集与页面变更。"
    >
      <Playground initialSpaces={spaces} />
    </ViewPage>
  );
}
