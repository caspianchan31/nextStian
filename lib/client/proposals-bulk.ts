'use client';

import { ApiError } from './api';
import type { ProposalSummary } from './proposals';

export interface BulkApprovalResult {
  approved: ProposalSummary[];
  stale: ProposalSummary[];
  failed: { proposal: ProposalSummary; reason: string }[];
}

const submittedAt = (proposal: ProposalSummary) => Date.parse(proposal.createdAt) || 0;

const pageKey = (proposal: ProposalSummary) =>
  proposal.documentId ?? proposal.path.replace(/\.mdx?$/i, '').toLowerCase();

/** Pending proposals, newest first, so the latest submission for a page is the one that merges. */
export function orderForBulkApproval(proposals: ProposalSummary[]): ProposalSummary[] {
  return proposals
    .filter((proposal) => proposal.status === 'pending')
    .sort((a, b) => submittedAt(b) - submittedAt(a));
}

/** Ids of proposals that a newer one for the same page is expected to turn stale. */
export function supersededProposalIds(proposals: ProposalSummary[]): Set<string> {
  const pages = new Set<string>();
  const superseded = new Set<string>();
  for (const proposal of orderForBulkApproval(proposals)) {
    const key = pageKey(proposal);
    if (pages.has(key)) superseded.add(proposal.id);
    else pages.add(key);
  }
  return superseded;
}

function failureReason(error: unknown): string {
  if (!(error instanceof ApiError)) return '请求没有完成，结果不确定。请刷新队列确认这条的状态';
  if (error.body.error === 'version_conflict') return '这条提案刚刚已被别人处理，或与另一次写入冲突';
  if (error.body.error === 'not_found') return '提案或页面不存在，或你没有这个页面的编辑权限';
  return error.message;
}

/**
 * Approves one proposal at a time; a failure is recorded and other pages still run. Older
 * proposals for a page whose newer one failed stay pending, so an older draft never merges
 * in its place.
 */
export async function runBulkApproval(
  proposals: ProposalSummary[],
  approve: (id: string) => Promise<{ conflict: boolean }>,
  onProgress?: (done: number) => void,
): Promise<BulkApprovalResult> {
  const result: BulkApprovalResult = { approved: [], stale: [], failed: [] };
  const failedPages = new Set<string>();
  let done = 0;
  for (const proposal of orderForBulkApproval(proposals)) {
    const key = pageKey(proposal);
    if (failedPages.has(key)) {
      result.failed.push({ proposal, reason: '同一页面较新的提案没有批准成功，这条未处理，仍是待审' });
    } else {
      try {
        const { conflict } = await approve(proposal.id);
        (conflict ? result.stale : result.approved).push(proposal);
      } catch (error) {
        failedPages.add(key);
        result.failed.push({ proposal, reason: failureReason(error) });
      }
    }
    onProgress?.(++done);
  }
  return result;
}
