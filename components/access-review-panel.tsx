'use client';

import { useCallback, useEffect, useId, useState } from 'react';
import { ClipboardCheck } from 'lucide-react';
import { toast } from 'sonner';
import { formatTime, loadErrorMessage } from '@/lib/client/api';
import {
  approveReview,
  cancelReview,
  fetchReview,
  fetchReviews,
  GRANT_SOURCE_LABELS,
  isExpired,
  saveReviewDecisions,
  startReview,
  type ReviewDecision,
  type ReviewDetail,
  type ReviewItem,
  type ReviewSummary,
} from '@/lib/client/governance';
import { SPACE_ROLE_LABELS } from '@/lib/client/spaces';
import type { SpaceRole } from '@/lib/auth/types';
import { LoadError } from './load-error';
import { PrimaryActionButton } from './ui/liquid-primitives';
import { ModalDialog } from './ui/modal-dialog';

const STATUS_META: Record<ReviewSummary['status'], { label: string; tone?: 'green' | 'amber' }> = {
  open: { label: '进行中', tone: 'amber' },
  completed: { label: '已批准', tone: 'green' },
  cancelled: { label: '已取消' },
};

const OUTCOME_META: Record<NonNullable<ReviewItem['outcome']>, { label: string; tone?: 'green' | 'amber' | 'red' }> = {
  kept: { label: '已保留', tone: 'green' },
  revoked: { label: '已撤销', tone: 'red' },
  changed: { label: '授权已变化，未处理', tone: 'amber' },
  gone: { label: '授权已不存在' },
};

const KIND_LABELS: Record<ReviewItem['kind'], string> = {
  member: '空间成员',
  page_grant: '页面授权',
  api_key: '服务账号（API Key）',
};

const DECISION_LABELS: Record<ReviewDecision, string> = { keep: '保留', revoke: '撤销' };

/** A proposal-mode key may still write some folders or pages directly; say which. */
export function writeModeText(item: Pick<ReviewItem, 'writeMode' | 'directWrite'>): string {
  if (item.writeMode === 'direct') return '直接写入';
  const allowed = item.directWrite ?? [];
  return allowed.length > 0 ? `先提交提案，直写白名单：${allowed.join('、')}` : '先提交提案';
}

type Draft = Record<string, ReviewDecision>;

