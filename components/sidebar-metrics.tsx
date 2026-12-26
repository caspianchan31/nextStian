'use client';

import Link from 'next/link';
import NumberFlow from '@number-flow/react';
import { DEFAULT_SPACE_SLUG } from '@/lib/client/spaces';
import { useStats } from '@/lib/client/stats';

export function SidebarMetrics({ spaceSlug = DEFAULT_SPACE_SLUG }: { spaceSlug?: string }) {
  const stats = useStats(spaceSlug);
  const pendingProposals = stats?.pendingProposals ?? 0;
  const proposalsHref =
    spaceSlug && spaceSlug !== DEFAULT_SPACE_SLUG
      ? `/proposals?space=${encodeURIComponent(spaceSlug)}`
      : '/proposals';

  return (
    <div className="rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] p-3.5 shadow-[var(--lg-shadow-xs)]">
      <div className="mb-3 flex items-center justify-between gap-2 border-b border-[var(--lg-hairline)] pb-2.5">
        <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold tracking-tight text-[var(--lg-text)]">
          <span className="lg-status-dot !h-1.5 !w-1.5" />
          MCP 实时状态 · 在线
        </span>
        {spaceSlug && spaceSlug !== DEFAULT_SPACE_SLUG && (
          <span className="lg-mono max-w-[74px] truncate text-[10.5px] text-[var(--lg-text-3)]">
            {spaceSlug}
          </span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-x-3 gap-y-3">
        <div className="flex flex-col">
          <NumberFlow
            value={stats?.tools ?? 0}
            className="text-[19px] font-bold leading-none tracking-[-0.03em] text-[var(--lg-text)] tabular-nums"
          />
          <span className="mt-1 text-[11px] text-[var(--lg-text-3)]">开放 Tools</span>
        </div>

        <Link
          href={proposalsHref}
          className="group -m-1.5 flex flex-col rounded-[9px] p-1.5 transition-colors hover:bg-[var(--lg-accent-soft)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--lg-focus-ring)]"
        >
          <span className="inline-flex items-center gap-1.5">
            <NumberFlow
              value={pendingProposals}
              className="text-[19px] font-bold leading-none tracking-[-0.03em] text-[var(--lg-text)] tabular-nums"
            />
            {pendingProposals > 0 && (
              <span
                aria-hidden
                className="h-1.5 w-1.5 rounded-full bg-[var(--lg-amber-dot)]"
              />
            )}
          </span>
          <span className="mt-1 text-[11px] text-[var(--lg-text-3)] transition-colors group-hover:text-[var(--lg-text-2)]">
            待审 Proposal
          </span>
        </Link>

        <div className="flex flex-col">
          <NumberFlow
            value={stats?.keys ?? 0}
            className="text-[19px] font-bold leading-none tracking-[-0.03em] text-[var(--lg-text)] tabular-nums"
          />
          <span className="mt-1 text-[11px] text-[var(--lg-text-3)]">活跃 Keys</span>
        </div>

        <div className="flex flex-col">
          <NumberFlow
            value={stats?.revisions ?? 0}
            className="text-[19px] font-bold leading-none tracking-[-0.03em] text-[var(--lg-text)] tabular-nums"
          />
          <span className="mt-1 text-[11px] text-[var(--lg-text-3)]">版本快照</span>
        </div>
      </div>
    </div>
  );
}
