import Link from 'next/link';
import { CornerDownRight } from 'lucide-react';
import type { BacklinkListing } from '@/lib/docs/links';

/** Pages the reader can open that link to the current page. Nothing is shown when there are none. */
export function Backlinks({ listing, spaceSlug }: { listing: BacklinkListing; spaceSlug: string }) {
  if (listing.pages.length === 0 && listing.complete) return null;
  const count = listing.pages.length + listing.more;
  return (
    <section data-sky="backlinks" aria-labelledby="backlinks-title" className="mt-10 border-t border-[var(--lg-hairline)] pt-5">
      <h2
        id="backlinks-title"
        className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--lg-text)]"
      >
        <CornerDownRight className="h-3.5 w-3.5 text-[var(--lg-text-3)]" />
        链接到本页的页面
        {count > 0 && <span className="font-normal text-[var(--lg-text-3)]">{count}</span>}
      </h2>
      {!listing.complete && (
        <p className="mt-1 text-[12px] text-[var(--lg-text-3)]">链接索引还在更新，列表可能不全。</p>
      )}
      {listing.pages.length > 0 && (
        <ul className="mt-3 grid gap-2 sm:grid-cols-2">
          {listing.pages.map((page) => {
            const trail = [...(page.spaceSlug === spaceSlug ? [] : [page.spaceName]), ...page.breadcrumbs];
            return (
              <li key={page.docId} className="min-w-0">
                <Link
                  href={page.url}
                  className="flex min-w-0 flex-col rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3 py-2 transition-colors hover:border-[var(--lg-border-strong)] hover:text-[var(--lg-text)]"
                >
                  <span className="truncate text-[13px] font-medium text-[var(--lg-text)]">{page.title}</span>
                  {trail.length > 0 && (
                    <span className="truncate text-[11.5px] text-[var(--lg-text-3)]">{trail.join(' / ')}</span>
                  )}
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      {listing.more > 0 && (
        <p className="mt-2 text-[12px] text-[var(--lg-text-3)]">还有 {listing.more} 个页面链接到这里，未全部列出。</p>
      )}
    </section>
  );
}
