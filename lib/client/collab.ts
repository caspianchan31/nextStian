'use client';

import type {
  BundleDetail,
  BundleOptions,
  BundleSummary,
  CollaborationSettings,
  Inbox,
  PageComments,
  PurgeResult,
  ReviewDecision,
} from '@/lib/collab/types';
import { ApiError, api } from './api';

/** `crypto.randomUUID` is missing on plain-HTTP intranet hosts, `getRandomValues` is not. */
export function newRequestId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const STATUS_MESSAGES: Record<number, string> = {
  400: '提交内容不符合要求，请检查后重试。',
  401: '请先登录后再操作。',
  403: '你没有执行此操作的权限。',
  404: '内容不存在，或你没有查看权限。',
  409: '内容已被其他人更新，请刷新后重试。',
  429: '操作过于频繁，请稍后再试。',
};

const SERVER_MESSAGES: Record<string, string> = {
  'A reviewer cannot read every item in this review': '有审阅人无法查看评审包里的全部内容，请调整人选或内容。',
  'A mentioned member cannot read this page': '被 @ 的成员无权查看此页面，请移除后再发送。',
  'This review is closed': '这个评审已关闭。',
  'Only pending proposals can be reviewed': '只有待处理的提案可以加入评审。',
  'You need edit access to request a review of this page': '需要此页面的编辑权限才能发起评审。',
  'Set a retention period first': '请先设置保留期限。',
};

/** Server messages may be English; only Chinese ones are shown as they are. */
export function collabErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const message = error.body.message;
    if (message && /[\u4e00-\u9fff]/.test(message)) return message;
    if (message && Object.hasOwn(SERVER_MESSAGES, message)) return SERVER_MESSAGES[message];
    return STATUS_MESSAGES[error.status] ?? '服务器处理失败，请稍后重试。';
  }
  return '网络异常，请检查连接后重试。';
}

const spacePath = (slug: string) => `/api/collab/spaces/${encodeURIComponent(slug)}`;
const bundlePath = (id: string) => `/api/collab/reviews/${encodeURIComponent(id)}`;

export const fetchPageComments = (documentId: string) =>
  api<PageComments>(`/api/collab/comments?documentId=${encodeURIComponent(documentId)}`);

export const postComment = (input: {
  documentId: string;
  body: string;
  mentions: string[];
  requestId: string;
  threadId?: string;
}) => api<{ threadId: string; commentId: string }>('/api/collab/comments', 'POST', input);

export const setThreadStatus = (threadId: string, status: 'open' | 'resolved') =>
  api<{ ok: true }>(`/api/collab/threads/${encodeURIComponent(threadId)}`, 'PATCH', { status });

export const deleteComment = (commentId: string) =>
  api<{ ok: true }>(`/api/collab/comments/${encodeURIComponent(commentId)}`, 'DELETE');

export function fetchBundles(filter: { space?: string; documentId?: string } = {}) {
  const params = new URLSearchParams();
  if (filter.space) params.set('space', filter.space);
  if (filter.documentId) params.set('documentId', filter.documentId);
  const query = params.toString();
  return api<{ bundles: BundleSummary[] }>(`/api/collab/reviews${query ? `?${query}` : ''}`);
}

export const createBundle = (input: {
  space: string;
  title: string;
  note: string;
  requestId: string;
  pages: Array<{ documentId: string; fromVersion?: number }>;
  proposalIds: string[];
  reviewerIds: string[];
}) => api<{ id: string }>('/api/collab/reviews', 'POST', input);

export const fetchBundleOptions = (space: string) =>
  api<BundleOptions>(`/api/collab/reviews/options?space=${encodeURIComponent(space)}`);

export const fetchBundle = (id: string) => api<BundleDetail>(bundlePath(id));

export const updateBundle = (
  id: string,
  patch: { status?: 'open' | 'closed'; addReviewerIds?: string[]; removeReviewerIds?: string[] },
) => api<BundleDetail>(bundlePath(id), 'PATCH', patch);

export const decideBundle = (id: string, decision: ReviewDecision, note: string) =>
  api<BundleDetail>(`${bundlePath(id)}/decision`, 'POST', { decision, ...(note ? { note } : {}) });

const UNREAD_EVENT = 'nextstian:unread';

function publishUnread(inbox: Inbox): Inbox {
  window.dispatchEvent(new CustomEvent(UNREAD_EVENT, { detail: inbox.unread }));
  return inbox;
}

export function subscribeUnread(listener: (unread: number) => void): () => void {
  const handle = (event: Event) => listener((event as CustomEvent<number>).detail);
  window.addEventListener(UNREAD_EVENT, handle);
  return () => window.removeEventListener(UNREAD_EVENT, handle);
}

export const fetchInbox = () => api<Inbox>('/api/collab/notifications').then(publishUnread);

export const updateInbox = (action: 'read' | 'unread' | 'dismiss' | 'read_all', ids?: string[]) =>
  api<Inbox>('/api/collab/notifications', 'POST', { action, ...(ids ? { ids } : {}) }).then(publishUnread);

export const fetchCollaborationSettings = (slug: string) => api<CollaborationSettings>(`${spacePath(slug)}/settings`);

export const saveRetention = (slug: string, retentionDays: number | null) =>
  api<CollaborationSettings>(`${spacePath(slug)}/settings`, 'PUT', { retentionDays });

export const purgeCollaboration = (slug: string) => api<PurgeResult>(`${spacePath(slug)}/purge`, 'POST', {});

/** Fetched instead of linked so a refusal shows as a message, not as a downloaded error file. */
export async function downloadCollaborationExport(slug: string): Promise<void> {
  const response = await fetch(`${spacePath(slug)}/export`, { cache: 'no-store' });
  if (!response.ok) throw new ApiError(response.status, await response.json().catch(() => ({})));
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download =
    /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1] ??
    `nextstian-${slug}-collaboration.json`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
