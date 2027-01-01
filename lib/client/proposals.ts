'use client';

import type { ProposalAction, ProposalStatus } from '@/lib/auth/types';
import { ApiError, api, formatTime } from './api';

export type ProposalStatusFilter = ProposalStatus | 'all';

export interface ProposalCounts {
  all: number;
  /** Includes the `outdated` ones. */
  pending: number;
  stale: number;
  approved: number;
  rejected: number;
  /** Pending proposals whose page moved on. Missing from servers older than this field. */
  outdated?: number;
}

export interface ProposalSummary {
  id: string;
  spaceId: string;
  spaceSlug: string;
  documentId: string | null;
  path: string;
  title: string;
  targetHeading: string | null;
  action: ProposalAction;
  baseVersion: number | null;
  summary: string;
  status: ProposalStatus;
  authorKeyId: string | null;
  authorName: string;
  reviewerId: string | null;
  reviewerName: string | null;
  reviewNote: string | null;
  mergedVersion: number | null;
  createdAt: string;
  reviewedAt: string | null;
  /** Only in lists: the page moved on after a pending proposal was submitted. */
  outdated?: ProposalOutdated | null;
}

export interface ProposalOutdated {
  reason: 'page_changed' | 'page_deleted' | 'path_taken';
  currentVersion: number | null;
}

/** Short list label and a sentence saying what happened, for a pending proposal that will go stale. */
export function outdatedProposalText(item: Pick<ProposalSummary, 'baseVersion' | 'outdated'>): { label: string; detail: string } | null {
  const outdated = item.outdated;
  if (!outdated) return null;
  switch (outdated.reason) {
    case 'page_changed':
      return {
        label: `页面已更新 · v${item.baseVersion ?? '?'} → v${outdated.currentVersion ?? '?'}`,
        detail: `提交时基于 v${item.baseVersion ?? '?'}，页面现在是 v${outdated.currentVersion ?? '?'}，要改的内容也变了。已经不能合并，需要重新提交。`,
      };
    case 'page_deleted':
      return { label: '页面已删除', detail: '提交后目标页面被删除了，已经不能合并。' };
    case 'path_taken':
      return { label: '路径已被占用', detail: '提交后这个路径上已经有页面了，已经不能合并。' };
  }
}

export interface ProposalDetail extends ProposalSummary {
  proposedContent: string;
  currentContent: string | null;
  currentVersion: number | null;
  baseContent: string | null;
  /** Pending section edits whose page moved on elsewhere: the content approval will write. */
  rebasedContent?: string | null;
}

export type ApproveProposalResult =
  | {
      conflict: false;
      proposal: ProposalDetail;
      document: { id: string; spaceSlug: string; path: string; version: number };
    }
  | {
      conflict: true;
      proposal: ProposalDetail;
      message: string;
    };

export const PROPOSAL_ACTION_LABELS: Record<ProposalAction, string> = {
  create: 'create',
  patch_section: 'patch_section',
  replace: 'replace',
  update_frontmatter: 'update_frontmatter',
};

export function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return formatTime(iso);
  const diffSec = Math.floor((Date.now() - ts) / 1000);
  if (diffSec < 45) return '刚刚';
  if (diffSec < 3600) return `${Math.max(1, Math.floor(diffSec / 60))} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;
  return formatTime(iso);
}

export async function fetchProposals(options?: {
  space?: string;
  status?: ProposalStatusFilter;
}): Promise<{ proposals: ProposalSummary[]; counts: ProposalCounts }> {
  const params = new URLSearchParams();
  if (options?.space) params.set('space', options.space);
  if (options?.status && options.status !== 'all') params.set('status', options.status);
  const qs = params.toString();
  return api<{ proposals: ProposalSummary[]; counts: ProposalCounts }>(
    `/api/admin/proposals${qs ? `?${qs}` : ''}`,
  );
}

export async function fetchProposal(id: string): Promise<ProposalDetail> {
  const res = await api<{ proposal: ProposalDetail }>(
    `/api/admin/proposals/${encodeURIComponent(id)}`,
  );
  return res.proposal;
}

export async function approveProposal(
  id: string,
  reviewNote?: string,
): Promise<ApproveProposalResult> {
  const response = await fetch(`/api/admin/proposals/${encodeURIComponent(id)}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(reviewNote ? { reviewNote } : {}),
    cache: 'no-store',
  });
  const data = (await response.json().catch(() => ({}))) as {
    error?: string;
    message?: string;
    proposal?: ProposalDetail;
    document?: { id: string; spaceSlug: string; path: string; version: number };
  };

  if (response.status === 409 && data.proposal) {
    return {
      conflict: true,
      proposal: data.proposal,
      message: data.message ?? '页面版本已变化，请要求 Agent 基于最新版本重新提交。',
    };
  }

  if (!response.ok) {
    throw new ApiError(response.status, data);
  }

  if (!data.proposal || !data.document) {
    throw new ApiError(response.status, { message: '服务端返回数据不完整' });
  }

  return {
    conflict: false,
    proposal: data.proposal,
    document: data.document,
  };
}

export async function rejectProposal(
  id: string,
  reviewNote?: string,
): Promise<ProposalDetail> {
  const res = await api<{ proposal: ProposalDetail }>(
    `/api/admin/proposals/${encodeURIComponent(id)}/reject`,
    'POST',
    reviewNote ? { reviewNote } : {},
  );
  return res.proposal;
}
