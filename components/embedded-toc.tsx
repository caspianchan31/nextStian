'use client';

import { useEffect, useState } from 'react';
import { ChevronDown, TextAlignStart } from 'lucide-react';
import type { TOCItemType } from 'fumadocs-core/toc';
import { AnchorProvider, TOCItem, useActiveAnchor } from 'fumadocs-core/toc';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from 'fumadocs-ui/components/ui/collapsible';
import { useAssetDrawerState } from '@/lib/client/assets';

function TocTitle() {
  return (
    <>
      <span className="sky:hidden">On this page</span>
      <span className="hidden sky:inline">本页内容</span>
    </>
  );
}

function TocLinks({ items, onNavigate }: { items: TOCItemType[]; onNavigate?: () => void }) {
  const active = useActiveAnchor();

  return (
    <div className="relative flex flex-col border-l border-[var(--lg-hairline)]">
      {items.map((item) => {
        const id = item.url.replace(/^#/, '');
        const isCurrent = active ? active === id : items[0]?.url === item.url;
        return (
          <TOCItem
            key={item.url}
            href={item.url}
            onClick={onNavigate}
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
  );
}

/** Embedded On-this-page TOC inside the unified right workspace sheet (Masters 01 & 02). */
export function EmbeddedToc({ toc }: { toc: TOCItemType[] }) {
  const { open: assetsOpen } = useAssetDrawerState();
  const className = assetsOpen ? 'hidden' : 'hidden shrink-0 xl:block xl:w-[216px]';

  /* An empty column keeps the reading width the same on pages without headings. */
  if (toc.length === 0) return <div aria-hidden className={className} />;

  return (
    <AnchorProvider toc={toc}>
      <aside data-sky="toc" aria-label="页面大纲" className={className}>
        <div className="sticky top-[80px] flex flex-col">
          <div className="mb-3 text-[12px] font-semibold tracking-tight text-[var(--lg-text)]">
            <TocTitle />
          </div>
          <TocLinks items={toc} />
        </div>
      </aside>
    </AnchorProvider>
  );
}

/** The top bar's height, so the outline can stick right under it. */
function useTopBarHeight() {
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const bar = document.querySelector<HTMLElement>('[data-top-bar]');
    if (!bar || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setHeight(bar.offsetHeight));
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);
  return height;
}

function CurrentHeading({ items }: { items: TOCItemType[] }) {
  const active = useActiveAnchor();
  const current = items.find((item) => item.url === `#${active}`);
  return current ? <>{current.title}</> : <TocTitle />;
}

/**
 * The same outline for screens without the right column (and while the asset drawer covers it),
 * folded into a bar that stays under the top bar. Built from fumadocs-ui's collapsible because its
 * `TOCPopover` only works inside `DocsLayout`, which this app does not use.
 */
export function TocPopover({ toc }: { toc: TOCItemType[] }) {
  const { open: assetsOpen } = useAssetDrawerState();
  const [open, setOpen] = useState(false);
  const top = useTopBarHeight();

  useEffect(() => {
    if (!open) return;
    const close = (event: KeyboardEvent) => event.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [open]);

  if (toc.length === 0) return null;

  return (
    <AnchorProvider toc={toc}>
      <Collapsible
        open={open}
        onOpenChange={setOpen}
        data-sky="toc-popover"
        role="navigation"
        aria-label="本页大纲"
        style={{ top }}
        className={`not-prose sticky z-10 -mx-1 mb-5 ${assetsOpen ? '' : 'xl:hidden'}`}
      >
        <div
          className={`rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-surface)] transition-shadow ${
            open ? 'shadow-lg' : ''
          }`}
        >
          <CollapsibleTrigger className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-start text-[12.5px] text-[var(--lg-text-2)]">
            <TextAlignStart className="h-3.5 w-3.5 shrink-0 text-[var(--lg-text-3)]" strokeWidth={1.8} />
            <span className="min-w-0 flex-1 truncate">
              {open ? <TocTitle /> : <CurrentHeading items={toc} />}
            </span>
            <ChevronDown
              className={`h-3.5 w-3.5 shrink-0 text-[var(--lg-text-3)] transition-transform ${open ? 'rotate-180' : ''}`}
            />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div data-sky="toc" className="max-h-[50vh] overflow-y-auto px-3 pb-3 pt-1">
              <TocLinks items={toc} onNavigate={() => setOpen(false)} />
            </div>
          </CollapsibleContent>
        </div>
      </Collapsible>
    </AnchorProvider>
  );
}
