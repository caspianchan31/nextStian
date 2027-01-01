'use client';

import { useSyncExternalStore } from 'react';
import type { SpaceRole, SpaceVisibility, UserRole } from '@/lib/auth/types';
import { api } from './api';
import type { GrantSource } from './governance';

export const DEFAULT_SPACE_SLUG = 'main';

export const CLIENT_SPACE_SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const CLIENT_RESERVED_SPACE_SLUGS: ReadonlySet<string> = new Set([
  'api',
  'edit',
  'keys',
  'playground',
  'spaces',
  'login',
  'setup',
  'invite',
  'llms.txt',
  'llms-full.txt',
  'docs',
  'admin',
]);

export interface SpaceNavItem {
  id: string;
  slug: string;
  name: string;
  description: string;
  visibility: SpaceVisibility;
  allowMcpWrite: boolean;
  myRole: SpaceRole | null;
  canManage: boolean;
}

export interface SpaceSummary extends SpaceNavItem {
  blockEditor: boolean;
  createdBy?: string | null;
  version: number;
  docCount: number;
  memberCount?: number;
  createdAt: string;
  updatedAt: string;
}

export interface SpaceMemberItem {
  userId: string;
  name: string;
  email: string;
  siteRole: UserRole;
  role: SpaceRole;
  isSiteOwner: boolean;
  source?: GrantSource;
  expiresAt?: string | null;
  expired?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AvailableUserItem {
  id: string;
  name: string;
  email: string;
  role: UserRole;
}

export interface CreateSpacePayload {
  slug: string;
  name: string;
  description?: string;
  visibility?: SpaceVisibility;
  allowMcpWrite?: boolean;
}

export interface UpdateSpacePayload {
  name?: string;
  description?: string;
  visibility?: SpaceVisibility;
  allowMcpWrite?: boolean;
  blockEditor?: boolean;
}

export const VISIBILITY_META: Record<
  SpaceVisibility,
  {
    label: string;
    zhLabel: string;
    cardTitle: string;
    cardDesc: string;
  }
> = {
  public: {
    label: 'Public',
    zhLabel: '公开',
    cardTitle: 'Public · 公开',
    cardDesc: '匿名可读 · 暴露 /llms.txt',
  },
  internal: {
    label: 'Internal',
    zhLabel: '团队内',
    cardTitle: 'Internal · 团队内',
    cardDesc: '登录成员可读',
  },
  private: {
    label: 'Private',
    zhLabel: '私有',
    cardTitle: 'Private · 私有',
    cardDesc: '仅授权成员与指定 Key 可见',
  },
};

export const SPACE_ROLE_LABELS: Record<SpaceRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  editor: 'Editor',
  viewer: 'Viewer',
};

export function validateClientSpaceSlug(raw: string): string | null {
  const value = raw.trim();
  if (!value) return '请输入空间 Slug';
  if (value.includes('\0')) return 'Slug 不能包含非法控制字符';
  if (!CLIENT_SPACE_SLUG_REGEX.test(value)) {
    return '仅限 1–63 位小写字母、数字或连字符，且须以字母或数字开头';
  }
  if (CLIENT_RESERVED_SPACE_SLUGS.has(value)) {
    return `“${value}”为系统保留路径，请更换其他标识`;
  }
  return null;
}

/**
 * Extracts active space slug from an App Router pathname when the route encodes a space.
 * Returns `null` when the pathname does not carry an explicit space segment (e.g. `/keys`, `/playground`).
 */