export function AccessReviewPanel({
  spaceSlug,
  onApproved,
}: {
  spaceSlug: string;
  onApproved: () => Promise<void>;
}) {
  const [reviews, setReviews] = useState<ReviewSummary[]>([]);
  const [review, setReview] = useState<ReviewDetail | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<'approve' | 'cancel' | null>(null);

  const load = useCallback(async () => {
    setReviews(await fetchReviews(spaceSlug));
  }, [spaceSlug]);

  useEffect(() => {
    setReview(null);
    setDraft({});
    setLoading(true);
    setLoadError(null);
    load()
      .catch((error) => setLoadError(loadErrorMessage(error)))
      .finally(() => setLoading(false));
  }, [load, loadAttempt]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (error) {
      toast.error((error as Error).message);
      await load().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }

  const show = (next: ReviewDetail | null) => {
    setReview(next);
    setDraft({});
  };

  const decisionOf = (item: ReviewItem) => draft[item.id] ?? item.decision;
  const items = review?.items ?? [];
  const undecided = items.filter((item) => !decisionOf(item)).length;
  const revokeCount = items.filter((item) => decisionOf(item) === 'revoke').length;
  const dirty = Object.entries(draft).map(([itemId, decision]) => ({ itemId, decision }));
  const hasOpen = reviews.some((item) => item.status === 'open');
  const editable = review?.status === 'open';

  const save = () =>
    run(async () => {
      if (!review) return;
      show(await saveReviewDecisions(spaceSlug, review.id, dirty));
      await load();
      toast.success('复查决定已保存');
    });

  const approve = () =>
    run(async () => {
      if (!review) return;
      if (dirty.length > 0) show(await saveReviewDecisions(spaceSlug, review.id, dirty));
      const result = await approveReview(spaceSlug, review.id);
      show(result);
      setConfirming(null);
      await Promise.all([load(), onApproved()]);
      const changed = result.items.filter((item) => item.outcome === 'changed').length;
      toast.success('访问复查已批准', {
        description: changed > 0 ? `${changed} 项授权在快照后已变化，未处理` : undefined,
      });
    });

  const cancel = () =>
    run(async () => {
      if (!review) return;
      await cancelReview(spaceSlug, review.id);
      show(null);
      setConfirming(null);
      await load();
      toast.success('访问复查已取消');
    });

  return (
    <section className="overflow-hidden rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] shadow-[var(--lg-shadow-xs)]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--lg-hairline)] px-5 py-4">
        <div className="flex items-center gap-2.5">
          <ClipboardCheck className="h-4 w-4 shrink-0 text-[var(--lg-text-2)]" />
          <div>
            <h2 className="text-[14px] font-semibold text-[var(--lg-text)]">访问复查</h2>
            <p className="mt-0.5 text-[12px] text-[var(--lg-text-3)]">对当前成员、页面授权和服务账号逐项确认</p>
          </div>
        </div>
        <button
          type="button"
          className="lg-btn lg-btn-sm"
          disabled={busy || loading || loadError !== null || hasOpen}
          title={hasOpen ? '已有进行中的复查' : undefined}
          onClick={() =>
            void run(async () => {
              show(await startReview(spaceSlug));
              await load();
            })
          }
        >
          发起访问复查
        </button>
      </div>

      {loading ? (
        <div className="px-5 py-8 text-center text-[12px] text-[var(--lg-text-3)]">正在加载…</div>
      ) : loadError ? (
        <LoadError title="没能读取访问复查记录" message={loadError} onRetry={() => setLoadAttempt((attempt) => attempt + 1)} />
      ) : reviews.length === 0 ? (
        <div className="px-5 py-8 text-center text-[12px] text-[var(--lg-text-3)]">还没有发起过访问复查</div>
      ) : (
        <ul className="max-h-60 divide-y divide-[var(--lg-hairline)] overflow-y-auto">
          {reviews.map((entry) => (
            <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 text-[12.5px]">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-[var(--lg-text)]">
                  <span className="lg-chip !text-[10.5px]" data-tone={STATUS_META[entry.status].tone}>
                    {STATUS_META[entry.status].label}
                  </span>
                  <span className="font-medium">{formatTime(entry.createdAt)}</span>
                </div>
                <div className="mt-0.5 text-[11.5px] text-[var(--lg-text-3)]">
                  {entry.createdByName} 发起 · {entry.itemCount} 项
                  {entry.status === 'open' ? ` · ${entry.pendingCount} 项未决定` : ''}
                  {entry.status === 'completed' && entry.completedByName
                    ? ` · ${entry.completedByName} 于 ${entry.completedAt ? formatTime(entry.completedAt) : ''} 批准`
                    : ''}
                </div>
              </div>
              <button
                type="button"
                className="lg-btn lg-btn-sm"
                disabled={busy}
                aria-expanded={review?.id === entry.id}
                onClick={() =>
                  review?.id === entry.id
                    ? show(null)
                    : void run(async () => show(await fetchReview(spaceSlug, entry.id)))
                }
              >
                {review?.id === entry.id ? '收起' : entry.status === 'open' ? '继续复查' : '查看'}
              </button>
            </li>
          ))}
        </ul>
      )}

      {review && (
        <div className="border-t border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-4 py-4 sm:px-5">
          {items.length === 0 && (
            <p className="mb-3 text-[12px] text-[var(--lg-text-3)]">本次快照没有需要复查的授权。</p>
          )}
          {(Object.keys(KIND_LABELS) as ReviewItem['kind'][]).map((kind) => {
            const group = items.filter((item) => item.kind === kind);
            if (group.length === 0) return null;
            return (
              <div key={kind} className="mb-4">
                <h3 className="mb-2 text-[12px] font-semibold text-[var(--lg-text)]">
                  {KIND_LABELS[kind]} · {group.length}
                </h3>
                <ul className="divide-y divide-[var(--lg-hairline)] rounded-[12px] border border-[var(--lg-border)] bg-[var(--lg-sheet)]">
                  {group.map((item) => (
                    <ReviewRow
                      key={item.id}
                      item={item}
                      decision={decisionOf(item)}
                      editable={editable}
                      disabled={busy}
                      onDecide={(decision) => setDraft((current) => ({ ...current, [item.id]: decision }))}
                    />
                  ))}
                </ul>
              </div>
            );
          })}

          {editable && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <span className="me-auto text-[12px] text-[var(--lg-text-3)]">
                {undecided > 0 ? `${undecided} 项未决定` : `全部已决定，将撤销 ${revokeCount} 项`}
              </span>
              <button type="button" className="lg-btn lg-btn-sm" disabled={busy} onClick={() => setConfirming('cancel')}>
                取消复查
              </button>
              <button
                type="button"
                className="lg-btn lg-btn-sm"
                disabled={busy || undecided === 0}
                onClick={() =>
                  setDraft((current) => ({
                    ...current,
                    ...Object.fromEntries(
                      items.filter((item) => !decisionOf(item)).map((item) => [item.id, 'keep' as const]),
                    ),
                  }))
                }
              >
                其余全部保留
              </button>
              <button
                type="button"
                className="lg-btn lg-btn-sm"
                disabled={busy || dirty.length === 0}
                onClick={() => void save()}
              >
                保存决定
              </button>
              <PrimaryActionButton
                className="lg-btn-sm"
                disabled={busy || undecided > 0}
                onClick={() => setConfirming('approve')}
              >
                批准复查
              </PrimaryActionButton>
            </div>
          )}
        </div>
      )}

      {confirming && (
        <ReviewConfirmDialog
          title={confirming === 'approve' ? '批准访问复查？' : '取消这次访问复查？'}
          description={
            confirming === 'approve'
              ? `批准后立即撤销 ${revokeCount} 项授权，不可撤回。快照后已变化的授权不会处理。组同步成员下次登录时若仍在组内会重新添加。`
              : '已做的决定不会执行，现有授权保持不变。'
          }
          confirmLabel={confirming === 'approve' ? '批准并执行' : '确认取消复查'}
          busy={busy}
          onClose={() => setConfirming(null)}
          onConfirm={() => void (confirming === 'approve' ? approve() : cancel())}
        />
      )}
    </section>
  );
}

