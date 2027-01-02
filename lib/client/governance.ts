'use client';

import type { SpaceRole, UserRole } from '@/lib/auth/types';
import { api, ApiError } from './api';

export type GrantSource = 'manual' | 'oidc';

export const GRANT_SOURCE_LABELS: Record<GrantSource, string> = {
  manual: '手动授予',
  oidc: '组同步',
};

export const isExpired = (iso: string | null | undefined) => Boolean(iso) && Date.parse(iso as string) <= Date.now();

const pad = (value: number) => String(value).padStart(2, '0');

/** ISO timestamp to the local `yyyy-mm-dd` value of a date input. */
export function dateInputValue(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** A date input value covers the whole local day. */
export const endOfDayIso = (value: string) => new Date(`${value}T23:59:59.999`).toISOString();

export const startOfDayIso = (value: string) => new Date(`${value}T00:00:00.000`).toISOString();

export const todayInputValue = () => dateInputValue(new Date().toISOString());

export interface ReviewSummary {
  id: string;
  status: 'open' | 'completed' | 'cancelled';
  createdByName: string;
  createdAt: string;
  completedByName: string | null;
  completedAt: string | null;
  itemCount: number;
  pendingCount: number;
}

export type ReviewDecision = 'keep' | 'revoke';

export interface ReviewItem {
  id: string;
  kind: 'member' | 'page_grant' | 'api_key';
  subjectId: string;
  subjectName: string;
  documentId: string | null;
  pageTitle: string | null;
  role: string;
  source: GrantSource | null;
  expiresAt: string | null;
  ownerName: string | null;
  lastUsedAt: string | null;
  decision: ReviewDecision | null;
  outcome: 'kept' | 'revoked' | 'changed' | 'gone' | null;
  /** API keys only: how the key writes in this space now. */
  writeMode?: 'direct' | 'propose';
  /** API keys in proposal mode only: folders (`docs/`) and pages (`《Title》`) it may write directly. */
  directWrite?: string[];
}

export interface ReviewDetail extends ReviewSummary {
  items: ReviewItem[];
}

const reviewsUrl = (slug: string, id?: string) =>
  `/api/admin/spaces/${encodeURIComponent(slug)}/reviews${id ? `/${encodeURIComponent(id)}` : ''}`;

export const fetchReviews = async (slug: string) => (await api<{ reviews: ReviewSummary[] }>(reviewsUrl(slug))).reviews;

export const startReview = async (slug: string) =>
  (await api<{ review: ReviewDetail }>(reviewsUrl(slug), 'POST')).review;

export const fetchReview = async (slug: string, id: string) =>
  (await api<{ review: ReviewDetail }>(reviewsUrl(slug, id))).review;

export const saveReviewDecisions = async (
  slug: string,
  id: string,
  decisions: Array<{ itemId: string; decision: ReviewDecision }>,
) => (await api<{ review: ReviewDetail }>(reviewsUrl(slug, id), 'PATCH', { decisions })).review;

export const approveReview = async (slug: string, id: string) =>
  (await api<{ review: ReviewDetail }>(reviewsUrl(slug, id), 'POST', { action: 'approve' })).review;

export const cancelReview = (slug: string, id: string) => api<unknown>(reviewsUrl(slug, id), 'DELETE');

export async function downloadAuditExport(
  slug: string,
  options: { format: 'json' | 'csv'; since?: string; until?: string },
) {
  const params = new URLSearchParams({ format: options.format });
  if (options.since) params.set('since', startOfDayIso(options.since));
  if (options.until) params.set('until', endOfDayIso(options.until));
  const response = await fetch(`/api/admin/spaces/${encodeURIComponent(slug)}/audit/export?${params}`, {
    cache: 'no-store',
  });
  if (!response.ok) throw new ApiError(response.status, await response.json().catch(() => ({})));
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download =
    /filename="?([^";]+)"?/.exec(response.headers.get('Content-Disposition') ?? '')?.[1] ??
    `audit-${slug}.${options.format}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export interface OidcMapping {
  groupName: string;
  spaceSlug: string;
  role: SpaceRole;
}

export interface OidcRevocation {
  id: string;
  createdAt: string;
  userId: string;
  userName: string;
  spaceSlug: string;
  role: SpaceRole;
  groups: string[];
}

export interface OidcChange {
  userId: string;
  userName: string;
  email: string;
  spaceSlug: string;
  change: 'grant' | 'update' | 'revoke' | 'keep_manual';
  fromRole: SpaceRole | null;
  toRole: SpaceRole | null;
  groups: string[];
  affectedKeys: Array<{ id: string; name: string }>;
}

export interface OidcStatus {
  configured: boolean;
  mappings: OidcMapping[];
  revocations: OidcRevocation[];
}

export const fetchOidcStatus = () => api<OidcStatus>('/api/admin/oidc');

export const runOidcSync = (payload: { dryRun: boolean; mapping?: string; userId?: string; groups?: string[] }) =>
  api<{ dryRun: boolean; changes: OidcChange[] }>('/api/admin/oidc', 'POST', payload);

export interface DirectoryUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  disabledAt: string | null;
}

export const fetchDirectoryUsers = async () => (await api<{ users: DirectoryUser[] }>('/api/admin/users')).users;