export function extractSpaceFromPathname(
  pathname: string,
  knownSlugs?: readonly string[],
): string | null {
  const spaceMatch = /^\/spaces\/([^/?#]+)/.exec(pathname);
  if (spaceMatch?.[1]) {
    try {
      return decodeURIComponent(spaceMatch[1]).toLowerCase();
    } catch {
      return spaceMatch[1].toLowerCase();
    }
  }

  const docOrEditMatch = /^\/(?:docs|edit)\/([^/?#]+)/.exec(pathname);
  if (docOrEditMatch?.[1]) {
    let seg: string;
    try {
      seg = decodeURIComponent(docOrEditMatch[1]).toLowerCase();
    } catch {
      seg = docOrEditMatch[1].toLowerCase();
    }
    if (!knownSlugs || knownSlugs.length === 0) {
      return CLIENT_SPACE_SLUG_REGEX.test(seg) ? seg : DEFAULT_SPACE_SLUG;
    }
    if (knownSlugs.includes(seg)) {
      return seg;
    }
    return DEFAULT_SPACE_SLUG;
  }

  return null;
}

/**
 * Extracts the document path suffix after `/docs/<space>` or `/edit/<space>` (e.g. `/mcp/overview`).
 */
export function extractDocSubpath(
  pathname: string,
  knownSlugs?: readonly string[],
): string {
  const match = /^\/(?:docs|edit)(?:\/(.*))?$/.exec(pathname);
  if (!match?.[1]) return '';
  const segments = match[1].split('/').filter(Boolean);
  if (segments.length === 0) return '';
  const first = segments[0].toLowerCase();
  const isKnownSpace =
    knownSlugs && knownSlugs.length > 0
      ? knownSlugs.includes(first)
      : first === DEFAULT_SPACE_SLUG;
  const rest = isKnownSpace ? segments.slice(1) : segments;
  return rest.length > 0 ? `/${rest.join('/')}` : '';
}

/**
 * Where "read this page" leads from the current pathname. A reading page links to itself: its first
 * segment may be a space this visitor cannot see, which must not be folded into a page of `space`.
 */
export function docReadingHref(
  pathname: string,
  space: string,
  knownSlugs?: readonly string[],
): string {
  if (pathname === '/docs' || pathname.startsWith('/docs/')) return pathname;
  return `/docs/${encodeURIComponent(space)}${extractDocSubpath(pathname, knownSlugs)}`;
}

/**
 * Computes the smart destination URL when switching spaces from the current pathname.
 */
export function buildSpaceSwitchUrl(pathname: string, targetSlug: string): string {
  const encoded = encodeURIComponent(targetSlug);
  if (pathname === '/spaces' || pathname.startsWith('/spaces/')) {
    return `/spaces/${encoded}`;
  }
  if (pathname === '/edit' || pathname.startsWith('/edit/')) {
    return `/edit/${encoded}`;
  }
  if (pathname === '/docs' || pathname.startsWith('/docs/')) {
    return `/docs/${encoded}`;
  }
  if (pathname === '/playground') {
    return targetSlug === DEFAULT_SPACE_SLUG ? '/playground' : `/playground?space=${encoded}`;
  }
  if (pathname === '/keys') {
    return targetSlug === DEFAULT_SPACE_SLUG ? '/keys' : `/keys?space=${encoded}`;
  }
  if (pathname === '/proposals') {
    return `/proposals?space=${encoded}`;
  }
  return `/docs/${encoded}`;
}

/**
 * Shared client store for the currently remembered space across non-space-prefixed routes (`/keys`, `/playground`).
 */
let rememberedSpace = DEFAULT_SPACE_SLUG;
const spaceListeners = new Set<() => void>();

export function setRememberedSpace(slug: string) {
  const normalized = slug.trim().toLowerCase() || DEFAULT_SPACE_SLUG;
  if (rememberedSpace === normalized) return;
  rememberedSpace = normalized;
  spaceListeners.forEach((listener) => listener());
}

function subscribeRememberedSpace(listener: () => void) {
  spaceListeners.add(listener);
  return () => {
    spaceListeners.delete(listener);
  };
}

export function useRememberedSpace(): string {
  return useSyncExternalStore(
    subscribeRememberedSpace,
    () => rememberedSpace,
    () => DEFAULT_SPACE_SLUG,
  );
}

// ---------------------------------------------------------------------------
// HTTP API client wrappers aligned with v0.3 Contract §3.3
// ---------------------------------------------------------------------------

export async function fetchSpaces(): Promise<SpaceSummary[]> {
  const res = await api<{ spaces: SpaceSummary[] }>('/api/admin/spaces');
  return res.spaces;
}

export async function createSpace(payload: CreateSpacePayload): Promise<SpaceSummary> {
  const res = await api<{ space: SpaceSummary }>('/api/admin/spaces', 'POST', payload);
  return res.space;
}

export async function fetchSpace(slug: string): Promise<SpaceSummary> {
  const res = await api<{ space: SpaceSummary }>(
    `/api/admin/spaces/${encodeURIComponent(slug)}`,
  );
  return res.space;
}

export async function updateSpace(
  slug: string,
  payload: UpdateSpacePayload,
): Promise<SpaceSummary> {
  const res = await api<{ space: SpaceSummary }>(
    `/api/admin/spaces/${encodeURIComponent(slug)}`,
    'PATCH',
    payload,
  );
  return res.space;
}

export async function deleteSpace(slug: string): Promise<{ deleted: true; slug: string }> {
  return api<{ deleted: true; slug: string }>(
    `/api/admin/spaces/${encodeURIComponent(slug)}`,
    'DELETE',
  );
}

export async function fetchSpaceMembers(slug: string): Promise<{
  members: SpaceMemberItem[];
  availableUsers?: AvailableUserItem[];
}> {
  return api<{
    members: SpaceMemberItem[];
    availableUsers?: AvailableUserItem[];
  }>(`/api/admin/spaces/${encodeURIComponent(slug)}/members`);
}

export async function addSpaceMember(
  slug: string,
  payload: { userId?: string; email?: string; role: SpaceRole; expiresAt?: string | null },
): Promise<SpaceMemberItem> {
  const res = await api<{ member: SpaceMemberItem }>(
    `/api/admin/spaces/${encodeURIComponent(slug)}/members`,
    'POST',
    payload,
  );
  return res.member;
}

export async function updateSpaceMemberRole(
  slug: string,
  userId: string,
  role: SpaceRole,
): Promise<SpaceMemberItem> {
  const res = await api<{ member: SpaceMemberItem }>(
    `/api/admin/spaces/${encodeURIComponent(slug)}/members`,
    'PATCH',
    { userId, role },
  );
  return res.member;
}

export async function updateSpaceMemberGrant(
  slug: string,
  payload: { userId: string; role: SpaceRole; expiresAt?: string | null; source?: 'oidc' },
): Promise<SpaceMemberItem> {
  const res = await api<{ member: SpaceMemberItem }>(
    `/api/admin/spaces/${encodeURIComponent(slug)}/members`,
    'PATCH',
    payload,
  );
  return res.member;
}

export async function removeSpaceMember(
  slug: string,
  userId: string,
): Promise<{ removed: true; userId: string }> {
  return api<{ removed: true; userId: string }>(
    `/api/admin/spaces/${encodeURIComponent(slug)}/members`,
    'DELETE',
    { userId },
  );
}
