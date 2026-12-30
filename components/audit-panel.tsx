'use client';

import { useEffect, useState } from 'react';
import { Search, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { fetchSpaceAudit, type AuditEventItem } from '@/lib/client/audit';

const LABELS: Record<string, string> = {
  'space.created': '创建空间',
  'space.updated': '更新空间',
  'member.role_changed': '修改成员角色',
  'member.removed': '移除成员',
  'editor.block_saved': '块编辑保存',
  'api_key.secret_revealed': '取回 API Key 明文',
};

export function AuditPanel({ spaceSlug }: { spaceSlug: string }) {
  const [events, setEvents] = useState<AuditEventItem[]>([]);
  const [query, setQuery] = useState('');
  const [applied, setApplied] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    fetchSpaceAudit(spaceSlug, applied)
      .then((result) => {
        if (active) setEvents(result.events);
      })
      .catch((error) => toast.error((error as Error).message || '读取操作记录失败'))
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [applied, spaceSlug]);

  return (
    <section className="overflow-hidden rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] shadow-[var(--lg-shadow-xs)]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--lg-hairline)] px-5 py-4">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-4 w-4 text-[var(--lg-text-2)]" />
          <div>
            <h2 className="text-[14px] font-semibold text-[var(--lg-text)]">操作记录</h2>
            <p className="mt-0.5 text-[12px] text-[var(--lg-text-3)]">空间设置和成员变更</p>
          </div>
        </div>
        <form className="flex items-center gap-2" onSubmit={(event) => { event.preventDefault(); setApplied(query); }}>
          <label className="relative">
            <span className="sr-only">搜索操作记录</span>
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--lg-text-3)]" />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索操作或成员" className="h-8 w-[180px] rounded-[9px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] pl-7 pr-2 text-[12px] outline-none" />
          </label>
          <button type="submit" className="lg-btn lg-btn-sm">搜索</button>
        </form>
      </div>
      {loading ? <div className="px-5 py-8 text-center text-[12px] text-[var(--lg-text-3)]">正在加载…</div> : events.length === 0 ? <div className="px-5 py-8 text-center text-[12px] text-[var(--lg-text-3)]">暂无操作记录</div> : (
        <div className="divide-y divide-[var(--lg-hairline)]">
          {events.map((event) => (
            <div key={event.id} className="flex items-center justify-between gap-3 px-5 py-3 text-[12.5px]">
              <div className="min-w-0"><div className="font-medium text-[var(--lg-text)]">{LABELS[event.eventType] ?? event.eventType}</div><div className="truncate text-[11.5px] text-[var(--lg-text-3)]">{event.actorName} · {event.targetType}{event.targetId ? ` · ${event.targetId}` : ''}</div></div>
              <time className="shrink-0 text-[11px] text-[var(--lg-text-3)]">{new Date(event.createdAt).toLocaleString('zh-CN')}</time>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
