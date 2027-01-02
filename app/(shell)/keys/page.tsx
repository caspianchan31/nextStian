import type { Metadata } from 'next';
import { redirect, unstable_rethrow } from 'next/navigation';
import { asc, eq } from 'drizzle-orm';
import { AdminGate } from '@/components/admin-gate';
import { DirectWritePanel } from '@/components/direct-write-panel';
import { KeysManager } from '@/components/keys-manager';
import { LegacyImportExportRedirect } from '@/components/legacy-import-export-redirect';
import { LegacyTeamRedirect } from '@/components/legacy-team-redirect';
import { OAuthClientsPanel } from '@/components/oauth-clients-panel';
import { OAuthGrantsPanel } from '@/components/oauth-grants-panel';
import { ViewPage } from '@/components/view-page';
import { resolvePrincipal } from '@/lib/auth/principal';
import {
  canManageSpace,
  canReadSpaceWithRole,
  effectiveSpaceRole,
  type SpaceRole,
} from '@/lib/auth/types';
import { importExportHref, isLegacyImportExportLink } from '@/lib/client/import-export-links';
import type { SpaceNavItem } from '@/lib/client/spaces';
import { isLegacyTeamLink, TEAM_HREF } from '@/lib/client/team-links';
import { DEFAULT_SPACE_SLUG, ensureDbReady, schema } from '@/lib/db';

export const metadata: Metadata = { title: 'API Key 与接入' };

async function loadVisibleSpacesForPage(): Promise<SpaceNavItem[]> {
  const principal = await resolvePrincipal();
  if (principal.kind === 'anonymous') return [];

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

const firstParam = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

export default async function Page(props: {
  searchParams?: Promise<{ tab?: string | string[]; section?: string | string[]; space?: string | string[] }>;
}) {
  const search = (await props.searchParams) ?? {};
  const legacySection = { tab: firstParam(search.tab), section: firstParam(search.section) };
  if (isLegacyTeamLink(legacySection)) redirect(TEAM_HREF);
  if (isLegacyImportExportLink(legacySection)) {
    redirect(importExportHref(firstParam(search.space)?.trim().toLowerCase() || DEFAULT_SPACE_SLUG));
  }

  const spaces = await loadVisibleSpacesForPage();

  return (
    <ViewPage
      eyebrow="API Key 与接入"
      title="API Key 与已授权应用"
      description="签发绑定到个人账号与指定知识空间的最小权限 Bearer Token，查看和撤销已授权的 AI 应用。空间的导入导出在各空间的设置里。"
    >
      <LegacyTeamRedirect />
      <LegacyImportExportRedirect />
      <AdminGate>
        <KeysManager initialSpaces={spaces} />
        <OAuthGrantsPanel />
        <DirectWritePanel />
        <OAuthClientsPanel />
      </AdminGate>
    </ViewPage>
  );
}
