'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { MessageSquare } from 'lucide-react';
import { toast } from 'sonner';
import { formatTime } from '@/lib/client/api';
import {
  collabErrorMessage,
  downloadCollaborationExport,
  fetchCollaborationSettings,
  purgeCollaboration,
  saveRetention,
} from '@/lib/client/collab';
import { RETENTION_MAX_DAYS, RETENTION_MIN_DAYS, type CollaborationSettings } from '@/lib/collab/types';
import { PrimaryActionButton } from '../ui/liquid-primitives';
import { ModalDialog } from '../ui/modal-dialog';

export function CollaborationSettingsPanel({ spaceSlug }: { spaceSlug: string }) {
  const [settings, setSettings] = useState<CollaborationSettings | null>(null);
  const [limited, setLimited] = useState(false);
  const [days, setDays] = useState('365');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'save' | 'purge' | 'export' | null>(null);
  const [confirming, setConfirming] = useState(false);

  function apply(next: CollaborationSettings) {
    setSettings(next);
    setLimited(next.retentionDays !== null);
    if (next.retentionDays !== null) setDays(String(next.retentionDays));
  }

  useEffect(() => {
    let active = true;
    setSettings(null);
    setError(null);
    fetchCollaborationSettings(spaceSlug)
      .then((result) => {
        if (active) apply(result);
      })
      .catch((err) => {
        if (active) setError(collabErrorMessage(err));
      });
    return () => {
      active = false;
    };
  }, [spaceSlug]);

  async function run(kind: 'save' | 'purge' | 'export', task: () => Promise<void>, failure: string) {
    setBusy(kind);
    try {
      await task();
    } catch (err) {
      toast.error(failure, { description: collabErrorMessage(err) });
    } finally {
      setBusy(null);
      setConfirming(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    const value = limited ? Number(days) : null;
    if (value !== null && !(Number.isInteger(value) && value >= RETENTION_MIN_DAYS && value <= RETENTION_MAX_DAYS)) {
      toast.error(`保留天数需为 ${RETENTION_MIN_DAYS} 到 ${RETENTION_MAX_DAYS} 之间的整数`);
      return;
    }
    void run('save', async () => {
      apply(await saveRetention(spaceSlug, value));
      toast.success('保留设置已保存');
    }, '保存失败');
  }

  return (
    <section className="overflow-hidden rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] shadow-[var(--lg-shadow-xs)]">
      <div className="flex items-center gap-2.5 border-b border-[var(--lg-hairline)] px-5 py-4">
        <MessageSquare className="h-4 w-4 shrink-0 text-[var(--lg-text-2)]" />
        <div>
          <h2 className="text-[14px] font-semibold text-[var(--lg-text)]">评论与评审记录</h2>
          <p className="mt-0.5 text-[12px] text-[var(--lg-text-3)]">保留期限、清理和导出</p>
        </div>
      </div>
      {!settings ? (
        <p className="px-5 py-8 text-center text-[12px] text-[var(--lg-text-3)]">{error ?? '正在加载…'}</p>
      ) : (
        <div className="flex flex-col gap-3 px-5 py-4 text-[12.5px] text-[var(--lg-text-2)]">
          <form noValidate onSubmit={save} className="flex flex-wrap items-center gap-2">
            <select
              aria-label="保留期限"
              className="lg-input !w-auto max-sm:!text-[16px]"
              value={limited ? 'days' : 'forever'}
              onChange={(event) => setLimited(event.target.value === 'days')}
            >
              <option value="forever">永久保留</option>
              <option value="days">按天数保留</option>
            </select>
            {limited && (
              <label className="flex items-center gap-1.5">
                <input
                  type="number"
                  inputMode="numeric"
                  aria-label="保留天数"
                  className="lg-input !w-24 max-sm:!text-[16px]"
                  min={RETENTION_MIN_DAYS}
                  max={RETENTION_MAX_DAYS}
                  value={days}
                  onChange={(event) => setDays(event.target.value)}
                />
                天
              </label>
            )}
            <PrimaryActionButton type="submit" loading={busy === 'save'} disabled={busy !== null}>
              保存
            </PrimaryActionButton>
          </form>
          <p className="text-[11.5px] leading-relaxed text-[var(--lg-text-3)]">
            超过期限的已解决评审串、已关闭评审包、评审事件和通知会被清理，删除后无法恢复。未解决的评审串一直保留。
            {settings.updatedByName && settings.updatedAt && ` 上次由 ${settings.updatedByName} 于 ${formatTime(settings.updatedAt)} 修改。`}
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="lg-btn"
              disabled={busy !== null || settings.retentionDays === null}
              title={settings.retentionDays === null ? '当前永久保留，无可清理内容' : undefined}
              onClick={() => setConfirming(true)}
            >
              立即清理
            </button>
            <button
              type="button"
              className="lg-btn"
              disabled={busy !== null}
              onClick={() => void run('export', () => downloadCollaborationExport(spaceSlug), '导出失败')}
            >
              {busy === 'export' ? '正在导出…' : '导出记录（JSON）'}
            </button>
          </div>
        </div>
      )}
      {confirming && settings?.retentionDays != null && (
        <ModalDialog
          role="alertdialog"
          labelledBy="purge-collab-title"
          describedBy="purge-collab-body"
          className="max-w-[420px]"
          busy={busy === 'purge'}
          onClose={() => setConfirming(false)}
          onSubmit={() =>
            void run('purge', async () => {
              const result = await purgeCollaboration(spaceSlug);
              toast.success('清理完成', {
                description: `评审串 ${result.threads}，评审包 ${result.bundles}，事件 ${result.events}，通知 ${result.notifications}`,
              });
            }, '清理失败')
          }
        >
          <h2 id="purge-collab-title" className="text-[16px] font-semibold text-[var(--lg-text)]">
            清理过期记录
          </h2>
          <p id="purge-collab-body" className="mt-2 rounded-[10px] bg-[var(--lg-red-soft)] px-3 py-2.5 text-[12.5px] text-[var(--lg-red)]">
            将永久删除超过 {settings.retentionDays} 天的已解决评审串、已关闭评审包、评审事件和通知。需要留档请先导出。
          </p>
          <div className="mt-5 flex justify-end gap-2.5">
            <button type="button" className="lg-btn" onClick={() => setConfirming(false)} disabled={busy === 'purge'} data-autofocus>
              取消
            </button>
            <PrimaryActionButton type="submit" loading={busy === 'purge'} className="!bg-[var(--lg-red)] !bg-none !text-white">
              确认清理
            </PrimaryActionButton>
          </div>
        </ModalDialog>
      )}
    </section>
  );
}