function ReviewRow({
  item,
  decision,
  editable,
  disabled,
  onDecide,
}: {
  item: ReviewItem;
  decision: ReviewDecision | null;
  editable: boolean;
  disabled: boolean;
  onDecide: (decision: ReviewDecision) => void;
}) {
  const details = [
    `角色 ${item.kind === 'member' ? (SPACE_ROLE_LABELS[item.role as SpaceRole] ?? item.role) : item.role}`,
    item.source ? GRANT_SOURCE_LABELS[item.source] : null,
    item.expiresAt ? `${isExpired(item.expiresAt) ? '已过期' : '到期'} ${formatTime(item.expiresAt)}` : '长期有效',
    item.kind === 'api_key' ? `负责人 ${item.ownerName ?? '未知'}` : null,
    item.kind === 'api_key' && item.writeMode ? writeModeText(item) : null,
    item.kind === 'api_key' ? (item.lastUsedAt ? `最近使用 ${formatTime(item.lastUsedAt)}` : '从未使用') : null,
  ].filter(Boolean);

  return (
    <li className="flex flex-col gap-2 px-3.5 py-3 text-[12.5px] sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 break-words">
        <div className="font-medium text-[var(--lg-text)]">
          {item.subjectName}
          {item.pageTitle ? <span className="font-normal text-[var(--lg-text-2)]"> · 页面「{item.pageTitle}」</span> : null}
        </div>
        <div className="mt-0.5 text-[11.5px] text-[var(--lg-text-3)]">{details.join(' · ')}</div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {editable ? (
          (['keep', 'revoke'] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={decision === option}
              aria-label={`${DECISION_LABELS[option]} ${item.subjectName}${item.pageTitle ? `（${item.pageTitle}）` : ''}`}
              disabled={disabled}
              onClick={() => onDecide(option)}
              className={`lg-btn lg-btn-sm ${
                decision === option
                  ? option === 'revoke'
                    ? '!border-[var(--lg-red)] !bg-[var(--lg-red-soft)] !text-[var(--lg-red)] font-semibold'
                    : '!border-[var(--lg-ink)] !bg-[var(--lg-accent-soft)] font-semibold'
                  : ''
              }`}
            >
              {option === 'revoke' && item.kind === 'api_key' ? '从本空间移除' : DECISION_LABELS[option]}
            </button>
          ))
        ) : item.outcome ? (
          <span className="lg-chip !text-[10.5px]" data-tone={OUTCOME_META[item.outcome].tone}>
            {OUTCOME_META[item.outcome].label}
          </span>
        ) : (
          <span className="lg-chip !text-[10.5px]">{decision ? `${DECISION_LABELS[decision]}（未执行）` : '未决定'}</span>
        )}
      </div>
    </li>
  );
}

function ReviewConfirmDialog({
  title,
  description,
  confirmLabel,
  busy,
  onClose,
  onConfirm,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  return (
    <ModalDialog
      role="alertdialog"
      labelledBy={titleId}
      describedBy={descriptionId}
      className="max-w-[420px]"
      busy={busy}
      onClose={onClose}
      onSubmit={onConfirm}
    >
      <h2 id={titleId} className="text-[16px] font-semibold text-[var(--lg-text)]">
        {title}
      </h2>
      <p id={descriptionId} className="mt-2 text-[13px] leading-relaxed text-[var(--lg-text-2)]">
        {description}
      </p>
      <div className="mt-5 flex justify-end gap-2.5">
        <button type="button" className="lg-btn" disabled={busy} onClick={onClose} data-autofocus>
          返回
        </button>
        <button type="submit" className="lg-btn-destructive !h-[34px] !px-3.5" data-confirming="true" disabled={busy}>
          {busy ? '处理中…' : confirmLabel}
        </button>
      </div>
    </ModalDialog>
  );
}
