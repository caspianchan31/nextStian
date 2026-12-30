import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { resolvePrincipal } from '@/lib/auth/principal';
import { renderMarkdown } from '@/lib/docs/render';
import { splitFrontmatter } from '@/lib/docs/validate';
import { DocsError } from '@/lib/errors';
import { resolveCitation } from '@/lib/search/citation';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: '引用版本', robots: { index: false } };

/** A citation link: the page's current address, or the cited revision when it has since changed. */
export default async function Page({ params }: { params: Promise<{ id: string; version: string }> }) {
  const { id, version } = await params;
  const cited = /^[1-9]\d{0,8}$/.test(version) ? Number(version) : notFound();
  const citation = await resolveCitation(await resolvePrincipal(), id, cited).catch((error) => {
    if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'bad_request')) notFound();
    throw error;
  });
  if (citation.status === 'current') redirect(citation.url);

  const { revision } = citation;
  const rendered = revision
    ? await renderMarkdown(
        splitFrontmatter(revision.content).body,
        revision.path.endsWith('.md') ? 'md' : 'mdx',
      ).catch(() => null)
    : null;

  return (
    <article className="mx-auto w-full min-w-0 max-w-[780px] flex-1 break-words px-5 py-7 sm:px-10 sm:py-9">
      <div
        role="status"
        className="mb-6 rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3.5 py-3 text-[13px] leading-relaxed text-[var(--lg-text-2)]"
      >
        这条引用指向第 {cited} 版，页面现在是第 {citation.currentVersion} 版。
        {revision ? '下面显示的是被引用的旧版本。' : ''}{' '}
        <Link className="font-medium text-[var(--lg-text)] underline underline-offset-4" href={citation.url}>
          查看当前版本
        </Link>
      </div>
      {revision && (
        <>
          <h1 className="text-[1.9rem] font-bold leading-[1.2] tracking-[-0.03em] text-[var(--lg-text)]">
            {revision.title}
          </h1>
          <div className="lg-prose prose mt-6">
            {rendered ? rendered.body : <pre className="whitespace-pre-wrap">{revision.content}</pre>}
          </div>
        </>
      )}
    </article>
  );
}
