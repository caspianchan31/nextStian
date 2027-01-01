'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { Link2Off, PencilLine } from 'lucide-react';
import { loadErrorMessage } from '@/lib/client/api';
import {
  BROKEN_LINK_REASONS,
  fetchBrokenLinks,
  type BrokenLinkItem,
  type BrokenLinkListing,
} from '@/lib/client/links';

/**
 * Links in this space's pages that lead nowhere: a missing or deleted page, a heading the target
 * no longer has, or a removed attachment. Only pages the viewer can read are checked.
 */
export function BrokenLinksPanel({ spaceSlug }: { spaceSlug: string }) {
  const [listing, setListing] = useState<BrokenLinkListing | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    fetchBrokenLinks(spaceSlug).then(setListing, (err) => setError(loadErrorMessage(err)));
  }, [spaceSlug]);

  useEffect(() => load(), [load]);

  const groups = useMemo(() => {
    const byPage = new Map<string, BrokenLinkItem[]>();
    for (const item of listing?.items ?? []) {
      byPage.set(item.source.docId, [...(byPage.get(item.source.docId) ?? []), item]);
    }
    return [...byPage.values()];
  }, [listing]);

  return (
    <section
      id="broken-links"
      className="scroll-mt-20 overflow-hidden rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] shadow-[var(--lg-shadow-xs)]"
    >
      <div className="flex items-center gap-2.5 border-b border-[var(--lg-hairline)] px-5 py-4">
        <Link2Off className="h-4 w-4 shrink-0 text-[var(--lg-text-2)]" />
        <div className="min-w-0 flex-1">
          <h2 className="text-[14px] font-semibold text-[var(--lg-text)]">失效链接</h2>
          <p className="mt-0.5 text-[12px] text-[var(--lg-text-3)]">
            指向不存在或已删除的页面、失效的标题锚点和缺失的附件。只检查你能查看的页面
            {listing && listing.total > 0 ? ` · ${listing.total} 处` : ''}
          </p>
        </div>
        <button type="button" className="lg-btn lg-btn-sm shrink-0" onClick={load}>
          重新检查
        </button>
      </div>
      {listing && !listing.complete && (
        <p className="border-b border-[var(--lg-hairline)] px-5 py-2 text-[12px] text-[var(--lg-text-2)]">
          链接索引还在更新，结果可能不全，稍后再检查一次。
        </p>
      )}
      {error ? (
        <div className="flex items-center justify-center gap-2 px-5 py-6 text-[12px] text-[var(--lg-text-2)]">
          <span>{error}</span>
          <button type="button" className="lg-btn lg-btn-sm" onClick={load}>
            重试
          </button>
        </div>
      ) : !listing ? (
        <p className="px-5 py-6 text-center text-[12px] text-[var(--lg-text-3)]">正在检查…</p>
      ) : groups.length === 0 ? (
        <p className="px-5 py-6 text-center text-[12px] text-[var(--lg-text-3)]">没有发现失效链接。</p>
      ) : (
        <ul className="divide-y divide-[var(--lg-hairline)]">
          {groups.map((links) => {
            const { source } = links[0];
            return (
              <li key={source.docId} className="px-5 py-3 text-[12.5px]">
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                  <div className="min-w-0 flex-1 basis-[200px]">
                    <Link
                      href={source.url}
                      className="block truncate font-medium text-[var(--lg-text)] hover:underline"
                      title={source.title}
                    >
                      {source.title || source.path}
                    </Link>
                    <p className="lg-mono truncate text-[11.5px] text-[var(--lg-text-3)]" title={source.path}>
                      {source.path}
                    </p>
                  </div>
                  {source.editUrl && (
                    <Link href={source.editUrl} className="lg-btn lg-btn-sm shrink-0">
                      <PencilLine className="h-3 w-3" />
                      去修改
                    </Link>
                  )}
                </div>
                <ul className="mt-2 space-y-1.5">
                  {links.map((link, index) => (
                    <li
                      key={`${link.line ?? ''}-${link.href}-${index}`}
                      className="rounded-[10px] bg-[var(--lg-surface-subtle)] px-3 py-2"
                    >
                      <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="lg-chip shrink-0 !text-[11px]">{BROKEN_LINK_REASONS[link.reason]}</span>
                        {link.line !== null && <span className="text-[11.5px] text-[var(--lg-text-3)]">第 {link.line} 行</span>}
                      </p>
                      {link.label && (
                        <p className="mt-1 break-words text-[12px] text-[var(--lg-text-2)]">{link.label}</p>
                      )}
                      <p className="lg-mono mt-0.5 text-[11.5px] text-[var(--lg-text-2)] [overflow-wrap:anywhere]">{link.href}</p>
                    </li>
                  ))}
                </ul>
              </li>
            );
          })}
        </ul>
      )}
      {listing && listing.total > listing.items.length && (
        <p className="border-t border-[var(--lg-hairline)] px-5 py-2 text-[12px] text-[var(--lg-text-3)]">
          只列出前 {listing.items.length} 处，修好后再检查可以看到其余的。
        </p>
      )}
    </section>
  );
}
