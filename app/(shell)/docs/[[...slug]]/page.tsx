import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { ChevronRight } from 'lucide-react';
import { DocActions } from '@/components/doc-actions';
import { EmbeddedToc } from '@/components/embedded-toc';
import { renderMarkdown } from '@/lib/docs/render';
import { getSource } from '@/lib/docs/source';

const actionLabels: Record<string, string> = {
  baseline: '纳入版本管理',
  external_edit: '本地文件编辑',
  create: 'create_doc',
  patch_section: 'patch_section',
  replace: '整篇保存',
  update_frontmatter: 'update_frontmatter',
  move: 'move_doc',
  restore: '版本回滚',
};

export default async function Page(props: PageProps<'/docs/[[...slug]]'>) {
  const { slug } = await props.params;
  const source = await getSource();
  const page = source.getPage(slug);
  if (!page) notFound();

  const { summary, body, format } = page.data;
  const slugPath = page.url.replace(/^\/docs/, '');
  const segments = summary.path.split('/');

  const { body: content, toc } = await renderMarkdown(body, format).catch((error: Error) => ({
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
    { label: '文件源', value: summary.path },
    { label: '当前版本', value: `v${summary.version}` },
    { label: '协议', value: 'HTTP / MCP' },
  ];

  return (
    <div className="mx-auto flex w-full max-w-[1080px] flex-1 gap-10 px-5 py-7 sm:px-10 sm:py-9">
      {/* Main editorial reading column */}
      <article className="min-w-0 flex-1">
        {/* Breadcrumb + inline subtle version pill (Masters 01 & 02) */}
        <div className="mb-2 flex flex-wrap items-center gap-1.5 text-[12px] text-[var(--lg-text-3)]">
          <span className="lg-mono">content/docs</span>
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
            最近由 <strong className="font-medium text-[var(--lg-text)]">{summary.lastActor.name}</strong>
            {summary.lastActor.type === 'agent' ? '（Agent）' : ''} ·{' '}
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
  const page = (await getSource()).getPage(slug);
  if (!page) notFound();
  return { title: page.data.title, description: page.data.description };
}
