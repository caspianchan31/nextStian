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

/**
 * Whether merging one proposal can stop the other from merging. Edits to different sections of a
 * page both merge: the server carries a section edit over to a newer version of the page.
 */
const overlaps = (a: ProposalSummary, b: ProposalSummary) =>
  a.action !== 'patch_section' ||
  b.action !== 'patch_section' ||
  !a.targetHeading ||
  !b.targetHeading ||
  a.targetHeading === b.targetHeading;

/** Remembers proposals per page and tells whether a later one collides with any of them. */
function pageTracker() {
  const byPage = new Map<string, ProposalSummary[]>();
  return {
    collides: (proposal: ProposalSummary) =>
      (byPage.get(pageKey(proposal)) ?? []).some((other) => overlaps(other, proposal)),
    add: (proposal: ProposalSummary) => {
      const key = pageKey(proposal);
      byPage.set(key, [...(byPage.get(key) ?? []), proposal]);
    },
  };
}

/** Pending proposals, newest first, so the latest submission for a page is the one that merges. */
export function orderForBulkApproval(proposals: ProposalSummary[]): ProposalSummary[] {
  return proposals
    .filter((proposal) => proposal.status === 'pending')
    .sort((a, b) => submittedAt(b) - submittedAt(a));
}

/**
 * Ids of proposals that a newer one for the same page is expected to turn stale. A hint only:
 * nested sections and headings renamed since are settled by the server at approval time.
 */
export function supersededProposalIds(proposals: ProposalSummary[]): Set<string> {
  const newer = pageTracker();
  const superseded = new Set<string>();
  for (const proposal of orderForBulkApproval(proposals)) {
    if (newer.collides(proposal)) superseded.add(proposal.id);
    newer.add(proposal);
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
 * proposals that collide with a newer one for the same page that failed stay pending, so an
 * older draft never merges in its place.
 */
export async function runBulkApproval(
  proposals: ProposalSummary[],
  approve: (id: string) => Promise<{ conflict: boolean }>,
  onProgress?: (done: number) => void,
): Promise<BulkApprovalResult> {
  const result: BulkApprovalResult = { approved: [], stale: [], failed: [] };
  const failed = pageTracker();
  let done = 0;
  for (const proposal of orderForBulkApproval(proposals)) {
    if (failed.collides(proposal)) {
      result.failed.push({ proposal, reason: '同一页面较新的提案没有批准成功，这条未处理，仍是待审' });
      failed.add(proposal);
    } else {
      try {
        const { conflict } = await approve(proposal.id);
        (conflict ? result.stale : result.approved).push(proposal);
      } catch (error) {
        failed.add(proposal);
        result.failed.push({ proposal, reason: failureReason(error) });
      }
    }
    onProgress?.(++done);
  }
  return result;
}
