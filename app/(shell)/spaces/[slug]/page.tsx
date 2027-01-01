import type { Metadata } from 'next';
import { notFound, unstable_rethrow } from 'next/navigation';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { AdminGate } from '@/components/admin-gate';
import { SpaceSettingsView } from '@/components/space-settings-view';
import { ViewPage } from '@/components/view-page';
import { resolvePrincipal } from '@/lib/auth/principal';
import {
  canManageSpace,
  canReadSpaceWithRole,
  effectiveSpaceRole,
  type SpaceRole,
} from '@/lib/auth/types';
import type {
  AvailableUserItem,
  SpaceMemberItem,
  SpaceSummary,
} from '@/lib/client/spaces';
import { DEFAULT_SPACE_SLUG, ensureDbReady, schema } from '@/lib/db';
import { normalizeSpaceSlug } from '@/lib/docs/paths';
import { renderDraftPreview } from '@/lib/docs/preview-action';
import { countsForReader, listSpaceMembers } from '@/lib/spaces/service';

async function loadSpacePageData(rawSlug: string) {
  let slug: string;
  try {
    slug = normalizeSpaceSlug(rawSlug);
  } catch {
    notFound();
  }

  const principal = await resolvePrincipal();

  try {
    const db = await ensureDbReady();
    const [space] = await db
      .select()
      .from(schema.spaces)
      .where(eq(schema.spaces.slug, slug))
      .limit(1);

    if (!space) {
      notFound();
    }

    let memberRole: SpaceRole | null = null;
    if (principal.kind === 'user' || principal.kind === 'api_key') {
      const [membership] = await db
        .select({ role: schema.spaceMembers.role })
        .from(schema.spaceMembers)
        .where(
          and(
            eq(schema.spaceMembers.spaceId, space.id),
            eq(schema.spaceMembers.userId, principal.userId),
          ),
        )
        .limit(1);
      memberRole = membership?.role ?? null;
    }

    const canRead = canReadSpaceWithRole(principal, space, memberRole);

    // Zero-leakage isolation: invisible private spaces (and non-default internal spaces for anonymous)
    // ALWAYS return 404 identically to non-existent spaces.
    if (space.visibility === 'private' && !canRead) {
      notFound();
    }

    if (principal.kind === 'anonymous') {
      if (space.visibility === 'internal' && space.slug !== DEFAULT_SPACE_SLUG) {
        notFound();
      }
      return { kind: 'anonymous' as const, slug: space.slug };
    }

    if (principal.kind !== 'user' || !canRead) {
      notFound();
    }

    const myRole = effectiveSpaceRole(principal.role, memberRole);
    const canManage = canManageSpace(principal, memberRole);

    const [[docCountRow], [memberCountRow]] = await Promise.all([
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.documents)
        .where(
          and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)),
        ),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.spaceMembers)
        .innerJoin(schema.user, eq(schema.spaceMembers.userId, schema.user.id))
        .where(
          and(eq(schema.spaceMembers.spaceId, space.id), isNull(schema.user.disabledAt)),
        ),
    ]);
    const counts = await countsForReader(db, principal, space, { docCount: docCountRow?.count ?? 0 });

    const initialSpace: SpaceSummary = {
      id: space.id,
      slug: space.slug,
      name: space.name,
      description: space.description,
      visibility: space.visibility,
      allowMcpWrite: space.allowMcpWrite,
      blockEditor: space.blockEditor,
      createdBy: space.createdBy ?? null,
      version: counts.version ?? space.version,
      docCount: counts.docCount,
      memberCount: memberCountRow?.count ?? 0,
      myRole,
      canManage,
      createdAt: space.createdAt.toISOString(),
      updatedAt: counts.updatedAt ?? space.updatedAt.toISOString(),
    };

    let initialMembers: SpaceMemberItem[] = [];
    let initialAvailableUsers: AvailableUserItem[] = [];

    if (canManage) {
      // The same listing the client reloads, so grant source, expiry and lapsed grants show on first paint.
      ({ members: initialMembers, availableUsers: initialAvailableUsers } = await listSpaceMembers(principal, space.slug));
    }

    return {
      kind: 'user' as const,
      principal,
      initialSpace,
      initialMembers,
      initialAvailableUsers,
    };
  } catch (error) {
    unstable_rethrow(error);
    throw error;
  }
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const data = await loadSpacePageData(slug);
  const label = data.kind === 'user' ? data.initialSpace.slug : data.slug;
  return { title: `空间设置 · ${label}` };
}

export default async function SpaceSettingsPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const data = await loadSpacePageData(slug);

  if (data.kind === 'anonymous') {
    return (
      <ViewPage compact>
        <AdminGate>
          <div className="p-8 text-center text-[13px] text-[var(--lg-text-2)]">
            正在载入空间配置…
          </div>
        </AdminGate>
      </ViewPage>
    );
  }

  return (
    <ViewPage compact>
      <AdminGate>
        <SpaceSettingsView
          initialSpace={data.initialSpace}
          initialMembers={data.initialMembers}
          initialAvailableUsers={data.initialAvailableUsers}
          actorSiteRole={data.principal.role}
          actorUserId={data.principal.userId}
          renderPreview={renderDraftPreview}
        />
      </AdminGate>
    </ViewPage>
  );
}
