'use client';

import NumberFlow from '@number-flow/react';
import { DEFAULT_SPACE_SLUG } from '@/lib/client/spaces';
import { useStats } from '@/lib/client/stats';

export function SidebarMetrics({ spaceSlug = DEFAULT_SPACE_SLUG }: { spaceSlug?: string }) {
  const stats = useStats(spaceSlug);
  const items = [
    { label: '开放 Tools', value: stats?.tools ?? 0 },
    { label: 'Agent 调用', value: stats?.calls ?? 0 },
    { label: '活跃 Keys', value: stats?.keys ?? 0 },
    { label: '版本快照', value: stats?.revisions ?? 0 },
  ];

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
        {items.map(({ label, value }) => (
          <div key={label} className="flex flex-col">
            <NumberFlow
              value={value}
              className="text-[19px] font-bold leading-none tracking-[-0.03em] text-[var(--lg-text)] tabular-nums"
            />
            <span className="mt-1 text-[11px] text-[var(--lg-text-3)]">{label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
