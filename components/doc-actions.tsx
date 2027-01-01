'use client';

import { useState, useSyncExternalStore, type ReactNode } from 'react';
import Link from 'next/link';
import { Check, Copy, FileCode2, FilePenLine } from 'lucide-react';
import { toast } from 'sonner';
import { formatTime } from '@/lib/client/api';
import { formatRelativeTime } from '@/lib/client/proposals';
import { DEFAULT_SPACE_SLUG } from '@/lib/client/spaces';
import { useStartEditing } from './reading-editor';

const noSubscription = () => () => {};

/** When a page was last changed, in the reader's own time zone once the page has loaded. */
export function EditedAt({ iso }: { iso: string }) {
  const hydrated = useSyncExternalStore(noSubscription, () => true, () => false);
  return (
    <time
      key={hydrated ? 'local' : 'server'}
      dateTime={iso}
      title={hydrated ? formatTime(iso) : undefined}
      suppressHydrationWarning
    >
      {formatRelativeTime(iso)}
    </time>
  );
}

function inferSpaceFromMarkdownUrl(markdownUrl: string): string {
  const clean = markdownUrl.replace(/\.md$/i, '');
  const match = /^\/docs\/([^/?#]+)/.exec(clean);
  if (!match?.[1]) return DEFAULT_SPACE_SLUG;
  try {
    return decodeURIComponent(match[1]).toLowerCase();
  } catch {
    return match[1].toLowerCase();
  }
}

export async function copyPageMarkdown(markdownUrl: string): Promise<boolean> {
  try {
    const response = await fetch(markdownUrl, { cache: 'no-store' });
    if (!response.ok) throw new Error(String(response.status));
    await navigator.clipboard.writeText(await response.text());
    toast.success('已复制 Markdown', { description: markdownUrl });
    return true;
  } catch {
    toast.error('复制失败', { description: '无法读取页面或访问剪贴板' });
    return false;
  }
}

export function DocActions({
  markdownUrl,
  editUrl,
  spaceSlug,
  extra,
}: {
  markdownUrl: string;
  /** `null` for a signed-in reader who may not edit this page. */
  editUrl: string | null;
  spaceSlug?: string;
  /** More page actions, shown after the edit button. */
  extra?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const startEditing = useStartEditing();
  const activeSpace = spaceSlug?.trim().toLowerCase() || inferSpaceFromMarkdownUrl(markdownUrl);
  const llmsHref =
    activeSpace && activeSpace !== DEFAULT_SPACE_SLUG
      ? `/llms.txt?space=${encodeURIComponent(activeSpace)}`
      : '/llms.txt';

  async function copyMarkdown() {
    if (!(await copyPageMarkdown(markdownUrl))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  return (
    <div data-sky="doc-actions" className="not-prose mt-4 flex flex-wrap items-center gap-2">
      <button type="button" className="lg-btn" onClick={copyMarkdown}>
        {copied ? (
          <Check className="h-3.5 w-3.5 text-[var(--lg-green-dot)]" strokeWidth={2.2} />
        ) : (
          <Copy className="h-3.5 w-3.5 text-[var(--lg-text-2)]" strokeWidth={1.8} />
        )}
        <span>{copied ? '已复制' : '复制 Markdown'}</span>
      </button>

      <a className="lg-btn" href={llmsHref} target="_blank" rel="noreferrer" title={llmsHref}>
        <FileCode2 className="h-3.5 w-3.5 text-[var(--lg-text-2)]" strokeWidth={1.8} />
        <span>AI 索引</span>
      </a>

      {editUrl === null ? (
        <span className="text-[12px] text-[var(--lg-text-3)]">你没有编辑本页的权限</span>
      ) : startEditing ? (
        <button type="button" className="lg-btn lg-btn-primary" onClick={startEditing}>
          <FilePenLine className="h-3.5 w-3.5" strokeWidth={1.9} />
          <span>编辑本页</span>
        </button>
      ) : (
        <Link className="lg-btn lg-btn-primary" href={editUrl}>
          <FilePenLine className="h-3.5 w-3.5" strokeWidth={1.9} />
          <span>编辑本页</span>
        </Link>
      )}
      {extra}
    </div>
  );
}
