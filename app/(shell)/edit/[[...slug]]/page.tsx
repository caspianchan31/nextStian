import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect, unstable_rethrow } from 'next/navigation';
import { ShieldAlert } from 'lucide-react';
import { AdminGate } from '@/components/admin-gate';
import { Editor } from '@/components/editor';
import { ViewPage } from '@/components/view-page';
import { resolvePrincipal } from '@/lib/auth/principal';
import { canWriteSpaceWithRole } from '@/lib/auth/types';
import { collectPageNodes } from '@/lib/client/page-tree';
import { ensureDbReady } from '@/lib/db';
import { buildNavTree } from '@/lib/docs/nav-tree';
import { DEFAULT_SPACE_SLUG, parseDocsRouteSlug } from '@/lib/docs/paths';
import { renderDraftPreview } from '@/lib/docs/preview-action';
import {
  listVisibleSpaceSlugs,
  resolveAuthorizedSpaceWithRole,
  resolvePageRedirect,
  type AuthorizedSpaceResult,
} from '@/lib/docs/service';
import { getSource } from '@/lib/docs/source';
import { DocsError } from '@/lib/errors';
import { isRealtimeEnabled } from '@/lib/realtime/config';

export const metadata: Metadata = { title: '编辑页面' };

/** Only a page of this site: cancelling a new page goes back there. */
function returnPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\/(?:docs|edit)(?:[/?#]|$)/.test(value)) return undefined;
  return value.includes('//') || value.includes('\\') ? undefined : value;
}

export default async function Page(props: PageProps<'/edit/[[...slug]]'>) {
  const { slug } = await props.params;
  const searchParams = await props.searchParams;
  const startCreate = searchParams.new === '1';
  const parentId = typeof searchParams.parentId === 'string' ? searchParams.parentId.trim() : '';
  const folder =
    typeof searchParams.folder === 'string' ? searchParams.folder.trim().replace(/^\/+|\/+$/g, '') : '';
  const returnTo = startCreate ? returnPath(searchParams.from) : undefined;
  const principal = await resolvePrincipal();
  const db = await ensureDbReady();
  const visibleSpaces = await listVisibleSpaceSlugs(principal, db);

  let parsed: ReturnType<typeof parseDocsRouteSlug>;
  try {
    parsed = parseDocsRouteSlug(slug, visibleSpaces);
  } catch {
    notFound();
  }

  let authSpace: AuthorizedSpaceResult;

  // Never leak private space existence: an invisible private space and a non-existent space
  // both fall through `!hasExplicitSpace` and return 404 unless a matching doc exists in `main`.
  if (parsed.hasExplicitSpace) {
    try {
      authSpace = await resolveAuthorizedSpaceWithRole(db, principal, parsed.spaceSlug, 'read');
    } catch (error) {
      unstable_rethrow(error);
      if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) {
        notFound();
      }
      throw error;
    }
  } else {
    try {
      authSpace = await resolveAuthorizedSpaceWithRole(db, principal, DEFAULT_SPACE_SLUG, 'read');
    } catch (error) {
      unstable_rethrow(error);
      if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) {
        notFound();
      }
      throw error;
    }

    if (parsed.docSlug.length > 0) {
      let source;
      try {
        source = await getSource(principal, DEFAULT_SPACE_SLUG);
      } catch (error) {
        unstable_rethrow(error);
        if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) {
          notFound();
        }
        throw error;
      }
      if (!source.getPage(parsed.docSlug)) {
        const moved = await resolvePageRedirect(principal, DEFAULT_SPACE_SLUG, parsed.docSlug);
        if (moved) redirect(moved.url.replace(/^\/docs/, '/edit'));
        notFound();
      }
    }
  }

  // The editor opens another page when the URL matches none, so follow old links before it loads.
  if (parsed.hasExplicitSpace && parsed.docSlug.length > 0 && !startCreate) {
    const source = await getSource(principal, parsed.spaceSlug);
    if (!source.getPage(parsed.docSlug)) {
      const moved = await resolvePageRedirect(principal, parsed.spaceSlug, parsed.docSlug);
      if (moved) redirect(moved.url.replace(/^\/docs/, '/edit'));
    }
  }

  const initialUrl = ['/docs', parsed.spaceSlug, ...parsed.docSlug].join('/');
  const canEdit =
    principal.kind !== 'user' ||
    canWriteSpaceWithRole(principal, authSpace.space, 'write', authSpace.memberRole);
  const canRollback =
    principal.kind !== 'user' ||
    canWriteSpaceWithRole(principal, authSpace.space, 'admin', authSpace.memberRole);

  let pageOrder: string[] | undefined;
  if (canEdit) {
    try {
      const pages = collectPageNodes(buildNavTree(await getSource(principal, parsed.spaceSlug)));
      pageOrder = pages.flatMap((page) => (page.id ? [page.id] : []));
    } catch (error) {
      unstable_rethrow(error);
    }
  }

  return (
    <ViewPage compact>
      <AdminGate>
        {canEdit ? (
          <Editor
            initialUrl={initialUrl}
            startCreate={startCreate}
            parentId={parentId || undefined}
            folder={folder || undefined}
            returnTo={returnTo}
            pageOrder={pageOrder}
            canRollback={canRollback}
            renderPreview={renderDraftPreview}
            realtime={isRealtimeEnabled()}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center p-8">
            <div className="lg-float flex max-w-[440px] flex-col items-center gap-3.5 p-7 text-center">
              <span className="grid h-11 w-11 place-items-center rounded-2xl bg-[var(--lg-amber-soft)] text-[var(--lg-amber)]">
                <ShieldAlert className="h-5 w-5" strokeWidth={1.8} />
              </span>
              <div>
                <h2 className="text-[16px] font-semibold text-[var(--lg-text)]">当前空间仅限只读访问</h2>
                <p className="mt-1 text-[13px] leading-relaxed text-[var(--lg-text-2)]">
                  你在空间 <span title={authSpace.space.slug}>{authSpace.space.name || authSpace.space.slug}</span> 中没有编辑权限（需要{' '}
                  <code className="lg-mono">editor</code>、<code className="lg-mono">admin</code> 或{' '}
                  <code className="lg-mono">owner</code> 角色）。
                </p>
              </div>
              <Link href={initialUrl} className="lg-btn lg-btn-sm">
                返回文档阅读页
              </Link>
            </div>
          </div>
        )}
      </AdminGate>
    </ViewPage>
  );
}
