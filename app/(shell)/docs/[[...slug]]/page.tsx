import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect, unstable_rethrow } from 'next/navigation';
import { ChevronRight, FilePlus2 } from 'lucide-react';
import { flattenTree } from 'fumadocs-core/page-tree';
import { Backlinks } from '@/components/backlinks';
import { PageCollaboration } from '@/components/collab/page-collaboration';
import { CreateDatabaseButton, DatabaseView } from '@/components/database/database-view';
import { DocActions } from '@/components/doc-actions';
import { EmbeddedToc } from '@/components/embedded-toc';
import { FolderOverview } from '@/components/folder-overview';
import { HighlightTerms } from '@/components/highlight-terms';
import { PageIcon } from '@/components/page-icon';
import { PageIconPicker } from '@/components/page-icon-picker';
import { ReadingEditor } from '@/components/reading-editor';
import { resolvePrincipal } from '@/lib/auth/principal';
import { canWriteSpaceWithRole, type Principal } from '@/lib/auth/types';
import { findFolderNode, findPageCrumbs } from '@/lib/client/page-tree';
import { ensureDbReady, sanitizeDbErrorMessage } from '@/lib/db';
import { buildNavTree } from '@/lib/docs/nav-tree';
import { listBacklinks } from '@/lib/docs/links';
import { parseDocsRouteSlug } from '@/lib/docs/paths';
import { renderDraftPreview } from '@/lib/docs/preview-action';
import { renderMarkdown } from '@/lib/docs/render';
import { listVisibleSpaceSlugs, resolveAuthorizedSpaceWithRole, resolvePageRedirect } from '@/lib/docs/service';
import { getSource, getSourceMeta, type Loader } from '@/lib/docs/source';
import { DocsError } from '@/lib/errors';
import { timeRender } from '@/lib/metrics/registry';

const actionLabels: Record<string, string> = {
  baseline: '纳入版本管理',
  import: '导入文档',
  create: 'create_doc',
  patch_section: 'patch_section',
  replace: '整篇保存',
  update_frontmatter: 'update_frontmatter',
  move: 'move_doc',
  restore: '版本回滚',
};

async function loadPageForRoute(slug: readonly string[] | undefined) {
  const principal = await resolvePrincipal();
  const visibleSpaces = await listVisibleSpaceSlugs(principal);
  let parsed: ReturnType<typeof parseDocsRouteSlug>;
  try {
    parsed = parseDocsRouteSlug(slug, visibleSpaces);
  } catch {
    notFound();
  }

  let source: Loader;
  try {
    source = await getSource(principal, parsed.spaceSlug);
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) {
      notFound();
    }
    throw error;
  }

  return { principal, parsed, source };
}

/** Sends an old link to the page's current one. Unreadable and unknown links get the same 404. */
async function redirectOrNotFound({ principal, parsed }: Awaited<ReturnType<typeof loadPageForRoute>>): Promise<never> {
  const moved = await resolvePageRedirect(principal, parsed.spaceSlug, parsed.docSlug);
  if (moved) redirect(moved.url);
  notFound();
}

/** A directory without a home page that this reader can see at least one page of. */
function folderWithoutHome({ parsed, source }: Awaited<ReturnType<typeof loadPageForRoute>>) {
  if (!parsed.hasExplicitSpace || parsed.docSlug.length === 0) return null;
  const folder = findFolderNode(buildNavTree(source), parsed.docSlug.join('/'));
  return folder && !folder.index && folder.path ? { ...folder, path: folder.path } : null;
}

async function folderPage(
  route: Awaited<ReturnType<typeof loadPageForRoute>>,
  folder: NonNullable<ReturnType<typeof folderWithoutHome>>,
) {
  const { principal, parsed, source } = route;
  const { space, memberRole } = await resolveAuthorizedSpaceWithRole(
    await ensureDbReady(),
    principal,
    parsed.spaceSlug,
    'read',
  );
  const canWrite = principal.kind === 'user' && canWriteSpaceWithRole(principal, space, 'write', memberRole);
  return (
    <FolderOverview
      space={space.slug}
      spaceName={getSourceMeta(source)?.spaceName || space.slug}
      folder={folder}
      canWrite={canWrite}
    />
  );
}

/** Shown at the root of a readable space that has no page this reader can open. */
async function EmptySpace({ principal, spaceSlug }: { principal: Principal; spaceSlug: string }) {
  const { space, memberRole } = await resolveAuthorizedSpaceWithRole(
    await ensureDbReady(),
    principal,
    spaceSlug,
    'read',
  );
  const canCreate = principal.kind === 'user' && canWriteSpaceWithRole(principal, space, 'write', memberRole);

  return (
    <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-3 px-5 py-20 text-center">
      <span className="grid h-11 w-11 place-items-center rounded-2xl border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text-2)]">
        <FilePlus2 className="h-5 w-5" strokeWidth={1.8} />
      </span>
      <h1 className="text-[18px] font-bold tracking-[-0.025em] text-[var(--lg-text)]">这里还没有文档</h1>
      <p className="max-w-md break-words text-[13px] leading-relaxed text-[var(--lg-text-2)]">
        空间「{space.name}」里目前没有你可以查看的页面。
      </p>
      {canCreate && (
        <Link className="lg-btn lg-btn-primary mt-1" href={`/edit/${encodeURIComponent(space.slug)}?new=1`}>
          创建第一篇文档
        </Link>
      )}
    </div>
  );
}

