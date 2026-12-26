import type { Metadata } from 'next';
import { redirect, unstable_rethrow } from 'next/navigation';
import { asc, eq } from 'drizzle-orm';
import { AdminGate } from '@/components/admin-gate';
import { ViewPage } from '@/components/view-page';
import { resolvePrincipal } from '@/lib/auth/principal';
import { canManageSpace, canReadSpaceWithRole, type SpaceRole } from '@/lib/auth/types';
import { DEFAULT_SPACE_SLUG, ensureDbReady, schema } from '@/lib/db';

export const metadata: Metadata = { title: '空间设置' };

export default async function SpacesIndexPage() {
  const principal = await resolvePrincipal();

  let targetSlug: string | null = null;

  try {
    const db = await ensureDbReady();
    const [allSpaces, memberRows] = await Promise.all([
      db
        .select({
          id: schema.spaces.id,
          slug: schema.spaces.slug,
          visibility: schema.spaces.visibility,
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

    const visible = allSpaces
      .filter((space) =>
        canReadSpaceWithRole(principal, space, roleBySpaceId.get(space.id) ?? null),
      )
      .map((space) => ({
        slug: space.slug,
        canManage: canManageSpace(principal, roleBySpaceId.get(space.id) ?? null),
      }));

    visible.sort((a, b) => {
      if (a.slug === DEFAULT_SPACE_SLUG) return -1;
      if (b.slug === DEFAULT_SPACE_SLUG) return 1;
      return a.slug.localeCompare(b.slug);
    });

    const manageableMain = visible.find(
      (space) => space.slug === DEFAULT_SPACE_SLUG && space.canManage,
    );
    const firstManageable = visible.find((space) => space.canManage);
    const visibleMain = visible.find((space) => space.slug === DEFAULT_SPACE_SLUG);

    targetSlug =
      manageableMain?.slug ??
      firstManageable?.slug ??
      visibleMain?.slug ??
      visible[0]?.slug ??
      null;
  } catch (error) {
    unstable_rethrow(error);
  }

  if (targetSlug) {
    redirect(`/spaces/${encodeURIComponent(targetSlug)}`);
  }

  return (
    <ViewPage compact>
      <AdminGate>
        <div className="p-8 text-center text-[13px] text-[var(--lg-text-2)]">
          暂无可访问的知识空间。
        </div>
      </AdminGate>
    </ViewPage>
  );
}
