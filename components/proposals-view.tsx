'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTheme } from 'fumadocs-ui/provider/base';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Columns2,
  FileDiff,
  GitPullRequestDraft,
  RefreshCw,
  Rows2,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import type { ProposalStatus } from '@/lib/auth/types';
import { ApiError, formatTime, loadErrorMessage } from '@/lib/client/api';
import {
  PROPOSAL_ACTION_LABELS,
  approveProposal,
  fetchProposal,
  fetchProposals,
  formatRelativeTime,
  outdatedProposalText,
  rejectProposal,
  type ProposalCounts,
  type ProposalDetail,
  type ProposalStatusFilter,
  type ProposalSummary,
} from '@/lib/client/proposals';
import { useSessionState } from '@/lib/client/session';
import {
  DEFAULT_SPACE_SLUG,
  fetchSpaces,
  setRememberedSpace,
  useRememberedSpace,
  type SpaceNavItem,
} from '@/lib/client/spaces';
import { refreshStats } from '@/lib/client/stats';
import { SKY_THEME } from '@/lib/client/theme';
import { ConflictDialog } from './collab/conflict-dialog';
import { DiffViewer, type DiffViewMode } from './diff-viewer';
import { LoadError } from './load-error';
import { BulkApprove } from './proposals-bulk-approve';
import { PrimaryActionButton, SegmentedControl } from './ui/liquid-primitives';

const EMPTY_COUNTS: ProposalCounts = {
  all: 0,
  pending: 0,
  stale: 0,
  approved: 0,
  rejected: 0,
  outdated: 0,
};

const FILTER_OPTIONS: { id: ProposalStatusFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'pending', label: '待审核' },
  { id: 'stale', label: '已过期' },
  { id: 'approved', label: '已合并' },
  { id: 'rejected', label: '已驳回' },
];

/** A pending proposal whose page moved on can no longer merge, so the list files it with the stale ones. */
const isOutdatedPending = (item: ProposalSummary) => item.status === 'pending' && Boolean(item.outdated);

/** Counts as the filters show them: outdated pending proposals move from 待审核 to 已过期. */
export function visibleProposalCounts(counts: ProposalCounts): Record<ProposalStatusFilter, number> {
  const outdated = Math.min(counts.outdated ?? 0, counts.pending);
  return { ...counts, pending: counts.pending - outdated, stale: counts.stale + outdated };
}

/** The server filters by stored status, which still says pending for outdated proposals. */
export function matchesProposalFilter(item: ProposalSummary, filter: ProposalStatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'pending') return item.status === 'pending' && !item.outdated;
  if (filter === 'stale') return item.status === 'stale' || isOutdatedPending(item);
  return item.status === filter;
}

const STATUS_BADGE_META: Record<
  ProposalStatus,
  { label: string; className: string }
> = {
  pending: {
    label: '待审核',
    className:
      'bg-[#FEF9C3]/80 text-[#A16207] border-[#CA8A04]/20 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-400/20',
  },
  stale: {
    label: '已过期',
    className:
      'bg-[#FFEDD5]/85 text-[#C2410C] border-[#EA580C]/20 dark:bg-orange-500/15 dark:text-orange-300 dark:border-orange-400/20',
  },
  approved: {
    label: '已合并',
    className:
      'bg-[#ECFDF5] text-[#15803D] border-[#15803D]/18 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-400/20',
  },
  rejected: {
    label: '已驳回',
    className:
      'bg-[#FEF2F2] text-[#B91C1C] border-[#DC2626]/18 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-400/20',
  },
};

const STATUS_SORT_PRIORITY: Record<ProposalStatus, number> = {
  pending: 0,
  stale: 1,
  approved: 2,
  rejected: 3,
};

function sortProposalsByPriority(items: ProposalSummary[]): ProposalSummary[] {
  const priority = (item: ProposalSummary) => (isOutdatedPending(item) ? 0.5 : STATUS_SORT_PRIORITY[item.status]);
  return [...items].sort((a, b) => {
    const priorityDiff = priority(a) - priority(b);
    if (priorityDiff !== 0) return priorityDiff;
    const bTime = Date.parse(b.createdAt) || 0;
    const aTime = Date.parse(a.createdAt) || 0;
    return bTime - aTime;
  });
}

function shortProposalId(id: string): string {
  const clean = id.replace(/^prop_/, '');
  return clean.slice(0, 8);
}

