import type { Metadata } from 'next';
import { notFound, redirect, unstable_rethrow } from 'next/navigation';
import { ChevronRight } from 'lucide-react';
import { DocActions } from '@/components/doc-actions';
import { EmbeddedToc } from '@/components/embedded-toc';
import { resolvePrincipal } from '@/lib/auth/principal';
import { parseDocsRouteSlug } from '@/lib/docs/paths';
import { renderMarkdown } from '@/lib/docs/render';
import { listVisibleSpaceSlugs, resolvePageRedirect } from '@/lib/docs/service';
import { getSource, type Loader } from '@/lib/docs/source';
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

export default async function Page(props: PageProps<'/docs/[[...slug]]'>) {
  const { slug } = await props.params;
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
  if (!page) return redirectOrNotFound(route);

  const { summary, body, format } = page.data;
  const slugPath = page.url.replace(/^\/docs/, '');
  const segments = summary.path.split('/');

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
    <div className="mx-auto flex w-full max-w-[1080px] flex-1 gap-10 px-5 py-7 sm:px-10 sm:py-9">
      {/* Main editorial reading column */}
      <article className="min-w-0 flex-1">
        {/* Breadcrumb + inline subtle version pill (Masters 01 & 02) */}
        <div className="mb-2 flex flex-wrap items-center gap-1.5 text-[12px] text-[var(--lg-text-3)]">
          <span className="lg-mono">{parsed.spaceSlug}</span>
          {segments.map((segment) => (
            <span key={segment} className="inline-flex items-center gap-1">
              <ChevronRight className="h-3 w-3 opacity-50" />
              <span className="lg-mono text-[var(--lg-text-2)]">{segment}</span>
            </span>
          ))}
          <span className="lg-chip lg-mono ms-1 !rounded-full !px-2 !py-0 !text-[10.5px]">
            v{summary.version}
          </span>
        </div>

        <h1 className="text-[1.9rem] font-bold leading-[1.2] tracking-[-0.03em] text-[var(--lg-text)]">
          {page.data.title}
        </h1>
        {page.data.description && (
          <p className="mt-2 text-[14.5px] leading-relaxed text-[var(--lg-text-2)]">
            {page.data.description}
          </p>
        )}

        <DocActions markdownUrl={`${page.url}.md`} editUrl={`/edit${slugPath}`} />

        {/* Single-line crisp hairline live-sync bar (Masters 01 & 02) */}
        <div
          key={summary.version}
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

        <div className="lg-prose prose">{content}</div>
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
  if (!page) return redirectOrNotFound(route);
  return { title: page.data.title, description: page.data.description };
}
