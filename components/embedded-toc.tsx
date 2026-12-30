'use client';

import { Fragment } from 'react';
import type { TOCItemType } from 'fumadocs-core/toc';
import { AnchorProvider, TOCItem, useActiveAnchor } from 'fumadocs-core/toc';
import { useAssetDrawerState } from '@/lib/client/assets';

function formatSoftWrapPath(value: string) {
  if (!value.includes('/')) return value;
  const parts = value.split('/');
  return parts.map((part, index) => (
    <Fragment key={`${index}-${part}`}>
      {index > 0 && (
        <>
          /<wbr />
        </>
      )}
      {part}
    </Fragment>
  ));
}

function TocLinks({ items }: { items: TOCItemType[] }) {
  const active = useActiveAnchor();

  if (items.length === 0) return null;

  return (
    <div className="flex flex-col">
      <div className="mb-3 text-[12px] font-semibold tracking-tight text-[var(--lg-text)]">
        <span className="sky:hidden">On this page</span>
        <span className="hidden sky:inline">本页内容</span>
      </div>
      <div className="relative flex flex-col border-l border-[var(--lg-hairline)]">
        {items.map((item) => {
          const id = item.url.replace(/^#/, '');
          const isCurrent = active ? active === id : items[0]?.url === item.url;
          return (
            <TOCItem
              key={item.url}
              href={item.url}
              data-current={isCurrent || undefined}
              className={`-ms-px border-l-2 py-1.5 text-[12.5px] leading-snug transition-colors ${
                item.depth > 2 ? 'ps-6' : 'ps-3.5'
              } ${
                isCurrent
                  ? 'border-[var(--lg-ink)] font-medium text-[var(--lg-text)]'
                  : 'border-transparent text-[var(--lg-text-3)] hover:text-[var(--lg-text-2)]'
              }`}
            >
              {item.title}
            </TOCItem>
          );
        })}
      </div>
    </div>
  );
}

/** Embedded On-this-page TOC + document metadata inside the unified right workspace sheet (Masters 01 & 02). */
export function EmbeddedToc({
  toc,
  meta,
}: {
  toc: TOCItemType[];
  meta: { label: string; value: string }[];
}) {
  const { open: assetsOpen } = useAssetDrawerState();

  return (
    <AnchorProvider toc={toc}>
      <aside
        data-sky="toc"
        aria-label="页面大纲"
        className={assetsOpen ? 'hidden' : 'hidden shrink-0 xl:block xl:w-[216px]'}
      >
        <div className="sticky top-[80px] flex flex-col">
          <TocLinks items={toc} />
          <div className={`${toc.length > 0 ? 'mt-5 border-t border-[var(--lg-hairline)] pt-4' : ''}`}>
            <dl className="flex flex-col gap-2.5 text-[12px]">
              {meta.map(({ label, value }) => (
                <div key={label} className="flex items-baseline justify-between gap-2">
                  <dt className="shrink-0 text-[var(--lg-text-3)]">{label}</dt>
                  <dd
                    title={value}
                    className="lg-mono min-w-0 break-words text-end text-[11.5px] font-medium text-[var(--lg-text-2)]"
                  >
                    {formatSoftWrapPath(value)}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      </aside>
    </AnchorProvider>
  );
}