export default async function Page(props: PageProps<'/docs/[[...slug]]'>) {
  const { slug } = await props.params;
  const { thread } = await props.searchParams;
  const route = await loadPageForRoute(slug);
  const { principal, parsed, source } = route;

  if (!parsed.hasExplicitSpace) {
    if (parsed.docSlug.length === 0) {
      redirect(`/docs/${parsed.spaceSlug}`);
    }
    // Only redirect legacy default-space URLs when the page actually exists in the default space;
    // otherwise return 404 identically for both invisible private spaces and non-existent paths.
    const legacyPage = source.getPage(parsed.docSlug);
    if (!legacyPage) return redirectOrNotFound(route);
    const target = ['/docs', parsed.spaceSlug, ...parsed.docSlug.map((segment) => encodeURIComponent(segment))].join(
      '/',
    );
    redirect(target);
  }

  const page = source.getPage(parsed.docSlug);
  if (!page) {
    if (parsed.docSlug.length > 0) {
      // Old links keep working even when a directory now sits at the same address.
      const moved = await resolvePageRedirect(principal, parsed.spaceSlug, parsed.docSlug);
      if (moved) redirect(moved.url);
      const folder = folderWithoutHome(route);
      if (folder) return folderPage(route, folder);
      notFound();
    }
    const moved = await resolvePageRedirect(principal, parsed.spaceSlug, parsed.docSlug);
    if (moved) redirect(moved.url);
    // meta.json can put external links in the tree, so only follow entries that are pages.
    const pageUrls = source.getPages().map((item) => item.url);
    const known = new Set(pageUrls);
    const first = flattenTree(source.getPageTree().children).find((item) => known.has(item.url))?.url ?? pageUrls[0];
    if (first) redirect(first);
    return <EmptySpace principal={principal} spaceSlug={parsed.spaceSlug} />;
  }

  const { summary, body, format } = page.data;
  const slugPath = page.url.replace(/^\/docs/, '');
  const pageIcon = typeof page.data.icon === 'string' ? page.data.icon : undefined;
  const found = findPageCrumbs(buildNavTree(source), page.url);
  // A page that `meta.json` leaves out of the tree still names itself.
  const crumbs = found.length > 0 ? found : [{ name: page.data.title, kind: 'page' as const, icon: pageIcon }];

  /* Backlinks are extra: a failure there must not take the page down. */
  const backlinksPending = listBacklinks(principal, source, summary.docId).catch((error: unknown) => {
    unstable_rethrow(error);
    console.error(`[links] backlinks unavailable: ${sanitizeDbErrorMessage(error).slice(0, 300)}`);
    return null;
  });
  const { body: content, toc } = await timeRender(format, () => renderMarkdown(body, format)).catch((error: Error) => ({
    body: (
      <div className="rounded-xl border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-4 py-3 text-[13px] text-[var(--lg-text-2)]">
        <span>
          这篇文档无法解析，请在编辑页修复：<code>{error.message}</code>
        </span>
      </div>
    ),
    toc: [],
  }));
  const backlinks = await backlinksPending;

  const meta = [
    { label: '文档路径', value: `${parsed.spaceSlug}/${summary.path}` },
    { label: '当前版本', value: `v${summary.version}` },
    { label: '协议', value: 'HTTP / MCP' },
  ];

  const actorDisplayName =
    principal.kind === 'anonymous'
      ? summary.lastActor.type === 'api_key'
        ? 'AI Agent'
        : '维护者'
      : summary.lastActor.name;
  const showAgentSuffix = principal.kind !== 'anonymous' && summary.lastActor.type === 'api_key';

  return (
    <div data-sky="reading" className="mx-auto flex w-full max-w-[1080px] flex-1 gap-10 break-words px-5 py-7 sm:px-10 sm:py-9">
      {/* Main editorial reading column */}
      <article className="min-w-0 flex-1">
        {/* Breadcrumb + inline subtle version pill (Masters 01 & 02) */}
        <div data-sky="article-crumbs" className="mb-2 flex flex-wrap items-center gap-1.5 text-[12px] text-[var(--lg-text-3)]">
          <span title={parsed.spaceSlug}>{getSourceMeta(source)?.spaceName || parsed.spaceSlug}</span>
          {crumbs.map((crumb, index) => (
            <span key={`${crumb.name}-${index}`} className="inline-flex min-w-0 items-center gap-1">
              <ChevronRight className="h-3 w-3 shrink-0 opacity-50" />
              {crumb.icon && <PageIcon icon={crumb.icon} kind={crumb.kind} className="!h-3.5 !w-3.5 !text-[12px]" />}
              {crumb.url && index < crumbs.length - 1 ? (
                <Link href={crumb.url} className="min-w-0 text-[var(--lg-text-2)] [overflow-wrap:anywhere] hover:text-[var(--lg-text)] hover:underline">
                  {crumb.name}
                </Link>
              ) : (
                <span className="min-w-0 text-[var(--lg-text-2)] [overflow-wrap:anywhere]">{crumb.name}</span>
              )}
            </span>
          ))}
          <span className="lg-chip lg-mono ms-1 !rounded-full !px-2 !py-0 !text-[10.5px]">
            v{summary.version}
          </span>
        </div>

        <ReadingEditor
          editable={principal.kind === 'user' && summary.canEdit === true}
          pageUrl={page.url}
          renderPreview={renderDraftPreview}
        >
          <PageIconPicker
            key={`${summary.docId}@${summary.version}`}
            space={parsed.spaceSlug}
            path={summary.path}
            version={summary.version}
            icon={pageIcon}
            editable={principal.kind === 'user' && summary.canEdit === true}
          />
          <h1 data-sky="doc-title" className="text-[1.9rem] font-bold leading-[1.2] tracking-[-0.03em] text-[var(--lg-text)]">
            {page.data.title}
          </h1>
          {page.data.description && (
            <p data-sky="doc-lead" className="mt-2 text-[14.5px] leading-relaxed text-[var(--lg-text-2)]">
              {page.data.description}
            </p>
          )}

          {/* Anonymous readers keep the link: it leads to sign-in. */}
          <DocActions
            markdownUrl={`${page.url}.md`}
            editUrl={principal.kind === 'user' && !summary.canEdit ? null : `/edit${slugPath}`}
            extra={
              principal.kind === 'user' && summary.canEdit && !page.data.isDatabase ? (
                <CreateDatabaseButton space={parsed.spaceSlug} documentId={summary.docId} version={summary.version} />
              ) : undefined
            }
          />

          {/* Single-line crisp hairline live-sync bar (Masters 01 & 02) */}
          <div
            key={summary.version}
            data-sky="byline"
            className="mt-4 mb-6 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3.5 py-2 text-[12px] text-[var(--lg-text-2)]"
          >
            <span className="lg-status-dot !h-1.5 !w-1.5" />
            <span className="font-medium text-[var(--lg-text)]">v{summary.version} 实时同步</span>
            <span className="opacity-35">·</span>
            <span>
              最近由 <strong className="font-medium text-[var(--lg-text)]">{actorDisplayName}</strong>
              {showAgentSuffix ? '（Agent）' : ''} ·{' '}
              {actionLabels[summary.lastAction] ?? summary.lastAction}
            </span>
            <span className="opacity-35 max-sm:hidden">·</span>
            <span className="text-[var(--lg-text-3)] max-sm:hidden">与 /llms.txt 同源</span>
          </div>

          {/* Keyed so that marks are redone when the text changes. */}
          <HighlightTerms key={`${page.url}@${summary.version}`} className="lg-prose prose">
            {content}
          </HighlightTerms>
        </ReadingEditor>

        {page.data.isDatabase && <DatabaseView key={summary.docId} space={parsed.spaceSlug} documentId={summary.docId} />}

        {backlinks && <Backlinks listing={backlinks} spaceSlug={parsed.spaceSlug} />}

        {principal.kind === 'user' && (
          <PageCollaboration
            key={summary.docId}
            documentId={summary.docId}
            spaceSlug={parsed.spaceSlug}
            pageTitle={page.data.title ?? summary.path}
            pageVersion={summary.version}
            focusThreadId={typeof thread === 'string' ? thread : undefined}
          />
        )}
      </article>

      {/* Embedded right TOC & file metadata inside the same workspace sheet */}
      <EmbeddedToc toc={toc} meta={meta} />
    </div>
  );
}

export async function generateMetadata(props: PageProps<'/docs/[[...slug]]'>): Promise<Metadata> {
  const { slug } = await props.params;
  const route = await loadPageForRoute(slug);
  const page = route.source.getPage(route.parsed.docSlug);
  if (!page) {
    if (route.parsed.docSlug.length === 0) return { title: route.parsed.spaceSlug };
    const folder = folderWithoutHome(route);
    if (folder) {
      const moved = await resolvePageRedirect(route.principal, route.parsed.spaceSlug, route.parsed.docSlug);
      if (!moved) return { title: folder.name };
    }
    return redirectOrNotFound(route);
  }
  return { title: page.data.title, description: page.data.description };
}