export function isProposalTargetDeleted(detail: ProposalDetail): boolean {
  return (
    detail.status === 'pending' &&
    detail.action !== 'create' &&
    detail.currentVersion === null
  );
}

export function isProposalVersionMismatch(detail: ProposalDetail): boolean {
  if (detail.status !== 'pending') {
    return false;
  }
  if (detail.action === 'create') {
    return detail.currentVersion !== null;
  }
  if (detail.currentVersion === null) {
    return true;
  }
  if (typeof detail.rebasedContent === 'string') {
    return false;
  }
  return (
    detail.baseVersion !== null &&
    detail.baseVersion !== detail.currentVersion
  );
}

/** What approving writes: the proposed section put into the live page when only other parts moved on. */
export function getProposalDiffProposed(detail: ProposalDetail): string {
  return detail.status === 'pending' && typeof detail.rebasedContent === 'string'
    ? detail.rebasedContent
    : detail.proposedContent;
}

export function getProposalDiffOriginal(detail: ProposalDetail): string {
  if (detail.status === 'approved' || detail.status === 'rejected') {
    return detail.baseContent ?? '';
  }
  if (detail.action === 'create') {
    return '';
  }
  return detail.currentContent ?? detail.baseContent ?? '';
}

export function ProposalsView({
  initialSpaces = [],
  initialSpaceSlug,
}: {
  initialSpaces?: SpaceNavItem[];
  initialSpaceSlug?: string;
}) {
  const router = useRouter();
  const session = useSessionState();
  const rememberedSpace = useRememberedSpace();

  const [spaces, setSpaces] = useState<SpaceNavItem[]>(initialSpaces);
  const [spaceSlug, setSpaceSlug] = useState<string>(
    initialSpaceSlug?.trim().toLowerCase() || rememberedSpace || DEFAULT_SPACE_SLUG,
  );
  const [statusFilter, setStatusFilter] = useState<ProposalStatusFilter>('all');
  const [proposals, setProposals] = useState<ProposalSummary[]>([]);
  const [counts, setCounts] = useState<ProposalCounts>(EMPTY_COUNTS);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ProposalDetail | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailRevision, setDetailRevision] = useState(0);
  const [diffMode, setDiffMode] = useState<DiffViewMode>('split');
  const { resolvedTheme } = useTheme();
  const sky = resolvedTheme === SKY_THEME;
  useEffect(() => {
    setDiffMode(sky ? 'unified' : 'split');
  }, [sky]);
  const [reviewNote, setReviewNote] = useState('');
  const [actionBusy, setActionBusy] = useState<'approve' | 'reject' | null>(null);
  const [conflict, setConflict] = useState<{ documentId: string; baseVersion: number } | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);

  useEffect(() => {
    if (initialSpaceSlug) {
      const normalized = initialSpaceSlug.trim().toLowerCase();
      if (normalized) {
        setSpaceSlug(normalized);
        setRememberedSpace(normalized);
      }
      return;
    }
    if (typeof window !== 'undefined') {
      const param = new URLSearchParams(window.location.search).get('space')?.trim().toLowerCase();
      if (param) {
        setSpaceSlug(param);
        setRememberedSpace(param);
      }
    }
  }, [initialSpaceSlug]);

  useEffect(() => {
    let active = true;
    fetchSpaces()
      .then((list) => {
        if (!active || !Array.isArray(list) || list.length === 0) return;
        setSpaces(
          list.map((s) => ({
            id: s.id,
            slug: s.slug,
            name: s.name,
            description: s.description,
            visibility: s.visibility,
            allowMcpWrite: s.allowMcpWrite,
            myRole: s.myRole,
            canManage: s.canManage,
          })),
        );
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const activeSpaceInfo = useMemo(
    () => spaces.find((item) => item.slug === spaceSlug) ?? null,
    [spaces, spaceSlug],
  );

  const canReviewActiveSpace = useMemo(() => {
    const user = session?.user;
    if (!user) return false;
    if (user.role === 'owner') return true;
    const role = activeSpaceInfo?.myRole;
    if (!role) return false;
    return role === 'owner' || role === 'admin' || role === 'editor';
  }, [activeSpaceInfo?.myRole, session?.user]);

  const loadList = useCallback(
    async (keepSelection = true) => {
      setListLoading(true);
      setListError(null);
      try {
        const res = await fetchProposals({ space: spaceSlug, status: statusFilter === 'stale' ? 'all' : statusFilter });
        const sorted = sortProposalsByPriority(res.proposals.filter((item) => matchesProposalFilter(item, statusFilter)));
        setProposals(sorted);
        setCounts(res.counts);
        setSelectedId((prev) => {
          if (keepSelection && prev && sorted.some((p) => p.id === prev)) {
            return prev;
          }
          return sorted[0]?.id ?? null;
        });
      } catch (error) {
        const msg = (error as Error).message || '加载提案队列失败';
        setListError(msg);
        setProposals([]);
        setCounts(EMPTY_COUNTS);
        setSelectedId(null);
        setDetail(null);
      } finally {
        setListLoading(false);
      }
    },
    [spaceSlug, statusFilter],
  );

  useEffect(() => {
    void loadList(false);
  }, [loadList]);

  useEffect(() => {
    if (!selectedId) {
      setDetail(null);
      return;
    }
    let active = true;
    setDetailLoading(true);
    setDetailError(null);
    setReviewNote('');
    fetchProposal(selectedId)
      .then((next) => {
        if (!active) return;
        setDetail(next);
      })
      .catch((error) => {
        if (!active) return;
        setDetailError(loadErrorMessage(error));
        setDetail(null);
      })
      .finally(() => {
        if (active) setDetailLoading(false);
      });
    return () => {
      active = false;
    };
  }, [selectedId, detailRevision]);

  async function handleApprove() {
    if (!detail || actionBusy) return;
    setActionBusy('approve');
    try {
      const result = await approveProposal(detail.id, reviewNote.trim() || undefined);
      if (result.conflict) {
        setDetail(result.proposal);
        setProposals((prev) =>
          prev.map((item) => (item.id === result.proposal.id ? { ...item, ...result.proposal } : item)),
        );
        toast.warning('提案没有合并', {
          description:
            result.proposal.action === 'create'
              ? '目标路径已经有页面了。请让提交者读取最新内容后重新提交。'
              : '目标页面在提案之后发生了变化。请让提交者基于最新版本重新提交。',
        });
        explainConflict(result.proposal);
        await Promise.all([loadList(true), refreshStats(spaceSlug)]);
        return;
      }

      setDetail(result.proposal);
      setReviewNote('');
      toast.success('已批准并合并提案', {
        description: `${result.document.spaceSlug}/${result.document.path} 已写入 v${result.document.version}`,
      });
      await Promise.all([loadList(true), refreshStats(spaceSlug)]);
      router.refresh();
    } catch (error) {
      if (!(await refreshHandledProposal(error))) toast.error((error as Error).message || '批准合并失败');
    } finally {
      setActionBusy(null);
    }
  }

  function explainConflict(proposal: ProposalDetail) {
    if (proposal.documentId && proposal.baseVersion !== null) {
      setConflict({ documentId: proposal.documentId, baseVersion: proposal.baseVersion });
    }
  }

  /** Someone else reviewed the proposal first. Says so and shows where it stands now. */
  async function refreshHandledProposal(error: unknown): Promise<boolean> {
    if (!detail || !(error instanceof ApiError) || error.body.error !== 'version_conflict') return false;
    toast.error('这个提案刚刚已被别人处理', { description: '已刷新到最新状态，请确认后再操作。' });
    await Promise.all([
      loadList(true),
      fetchProposal(detail.id).then(setDetail, (failed) => {
        setDetail(null);
        setDetailError(loadErrorMessage(failed));
      }),
    ]);
    return true;
  }

  async function handleReject() {
    if (!detail || actionBusy) return;
    const wasStale = detail.status === 'stale';
    setActionBusy('reject');
    try {
      const updated = await rejectProposal(detail.id, reviewNote.trim() || undefined);
      setDetail(updated);
      setReviewNote('');
      toast.info(wasStale ? '已驳回并关闭过期提案' : '已驳回该提案', {
        description: updated.reviewNote
          ? `审批意见：${updated.reviewNote}`
          : wasStale
            ? '过期提案已归档为已驳回，列表已清理'
            : 'Agent 可基于页面最新内容重新提交',
      });
      await Promise.all([loadList(true), refreshStats(spaceSlug)]);
    } catch (error) {
      if (!(await refreshHandledProposal(error))) toast.error((error as Error).message || '驳回提案失败');
    } finally {
      setActionBusy(null);
    }
  }

  const targetDeleted = detail ? isProposalTargetDeleted(detail) : false;
  const staleTargetDeleted =
    detail !== null &&
    (detail.status === 'pending' || detail.status === 'stale') &&
    detail.action !== 'create' &&
    detail.currentVersion === null;
  const versionMismatch = detail ? isProposalVersionMismatch(detail) : false;
  const isStaleState = detail
    ? detail.status === 'stale' || (detail.status === 'pending' && (versionMismatch || targetDeleted))
    : false;
  const canApprove =
    Boolean(detail) &&
    detail?.status === 'pending' &&
    !versionMismatch &&
    !targetDeleted &&
    canReviewActiveSpace &&
    actionBusy === null;
  const canReject =
    Boolean(detail) &&
    (detail?.status === 'pending' || detail?.status === 'stale') &&
    canReviewActiveSpace &&
    actionBusy === null;

  const diffOriginal = detail ? getProposalDiffOriginal(detail) : '';
  const diffOriginalLabel = detail
    ? detail.status === 'approved' || detail.status === 'rejected'
      ? detail.action === 'create'
        ? detail.status === 'approved'
          ? '合并前基线（新建页面）'
          : '基线版本（新建页面）'
        : detail.baseVersion !== null
          ? `${detail.status === 'approved' ? '合并前基线' : '基线版本'} · v${detail.baseVersion}`
          : '基线版本'
      : detail.action === 'create'
        ? detail.currentVersion !== null
          ? `新页面（线上已存在 v${detail.currentVersion}）`
          : '新页面（线上尚不存在）'
        : detail.currentVersion !== null
          ? `当前线上版本 · v${detail.currentVersion}`
          : detail.baseVersion !== null
            ? `基线版本 · v${detail.baseVersion}（目标页面已删除）`
            : '基线版本（目标页面已删除）'
    : '当前线上版本';
  const diffProposedLabel = detail
    ? `Agent 提议改稿 · #${shortProposalId(detail.id)}${
        detail.status === 'pending' && typeof detail.rebasedContent === 'string' ? ' · 已套用到当前版本' : ''
      }`
    : 'Agent 提议改稿';

  const nextVersionPreview = detail
    ? detail.currentVersion !== null
      ? detail.currentVersion + 1
      : 1
    : 1;
  const shownCounts = visibleProposalCounts(counts);

  return (
    <div data-sky="proposals" className="grid min-h-[600px] min-w-0 flex-1 divide-y divide-[var(--lg-hairline)] lg:h-[calc(100dvh-84px)] lg:max-h-[calc(100dvh-84px)] lg:min-h-0 lg:flex-none lg:grid-cols-[280px_minmax(0,1fr)] lg:divide-x lg:divide-y-0 lg:overflow-hidden">
      {/* Left 280px Queue Column (Screen C) */}
      <aside
        aria-label="提案审批队列"
        className="flex min-h-0 min-w-0 flex-col bg-[var(--lg-sheet)] lg:overflow-hidden"
      >
        {/* Queue Header */}
        <div data-sky="queue-head" className="flex shrink-0 flex-col gap-3 border-b border-[var(--lg-hairline)] px-4 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <h1 className="truncate text-[14.5px] font-bold tracking-[-0.02em] text-[var(--lg-text)]">
                提案队列
              </h1>
              <span className="lg-mono text-[12px] font-semibold text-[var(--lg-text-3)] tabular-nums">
                · {counts.all}
              </span>
            </div>

            <button
              type="button"
              aria-label="刷新提案队列"
              onClick={() => void loadList(true)}
              className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--lg-text-3)] transition-colors hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)]"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${listLoading ? 'animate-spin' : ''}`}
                strokeWidth={1.9}
              />
            </button>
          </div>

          {/* The space comes from the sidebar switcher, which keeps `?space=` in the address. */}
          <div className="flex items-center gap-2">
            <BulkApprove
              spaceSlug={spaceSlug}
              pendingCount={canReviewActiveSpace ? shownCounts.pending : 0}
              disabled={listLoading || actionBusy !== null}
              onFinished={() => {
                setDetailRevision((revision) => revision + 1);
                void Promise.all([loadList(true), refreshStats(spaceSlug)]).then(() => router.refresh());
              }}
            />
          </div>

          {/* Status Filter Capsules with live counts */}
          <div className="flex flex-wrap gap-1" role="tablist" aria-label="按提案状态筛选">
            {FILTER_OPTIONS.map((opt) => {
              const active = statusFilter === opt.id;
              const count = shownCounts[opt.id];
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setStatusFilter(opt.id)}
                  className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                    active
                      ? 'border-transparent bg-[var(--lg-ink)] text-[var(--lg-ink-fg)]'
                      : 'border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text-2)] hover:border-[var(--lg-border-strong)] hover:text-[var(--lg-text)]'
                  }`}
                >
                  <span>{opt.label}</span>
                  <span
                    className={`lg-mono !text-[10.5px] tabular-nums ${
                      active ? 'opacity-80' : 'text-[var(--lg-text-3)]'
                    }`}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Queue List */}
        <div data-sky="queue-list" className="min-h-0 flex-1 overflow-y-auto max-lg:max-h-[280px]">
          {listError ? (
            <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
              <AlertTriangle className="h-5 w-5 text-[var(--lg-amber)]" strokeWidth={1.8} />
              <p className="text-[12.5px] text-[var(--lg-text-2)]">{listError}</p>
              <button
                type="button"
                className="lg-btn lg-btn-sm mt-1"
                onClick={() => void loadList(true)}
              >
                重试
              </button>
            </div>
          ) : listLoading && proposals.length === 0 ? (
            <div className="flex items-center justify-center gap-2 px-4 py-10 text-[12.5px] text-[var(--lg-text-3)]">
              <RefreshCw className="h-3.5 w-3.5 animate-spin" />
              <span>正在载入队列…</span>
            </div>
          ) : proposals.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-5 py-12 text-center">
              <GitPullRequestDraft
                className="h-6 w-6 text-[var(--lg-text-3)]"
                strokeWidth={1.65}
              />
              <div className="text-[13px] font-medium text-[var(--lg-text)]">暂无符合条件的提案</div>
              <p className="text-[12px] leading-relaxed text-[var(--lg-text-3)]">
                签发「仅提议草稿（propose）」模式的 API Key 后，AI Agent 写入将自动进入此处待审。
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-[var(--lg-hairline)]">
              {proposals.map((item) => {
                const isSelected = selectedId === item.id;
                const badge = STATUS_BADGE_META[isOutdatedPending(item) ? 'stale' : item.status];
                const outdated = item.status === 'pending' ? outdatedProposalText(item) : null;
                const isSpark = item.authorName.toLowerCase().includes('claude');
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(item.id)}
                      data-sky="queue-item"
                      data-selected={isSelected || undefined}
                      className={`relative flex w-full cursor-pointer flex-col gap-1.5 px-4 py-3.5 text-start transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--lg-focus-ring)] ${
                        isSelected
                          ? 'bg-[#F5F5F4] dark:bg-white/[0.05]'
                          : 'bg-transparent hover:bg-[var(--lg-surface-subtle)]'
                      }`}
                    >
                      {isSelected && (
                        <span
                          aria-hidden
                          className="absolute inset-y-0 left-0 w-[2.5px] bg-[#18181B] dark:bg-[#F4F4F5]"
                        />
                      )}

                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-[var(--lg-text-2)]">
                          {isSpark ? (
                            <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--lg-text)]" strokeWidth={1.85} />
                          ) : (
                            <Bot className="h-3.5 w-3.5 shrink-0 text-[var(--lg-text)]" strokeWidth={1.85} />
                          )}
                          <span className="truncate">{item.authorName}</span>
                        </span>

                        <span
                          className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[10.5px] font-semibold leading-tight ${badge.className}`}
                        >
                          {badge.label}
                        </span>
                      </div>

                      <div className="line-clamp-2 text-[13px] font-semibold leading-snug text-[var(--lg-text)]">
                        {item.title || item.path}
                      </div>

                      {outdated && (
                        <div
                          data-proposal-outdated
                          title={outdated.detail}
                          className="flex min-w-0 items-center gap-1 text-[11.5px] font-medium leading-snug text-[#C2410C] dark:text-orange-300"
                        >
                          <AlertTriangle className="h-3 w-3 shrink-0" strokeWidth={2} />
                          <span className="truncate">{outdated.label}</span>
                          <span className="sr-only">。{outdated.detail}</span>
                        </div>
                      )}

                      {item.summary && (
                        <div className="hidden line-clamp-2 text-[13px] leading-snug text-[var(--lg-text-2)] sky:[display:-webkit-box]">
                          {item.summary}
                        </div>
                      )}

                      <div className="lg-mono flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-[var(--lg-text-3)] tabular-nums">
                        <span className="max-w-[140px] truncate">{item.path}</span>
                        <span>·</span>
                        <span>
                          {item.baseVersion !== null ? `基于 v${item.baseVersion}` : '新建'}
                        </span>
                        <span>·</span>
                        <span>{formatRelativeTime(item.createdAt)}</span>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>

      {/* Right Diff Review Workspace (Screen C) */}
      <section data-sky="review" className="flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--lg-sheet)] lg:overflow-hidden">
        {!selectedId ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2.5 p-10 text-center">
            <FileDiff className="h-7 w-7 text-[var(--lg-text-3)]" strokeWidth={1.6} />
            <div className="text-[14px] font-semibold text-[var(--lg-text)]">
              在左侧选一个提案，查看改动
            </div>
            <p className="max-w-md text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
              审阅 AI Agent 提议的页面变更、校验乐观锁基线版本，并在批准后原子写入最新快照与刷新{' '}
              <code className="lg-mono">/llms.txt</code>。
            </p>
          </div>
        ) : !detailLoading && !detail && detailError ? (
          <LoadError
            title="没能读取提案详情"
            message={detailError}
            onRetry={() => setDetailRevision((revision) => revision + 1)}
          />
        ) : detailLoading || !detail ? (
          <div className="flex flex-1 items-center justify-center gap-2 p-10 text-[13px] text-[var(--lg-text-3)]">
            <RefreshCw className="h-4 w-4 animate-spin" />
            <span>正在加载提案改动…</span>
          </div>
        ) : (
          <>
            {/* Top Metadata Bar */}
            <div data-sky="review-head" className="flex shrink-0 flex-col gap-3 border-b border-[var(--lg-hairline)] px-4 py-4 sm:px-6">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="truncate text-[17px] font-bold tracking-[-0.024em] text-[var(--lg-text)]">
                      {detail.title || detail.path}
                    </h2>
                    <span
                      className={`inline-flex shrink-0 items-center rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${STATUS_BADGE_META[detail.status].className}`}
                    >
                      {STATUS_BADGE_META[detail.status].label}
                    </span>
                  </div>

                  <p className="mt-1.5 hidden text-[13px] text-[var(--lg-text-3)] sky:block">
                    {detail.authorName} 提议{detail.action === 'create' ? '新建' : '修改'} · {formatRelativeTime(detail.createdAt)}
                  </p>

                  {/* Metadata Chips: space + path + action + targetHeading + version baseline */}
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[12px]">
                    <span className="lg-chip lg-mono !rounded-full !px-2.5 !py-0.5">
                      {detail.spaceSlug}
                    </span>
                    <span className="lg-mono text-[12px] text-[var(--lg-text-2)]">
                      {detail.path}
                    </span>
                    <span className="lg-chip lg-mono !rounded-full !px-2 !py-0.5 !text-[11px]">
                      {PROPOSAL_ACTION_LABELS[detail.action]}
                    </span>
                    {detail.targetHeading && (
                      <span className="lg-chip lg-mono !max-w-[240px] !truncate !rounded-full !px-2.5 !py-0.5 !text-[11px]">
                        {detail.targetHeading}
                      </span>
                    )}
                    {detail.action === 'create' ? (
                      detail.status === 'approved' ? (
                        <span
                          className="lg-chip lg-mono !rounded-full !px-2.5 !py-0.5 !text-[11px]"
                          data-tone="green"
                        >
                          {detail.mergedVersion !== null
                            ? `新建页面 · 已合并 v${detail.mergedVersion}`
                            : '新建页面'}
                        </span>
                      ) : detail.status === 'rejected' ? (
                        <span className="lg-chip lg-mono !rounded-full !px-2.5 !py-0.5 !text-[11px]">
                          新建页面
                        </span>
                      ) : (
                        <span
                          className="lg-chip lg-mono !rounded-full !px-2.5 !py-0.5 !text-[11px]"
                          data-tone={detail.currentVersion !== null ? 'amber' : 'green'}
                        >
                          {detail.currentVersion !== null
                            ? `新建冲突 · 线上已存在 v${detail.currentVersion}`
                            : '新建页面'}
                        </span>
                      )
                    ) : detail.status === 'approved' ? (
                      <span className="lg-chip lg-mono !rounded-full !px-2.5 !py-0.5 !text-[11px]">
                        {detail.baseVersion !== null && detail.mergedVersion !== null
                          ? `v${detail.baseVersion} → 合并 v${detail.mergedVersion}`
                          : detail.baseVersion !== null
                            ? `基于 v${detail.baseVersion}`
                            : '无基线版本'}
                      </span>
                    ) : detail.status === 'rejected' ? (
                      <span className="lg-chip lg-mono !rounded-full !px-2.5 !py-0.5 !text-[11px]">
                        {detail.baseVersion !== null ? `基于 v${detail.baseVersion}` : '无基线版本'}
                      </span>
                    ) : (
                      <span
                        className="lg-chip lg-mono !rounded-full !px-2.5 !py-0.5 !text-[11px]"
                        data-tone={
                          staleTargetDeleted || versionMismatch || detail.status === 'stale'
                            ? 'amber'
                            : undefined
                        }
                      >
                        {staleTargetDeleted
                          ? detail.baseVersion !== null
                            ? `基于 v${detail.baseVersion} · 目标页面已删除`
                            : '目标页面已删除'
                          : detail.baseVersion !== null
                            ? detail.currentVersion !== null
                              ? versionMismatch || detail.status === 'stale'
                                ? `v${detail.baseVersion} → 当前 v${detail.currentVersion} (已过期)`
                                : `v${detail.baseVersion} → 当前 v${detail.currentVersion}`
                              : `基于 v${detail.baseVersion}`
                            : '无基线版本'}
                      </span>
                    )}
                  </div>

                  {detail.summary && (
                    <p data-sky="summary" className="mt-2 text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
                      <span className="hidden sky:inline">修改说明：</span>
                      {detail.summary}
                    </p>
                  )}
                </div>

                {/* Right: Diff Mode Toggle (Side-by-Side / Unified, desktop only — mobile locks to unified) */}
                <div className="hidden shrink-0 items-center gap-2 lg:flex">
                  <SegmentedControl
                    value={diffMode}
                    onChange={setDiffMode}
                    layoutId="proposal-diff-mode"
                    ariaLabel="切换对比视图"
                    options={[
                      {
                        id: 'split',
                        label: '并排',
                        icon: <Columns2 className="h-3.5 w-3.5" strokeWidth={1.85} />,
                        hideOnMobile: true,
                      },
                      {
                        id: 'unified',
                        label: '统一',
                        icon: <Rows2 className="h-3.5 w-3.5" strokeWidth={1.85} />,
                      },
                    ]}
                  />
                </div>
              </div>
            </div>

            {/* Stale / Baseline Expired Warning Banner */}
            {isStaleState && (
              <div
                role="alert"
                className="flex shrink-0 flex-wrap items-center gap-2.5 border-b border-amber-500/20 bg-[#FFFBEB] px-4 py-2.5 text-[12.5px] text-[#92400E] sm:px-6 dark:bg-amber-500/10 dark:text-amber-200"
              >
                <AlertTriangle className="h-4 w-4 shrink-0 text-[#D97706] dark:text-amber-400" strokeWidth={2} />
                <span className="min-w-0 flex-1 leading-relaxed">
                  {staleTargetDeleted ? (
                    <>目标页面已被删除，提案基准已过期，请驳回或要求 Agent 重提。</>
                  ) : detail.action === 'create' && detail.currentVersion !== null ? (
                    <>
                      目标路径 <code className="lg-mono">{detail.path}</code> 已在线上存在（当前{' '}
                      <strong className="lg-mono">v{detail.currentVersion}</strong>），无法直接合并新建提案，请要求 Agent 拉取最新内容后重新提交。
                    </>
                  ) : (
                    <>
                      基准版本已过期（提案基于{' '}
                      <strong className="lg-mono">v{detail.baseVersion ?? '?'}</strong>，线上当前已更新至{' '}
                      <strong className="lg-mono">v{detail.currentVersion ?? '?'}</strong>
                      ），为避免覆盖他人修改已禁止直接合并，请要求 Agent 基于页面最新内容重提。
                    </>
                  )}
                </span>
                {detail.documentId && detail.baseVersion !== null && (
                  <button type="button" className="lg-btn !h-9 shrink-0" onClick={() => explainConflict(detail)}>
                    查看是谁改的
                  </button>
                )}
              </div>
            )}

            {/* Reviewed Audit Status Banner (Approved / Rejected) */}
            {(detail.status === 'approved' || detail.status === 'rejected') && (
              <div className="flex shrink-0 flex-wrap items-center gap-2.5 border-b border-[var(--lg-hairline)] bg-[var(--lg-surface-subtle)] px-4 py-2.5 text-[12.5px] text-[var(--lg-text-2)] sm:px-6">
                {detail.status === 'approved' ? (
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-[#15803D] dark:text-[#4ADE80]" strokeWidth={2} />
                ) : (
                  <XCircle className="h-4 w-4 shrink-0 text-[var(--lg-red)]" strokeWidth={2} />
                )}
                <span className="min-w-0 flex-1">
                  {detail.status === 'approved' ? '已合并' : '已驳回'}
                  {detail.reviewerName ? ` · 审批人 ${detail.reviewerName}` : ''}
                  {detail.mergedVersion !== null ? (
                    <>
                      {' '}
                      · 写入 <strong className="lg-mono text-[var(--lg-text)]">v{detail.mergedVersion}</strong>
                    </>
                  ) : null}
                  {detail.reviewedAt ? ` · ${formatTime(detail.reviewedAt)}` : ''}
                  {detail.reviewNote ? ` · 意见：“${detail.reviewNote}”` : ''}
                </span>
              </div>
            )}

            {/* Side-by-Side / Unified Diff Viewer */}
            <div data-sky="diff" className="flex min-h-[280px] min-w-0 flex-1 flex-col lg:min-h-0 lg:overflow-hidden">
              <DiffViewer
                original={diffOriginal}
                proposed={getProposalDiffProposed(detail)}
                originalLabel={diffOriginalLabel}
                proposedLabel={diffProposedLabel}
                mode={diffMode}
              />
            </div>

            {/* Bottom Approval Action Bar (Screen C) */}
            <div data-sky="actions" className="flex shrink-0 flex-col gap-3 border-t border-[var(--lg-hairline)] bg-[var(--lg-surface-subtle)]/65 px-4 py-3.5 sm:px-6">
              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
                <span className="hidden shrink-0 text-[13px] text-[var(--lg-text-3)] sky:sm:inline">
                  第 {proposals.findIndex((item) => item.id === detail.id) + 1} 条，共 {proposals.length} 条
                </span>
                <input
                  type="text"
                  aria-label="审批意见"
                  value={reviewNote}
                  disabled={
                    !canReviewActiveSpace ||
                    (detail.status !== 'pending' && detail.status !== 'stale') ||
                    actionBusy !== null
                  }
                  onChange={(event) => setReviewNote(event.target.value)}
                  placeholder={
                    detail.status === 'stale'
                      ? '附带关闭清理备注（可选，写入审计记录）...'
                      : '附带审批意见（可选，写入审计快照）...'
                  }
                  className="lg-input !h-9 min-w-0 flex-1"
                  maxLength={400}
                />

                <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={!canReject}
                    onClick={() => void handleReject()}
                    className="lg-btn !h-9"
                  >
                  {actionBusy === 'reject' ? '处理中…' : '驳回'}
                  </button>

                  <PrimaryActionButton
                    loading={actionBusy === 'approve'}
                    disabled={!canApprove}
                    onClick={() => void handleApprove()}
                    className="!h-9 !px-4"
                  >
                    <span>批准并合并</span>
                  </PrimaryActionButton>
                </div>
              </div>

              <div data-sky="actions-note" className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--lg-text-3)]">
                <span>
                  {!canReviewActiveSpace
                    ? '你在这个空间是读者，编辑者或管理员才能审批。'
                    : detail.status === 'pending' && !versionMismatch && !targetDeleted
                      ? typeof detail.rebasedContent === 'string'
                        ? `页面在提交后有了新版本，但这一节没变；合并时只把这一节套到当前版本，生成 v${nextVersionPreview} 快照并刷新 /llms.txt`
                        : `合并后将自动生成 v${nextVersionPreview} 快照并刷新 /llms.txt`
                      : detail.status === 'stale'
                        ? '这个提案基于的版本已过期，不能合并。可以点“驳回”把它归档。'
                        : staleTargetDeleted
                          ? '目标页面已被删除，批准合并已锁定；可驳回并要求 Agent 重提。'
                          : versionMismatch
                            ? '基准版本已变更，批准合并已锁定；可驳回并要求 Agent 重提。'
                            : detail.status === 'approved'
                              ? '该提案已合并生效，仅保留只读审计记录。'
                              : '该提案已驳回归档。'}
                </span>
                <span className="lg-mono tabular-nums">
                  提议者 {detail.authorName} · {formatTime(detail.createdAt)}
                </span>
              </div>
            </div>
          </>
        )}
      </section>

      {conflict && <ConflictDialog {...conflict} operation="proposal" onClose={() => setConflict(null)} />}
    </div>
  );
}
