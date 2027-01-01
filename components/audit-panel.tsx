'use client';

import { useEffect, useState } from 'react';
import { Download, Search, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import { AUDIT_EVENT_LABELS, auditEventLabel, describeAuditChanges } from '@/lib/audit/labels';
import { fetchSpaceAudit, type AuditEventItem } from '@/lib/client/audit';
import { downloadAuditExport } from '@/lib/client/governance';
import { loadErrorMessage } from '@/lib/client/api';
import { LoadError } from './load-error';

/** Account events go to the site log, so a space's log never has them. */
const TYPE_OPTIONS = Object.entries(AUDIT_EVENT_LABELS).filter(([type]) => !type.startsWith('user.'));

function targetText(event: AuditEventItem, name: (id: string) => string): string {
  if (!event.targetId) return '';
  switch (event.targetType) {
    case 'user':
      return name(event.targetId);
    case 'document':
      return `页面「${name(event.targetId)}」`;
    case 'api_key':
      return `「${name(event.targetId)}」`;
    case 'space':
      return '本空间';
    case 'access_review':
      return '访问复查';
    default:
      return name(event.targetId);
  }
}

export function AuditPanel({ spaceSlug }: { spaceSlug: string }) {
  const [events, setEvents] = useState<AuditEventItem[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [query, setQuery] = useState('');
  const [applied, setApplied] = useState('');
  const [eventType, setEventType] = useState('');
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
    fetchSpaceAudit(spaceSlug, applied, eventType)
      .then((result) => {
        if (!active) return;
        setEvents(result.events);
        setNames(result.names ?? {});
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
  }, [applied, eventType, loadAttempt, spaceSlug]);

  const nameOf = (id: string) => names[id] ?? `已删除的对象（${id.slice(0, 10)}）`;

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
        <form className="flex w-full max-w-full items-center gap-2 sm:w-auto" onSubmit={(event) => { event.preventDefault(); setApplied(query); }}>
          <label className="relative min-w-0 flex-1 sm:flex-none">
            <span className="sr-only">搜索操作记录</span>
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--lg-text-3)]" />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索操作、成员或页面" className="h-8 w-full rounded-[9px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] pl-7 pr-2 text-[12px] text-[var(--lg-text)] outline-none sm:w-[200px]" />
          </label>
          <button type="submit" className="lg-btn lg-btn-sm shrink-0">搜索</button>
        </form>
      </div>
      <div className="flex flex-col gap-2 border-b border-[var(--lg-hairline)] px-5 py-3 text-[12px] text-[var(--lg-text-2)] sm:flex-row sm:flex-wrap sm:items-end">
        <label className="flex flex-col gap-1">
          操作类型
          <select className="lg-input !py-1 text-[12px] sm:!w-auto" value={eventType} onChange={(event) => setEventType(event.target.value)}>
            <option value="">全部类型</option>
            {TYPE_OPTIONS.map(([type, label]) => (
              <option key={type} value={type}>
                {label}
              </option>
            ))}
          </select>
        </label>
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
          {events.map((event) => {
            const target = targetText(event, nameOf);
            const changes = describeAuditChanges(event.eventType, event.metadata, nameOf);
            return (
              <div key={event.id} className="flex flex-col gap-1 px-5 py-3 text-[12.5px] sm:flex-row sm:items-start sm:justify-between sm:gap-3">
                <div className="min-w-0">
                  <div className="break-words text-[var(--lg-text)]">
                    <span className="font-semibold">{event.actorType === 'api_key' ? `Key「${event.actorName}」` : event.actorName}</span>
                    <span className="mx-1 text-[var(--lg-text-2)]">{auditEventLabel(event.eventType)}</span>
                    {target && <span className="font-medium">{target}</span>}
                  </div>
                  {changes.length > 0 && (
                    <ul className="mt-0.5 flex flex-col gap-0.5 text-[11.5px] text-[var(--lg-text-2)]">
                      {changes.map((line, index) => (
                        <li key={index} className="break-words">
                          {line}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
                <time className="shrink-0 text-[11px] text-[var(--lg-text-3)]" dateTime={event.createdAt}>
                  {new Date(event.createdAt).toLocaleString('zh-CN')}
                </time>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
