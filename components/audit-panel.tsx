'use client';

import { useEffect, useState } from 'react';
import { Download, Search, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { fetchSpaceAudit, type AuditEventItem } from '@/lib/client/audit';
import { downloadAuditExport } from '@/lib/client/governance';
import { loadErrorMessage } from '@/lib/client/api';
import { LoadError } from './load-error';

const LABELS: Record<string, string> = {
  'space.created': '创建空间',
  'space.updated': '更新空间',
  'member.added': '添加成员',
  'member.role_changed': '修改成员角色/到期',
  'member.removed': '移除成员',
  'editor.block_saved': '块编辑保存',
  'member.revoked': '组同步撤销成员',
  'page.access_changed': '修改页面权限',
  'page.purged': '彻底删除页面',
  'user.site_role_changed': '修改站点角色',
  'user.access_revoked': '紧急撤销访问',
  'user.disabled': '停用账号',
  'user.enabled': '启用账号',
  'user.removed': '移除账号',
  'user.password_reset': '重置密码',
  'audit.purged': '清理过期审计',
  'user.password_recovered': '账号恢复',
  'key.issued': '创建 Key',
  'key.updated': '修改 Key',
  'key.revoked': '撤销 Key',
  'key.rotated': '轮换 Key',
  'key.transferred': '变更 Key 负责人',
  'access_review.started': '发起访问复查',
  'access_review.completed': '批准访问复查',
  'access_review.cancelled': '取消访问复查',
  'audit.exported': '导出审计',
  'api_key.secret_revealed': '取回 API Key 明文',
};

export function AuditPanel({ spaceSlug }: { spaceSlug: string }) {
  const [events, setEvents] = useState<AuditEventItem[]>([]);
  const [query, setQuery] = useState('');
  const [applied, setApplied] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');
  const [exporting, setExporting] = useState(false);

  async function exportAudit(format: 'json' | 'csv') {
    if (since && until && since > until) {
      toast.error('开始日期不能晚于结束日期');
      return;
    }
    setExporting(true);
    try {
      await downloadAuditExport(spaceSlug, { format, since, until });
    } catch (error) {
      toast.error((error as Error).message || '导出审计失败');
    } finally {
      setExporting(false);
    }
  }

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(null);
    fetchSpaceAudit(spaceSlug, applied)
      .then((result) => {
        if (active) setEvents(result.events);
      })
      .catch((error) => {
        if (active) setLoadError(loadErrorMessage(error));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [applied, loadAttempt, spaceSlug]);

  return (
    <section className="overflow-hidden rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] shadow-[var(--lg-shadow-xs)]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--lg-hairline)] px-5 py-4">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-4 w-4 text-[var(--lg-text-2)]" />
          <div>
            <h2 className="text-[14px] font-semibold text-[var(--lg-text)]">操作记录</h2>
            <p className="mt-0.5 text-[12px] text-[var(--lg-text-3)]">空间设置、成员、权限与 Key 变更</p>
          </div>
        </div>
        <form className="flex max-w-full items-center gap-2" onSubmit={(event) => { event.preventDefault(); setApplied(query); }}>
          <label className="relative min-w-0">
            <span className="sr-only">搜索操作记录</span>
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--lg-text-3)]" />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索操作或成员" className="h-8 w-[180px] max-w-full rounded-[9px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] pl-7 pr-2 text-[12px] outline-none" />
          </label>
          <button type="submit" className="lg-btn lg-btn-sm">搜索</button>
        </form>
      </div>
      <div className="flex flex-col gap-2 border-b border-[var(--lg-hairline)] px-5 py-3 text-[12px] text-[var(--lg-text-2)] sm:flex-row sm:flex-wrap sm:items-end">
        <label className="flex flex-col gap-1">
          起始日期
          <input type="date" className="lg-input !py-1 text-[12px]" value={since} max={until || undefined} onChange={(event) => setSince(event.target.value)} />
        </label>
        <label className="flex flex-col gap-1">
          结束日期
          <input type="date" className="lg-input !py-1 text-[12px]" value={until} min={since || undefined} onChange={(event) => setUntil(event.target.value)} />
        </label>
        <div className="flex gap-2">
          <button type="button" className="lg-btn lg-btn-sm" disabled={exporting} onClick={() => void exportAudit('csv')}>
            <Download className="h-3.5 w-3.5" />导出 CSV
          </button>
          <button type="button" className="lg-btn lg-btn-sm" disabled={exporting} onClick={() => void exportAudit('json')}>
            <Download className="h-3.5 w-3.5" />导出 JSON
          </button>
        </div>
      </div>
      {loading ? <div className="px-5 py-8 text-center text-[12px] text-[var(--lg-text-3)]">正在加载…</div> : loadError ? <LoadError title="没能读取操作记录" message={loadError} onRetry={() => setLoadAttempt((attempt) => attempt + 1)} /> : events.length === 0 ? <div className="px-5 py-8 text-center text-[12px] text-[var(--lg-text-3)]">暂无操作记录</div> : (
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
