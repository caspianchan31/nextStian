/** Shapes shared by the collaboration API and its UI. Client safe: types and constants only. */

export const COMMENT_MAX_LENGTH = 4000;
export const MENTION_MAX = 20;
export const BUNDLE_ITEM_MAX = 30;
/** Characters of page source one review detail may carry, to bound memory. */
export const BUNDLE_CONTENT_BUDGET = 4_000_000;
export const REVIEWER_MAX = 20;
export const BUNDLE_TITLE_MAX = 120;
export const REVIEW_NOTE_MAX = 1000;
export const RETENTION_MIN_DAYS = 30;
export const RETENTION_MAX_DAYS = 3650;

export interface Person {
  id: string;
  name: string;
}

export interface CommentItem {
  id: string;
  authorId: string;
  authorName: string;
  /** Empty when `deleted`. */
  body: string;
  mentions: Person[];
  createdAt: string;
  deleted: boolean;
  canDelete: boolean;
}

export interface CommentThread {
  id: string;
  status: 'open' | 'resolved';
  /** Page version the thread was started on. */
  pageVersion: number;
  resolvedByName: string | null;
  resolvedAt: string | null;
  createdAt: string;
  canResolve: boolean;
  comments: CommentItem[];
}

/** GET /api/collab/comments?documentId= */
export interface PageComments {
  documentId: string;
  pageVersion: number;
  threads: CommentThread[];
  /** People who can read this page and may be mentioned or asked to review. */
  people: Person[];
  canComment: boolean;
  canRequestReview: boolean;
}

export type ReviewDecision = 'approved' | 'changes_requested';
export type ReviewerStatus = 'pending' | ReviewDecision;

export interface ReviewerItem {
  userId: string;
  name: string;
  status: ReviewerStatus;
  note: string;
  decidedAt: string | null;
}

export interface BundleSummary {
  id: string;
  spaceSlug: string;
  title: string;
  status: 'open' | 'closed';
  createdByName: string;
  createdAt: string;
  itemCount: number;
  reviewers: ReviewerItem[];
  /** The signed-in user still owes a decision. */
  awaitingMe: boolean;
}

export interface BundlePageItem {
  kind: 'page';
  id: string;
  documentId: string;
  title: string;
  /** Null when the page is deleted. */
  url: string | null;
  deleted: boolean;
  fromVersion: number;
  /** Version that was current when the page joined the bundle. */
  toVersion: number;
  currentVersion: number;
  fromContent: string;
  toContent: string;
  /** The content did not fit in the response budget; read it on the page itself. */
  omitted: boolean;
  /** The page was saved again after the bundle was created. */
  changedSince: boolean;
}

export interface BundleProposalItem {
  kind: 'proposal';
  id: string;
  proposalId: string;
  documentId: string | null;
  title: string;
  path: string;
  status: 'pending' | 'approved' | 'rejected' | 'stale';
  action: string;
  authorName: string;
  baseVersion: number | null;
  currentVersion: number | null;
  fromContent: string;
  toContent: string;
  /** The content did not fit in the response budget; read it on the proposals page. */
  omitted: boolean;
  /** API keys get the summary only, so unapproved content stays with signed-in people. */
  withheld: boolean;
}

/** GET /api/collab/reviews/:id */
export interface BundleDetail extends BundleSummary {
  note: string;
  items: Array<BundlePageItem | BundleProposalItem>;
  /** Creator or space manager: may close, reopen and change reviewers. */
  canManage: boolean;
  /** People who can read every item, for adding reviewers. Empty unless `canManage`. */
  people: Person[];
}

/** GET /api/collab/reviews/options?space= */
export interface BundleOptions {
  pages: Array<{ documentId: string; title: string; path: string; version: number }>;
  proposals: Array<{ proposalId: string; title: string; path: string; authorName: string; documentId: string | null }>;
  people: Person[];
}

export type NotificationType =
  | 'mention'
  | 'review_request'
  | 'review_decision'
  | 'proposal'
  | 'webhook_failure'
  | 'api_key_expiry'
  | 'direct_write_request';

export interface NotificationItem {
  id: string;
  type: NotificationType;
  spaceSlug: string;
  /** Ready-to-show Chinese sentence. */
  text: string;
  url: string;
  createdAt: string;
  read: boolean;
}

/** GET /api/collab/notifications */
export interface Inbox {
  items: NotificationItem[];
  unread: number;
}

export interface CollaborationSettings {
  /** Null keeps everything. */
  retentionDays: number | null;
  updatedByName: string | null;
  updatedAt: string | null;
}

export interface PurgeResult {
  threads: number;
  bundles: number;
  events: number;
  notifications: number;
}

export interface ConflictRevision {
  version: number;
  actorName: string;
  actorType: 'user' | 'api_key' | 'system';
  action: string;
  summary: string;
  createdAt: string;
}

/** GET /api/collab/conflict?documentId=&baseVersion= */
export interface ConflictReport {
  state: 'changed' | 'deleted' | 'unchanged';
  documentId: string;
  title: string;
  path: string;
  baseVersion: number;
  currentVersion: number;
  /** True when the page path differs from the one at `baseVersion`. */
  moved: boolean;
  /** Revisions after `baseVersion`, newest first. */
  revisions: ConflictRevision[];
  currentContent: string;
}

/** Why a write failed although the page is readable and has the same version. */
export type WriteBlocker = 'permission' | 'path' | null;

/** A missing permission is answered `not_found`, like a page that moved away. Retrying fixes neither. */
export function writeBlocker(
  report: Pick<ConflictReport, 'state' | 'moved'>,
  refusedAsMissing: boolean,
): WriteBlocker {
  if (!refusedAsMissing || report.state !== 'unchanged') return null;
  return report.moved ? 'path' : 'permission';
}
