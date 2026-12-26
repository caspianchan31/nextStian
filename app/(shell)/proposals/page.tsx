import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import { asc, eq } from 'drizzle-orm';
import { AdminGate } from '@/components/admin-gate';
import { ProposalsView } from '@/components/proposals-view';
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

export const metadata: Metadata = { title: '提案审批与 Diff 工作台' };

async function loadVisibleSpacesForProposals(): Promise<SpaceNavItem[]> {
  try {
    const principal = await resolvePrincipal();
    if (principal.kind === 'anonymous') return [];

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
      db
        .select({
          spaceId: schema.spaceMembers.spaceId,
          role: schema.spaceMembers.role,
        })
        .from(schema.spaceMembers)
        .where(eq(schema.spaceMembers.userId, principal.userId)),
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

export default async function Page(props: {
  searchParams?: Promise<{ space?: string | string[] }>;
}) {
  const [spaces, resolvedSearch] = await Promise.all([
    loadVisibleSpacesForProposals(),
    props.searchParams ? props.searchParams : Promise.resolve({} as { space?: string | string[] }),
  ]);

  const rawSpace = Array.isArray(resolvedSearch.space)
    ? resolvedSearch.space[0]
    : resolvedSearch.space;
  const candidate = rawSpace?.trim().toLowerCase();
  const initialSpaceSlug =
    candidate && (spaces.length === 0 || spaces.some((s) => s.slug === candidate))
      ? candidate
      : undefined;

  return (
    <ViewPage compact>
      <AdminGate>
        <ProposalsView initialSpaces={spaces} initialSpaceSlug={initialSpaceSlug} />
      </AdminGate>
    </ViewPage>
  );
}
