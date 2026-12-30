'use client';

import { useCallback, useEffect, useState } from 'react';
import { DatabaseZap } from 'lucide-react';
import { toast } from 'sonner';
import { isAdminRole, type UserRole } from '@/lib/auth/types';
import { api } from '@/lib/client/api';
import type { SearchIndexHealth } from '@/lib/search/indexer';

const STATUS = {
  ready: { label: '就绪', tone: 'green' },
  rebuilding: { label: '重建中', tone: 'amber' },
  incomplete: { label: '待更新', tone: 'amber' },
} as const;
const POLL_MS = 3_000;

/** Site-wide search index health, for the administrators `/api/search/status` accepts. */
export function SearchIndexPanel({ siteRole }: { siteRole: UserRole }) {
  return isAdminRole(siteRole) ? <SearchIndexHealthCard /> : null;
}

function SearchIndexHealthCard() {
  const [health, setHealth] = useState<SearchIndexHealth | null>(null);
  const [failed, setFailed] = useState(false);
  const [starting, setStarting] = useState(false);

  const load = useCallback(async () => {
    try {
      setHealth(await api<SearchIndexHealth>('/api/search/status'));
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (health?.status !== 'rebuilding') return;
    const timer = setTimeout(() => void load(), POLL_MS);
    return () => clearTimeout(timer);
  }, [health, load]);

  async function rebuild() {
    setStarting(true);
    try {
      await api('/api/search/status?force=1', 'POST');
      toast.success('已开始重建索引');
      await load();
    } catch (error) {
      toast.error((error as Error).message || '重建索引失败');
    } finally {
      setStarting(false);
    }
  }

  const counts = health && [
    { label: '已索引 / 总数', value: `${health.indexed} / ${health.total}` },
    { label: '未索引', value: health.spaces.reduce((sum, space) => sum + space.missing, 0) },
    { label: '过期', value: health.spaces.reduce((sum, space) => sum + space.outdated, 0) },
  ];
  const rebuilding = health?.status === 'rebuilding';

  return (
    <section
      aria-labelledby="search-index-title"
      className="overflow-hidden rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] shadow-[var(--lg-shadow-xs)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--lg-hairline)] px-5 py-4">
        <div className="flex items-center gap-2.5">
          <DatabaseZap className="h-4 w-4 text-[var(--lg-text-2)]" />
          <div>
            <div className="flex items-center gap-2">
              <h2 id="search-index-title" className="text-[14px] font-semibold text-[var(--lg-text)]">
                搜索索引
              </h2>
              {health && (
                <span className="lg-chip !px-1.5 !py-0 !text-[10px]" data-tone={STATUS[health.status].tone}>
                  {STATUS[health.status].label}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[12px] text-[var(--lg-text-3)]">全站所有空间，重建期间可继续搜索</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" className="lg-btn lg-btn-sm" onClick={() => void load()}>
            刷新
          </button>
          <button
            type="button"
            className="lg-btn lg-btn-sm"
            disabled={!health || rebuilding || starting}
            onClick={() => void rebuild()}
          >
            重建索引
          </button>
        </div>
      </div>
      {failed && <p className="px-5 pt-3 text-[12px] text-[var(--lg-red)]">读取索引状态失败，请点“刷新”重试。</p>}
      {counts ? (
        <dl aria-live="polite" className="grid grid-cols-3 gap-3 px-5 py-4">
          {counts.map((item) => (
            <div key={item.label} className="min-w-0">
              <dt className="text-[11.5px] text-[var(--lg-text-3)]">{item.label}</dt>
              <dd className="mt-1 break-words text-[15px] font-semibold text-[var(--lg-text)]">{item.value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        !failed && <p className="px-5 py-8 text-center text-[12px] text-[var(--lg-text-3)]">正在加载…</p>
      )}
    </section>
  );
}
