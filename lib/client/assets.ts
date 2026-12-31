'use client';

import { useSyncExternalStore } from 'react';
import type { ActorType } from '@/lib/auth/types';
import { ApiError, api } from './api';

export const MAX_ASSET_BYTES = 10 * 1024 * 1024; // 10 MiB

export const ALLOWED_ASSET_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
] as const;

export type AllowedAssetMimeType = (typeof ALLOWED_ASSET_MIME_TYPES)[number];

export const ASSET_ACCEPT_ATTR = ALLOWED_ASSET_MIME_TYPES.join(',');

export const ASSET_FORMAT_HINT = 'PNG / JPEG / WebP / GIF / AVIF ≤ 10MB';

const ALLOWED_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif'] as const;

export const MIME_SHORT_LABELS: Record<AllowedAssetMimeType, string> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/webp': 'WebP',
  'image/gif': 'GIF',
  'image/avif': 'AVIF',
};

export interface AssetItem {
  id: string;
  spaceId: string;
  spaceSlug: string;
  documentId: string | null;
  filename: string;
  mimeType: AllowedAssetMimeType;
  sizeBytes: number;
  sha256: string;
  url: string;
  markdownRef: string;
  uploadedByType: ActorType;
  uploadedById: string | null;
  uploadedByName: string;
  createdAt: string;
}

export function formatAssetBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2).replace(/\.?0+$/, '')} MB`;
}

export function validateClientAssetFile(file: File): string | null {
  if (file.size <= 0) {
    return '所选文件为空，请选择有效图片文件';
  }
  if (file.size > MAX_ASSET_BYTES) {
    return `文件大小 ${formatAssetBytes(file.size)} 超过 10MB 限制`;
  }
  const lowerName = file.name.toLowerCase();
  const hasAllowedExt = ALLOWED_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
  const mimeAllowed =
    file.type !== '' &&
    (ALLOWED_ASSET_MIME_TYPES as readonly string[]).includes(file.type.toLowerCase());

  if (!mimeAllowed && !hasAllowedExt) {
    return '仅支持 PNG / JPEG / WebP / GIF / AVIF 格式图片';
  }
  if (file.type !== '' && !mimeAllowed) {
    return '仅支持 PNG / JPEG / WebP / GIF / AVIF 格式图片';
  }
  return null;
}

export function buildAssetMarkdownRef(
  asset: Pick<AssetItem, 'filename' | 'url' | 'markdownRef'>,
): string {
  if (asset.markdownRef && asset.markdownRef.trim()) {
    return asset.markdownRef;
  }
  const alt = asset.filename
    .replace(/\.[^.]+$/, '')
    .replace(/[\[\]\r\n]/g, '')
    .trim() || 'image';
  return `![${alt}](${asset.url})`;
}

export function buildAssetCollectionUrl(spaceSlug: string, documentId?: string | null): string {
  const base = `/api/spaces/${encodeURIComponent(spaceSlug)}/assets`;
  const trimmed = documentId?.trim();
  return trimmed ? `${base}?documentId=${encodeURIComponent(trimmed)}` : base;
}

export async function fetchAssets(
  spaceSlug: string,
  documentId?: string | null,
): Promise<AssetItem[]> {
  const res = await api<{ assets: AssetItem[] }>(
    buildAssetCollectionUrl(spaceSlug, documentId),
  );
  return res.assets;
}

export async function uploadAssetFile(
  spaceSlug: string,
  file: File,
  alt?: string,
  documentId?: string | null,
): Promise<{ asset: AssetItem; markdownRef: string }> {
  const form = new FormData();
  form.append('file', file);
  if (alt?.trim()) {
    form.append('alt', alt.trim());
  }
  if (documentId?.trim()) {
    form.append('documentId', documentId.trim());
  }

  const response = await fetch(`/api/spaces/${encodeURIComponent(spaceSlug)}/assets`, {
    method: 'POST',
    body: form,
    cache: 'no-store',
  });
  const data = (await response.json().catch(() => ({}))) as {
    asset?: AssetItem;
    markdownRef?: string;
    error?: string;
    message?: string;
  };
  if (!response.ok || !data.asset) {
    throw new ApiError(response.status, data);
  }
  return {
    asset: data.asset,
    markdownRef: data.markdownRef ?? buildAssetMarkdownRef(data.asset),
  };
}

export interface AssetReferences {
  pages: { title: string; url: string; spaceSlug: string }[];
  hiddenCount: number;
}

export async function fetchAssetReferences(spaceSlug: string, id: string): Promise<AssetReferences> {
  return api<AssetReferences>(
    `/api/spaces/${encodeURIComponent(spaceSlug)}/assets/${encodeURIComponent(id)}/references`,
  );
}

export async function deleteAssetItem(
  spaceSlug: string,
  id: string,
): Promise<{ deleted: true; id: string }> {
  return api<{ deleted: true; id: string }>(
    `/api/spaces/${encodeURIComponent(spaceSlug)}/assets/${encodeURIComponent(id)}`,
    'DELETE',
  );
}

/** Days a deleted image can still be restored. Mirrors `ASSET_TRASH_DAYS` on the server. */
export const ASSET_TRASH_DAYS = 30;

export interface DeletedAssetItem extends AssetItem {
  deletedAt: string;
  deletedByName: string | null;
  purgeAfter: string;
}

export async function fetchDeletedAssets(spaceSlug: string): Promise<DeletedAssetItem[]> {
  const res = await api<{ assets: DeletedAssetItem[] }>(
    `/api/spaces/${encodeURIComponent(spaceSlug)}/assets/trash`,
  );
  return res.assets;
}

export async function restoreAssetItem(spaceSlug: string, id: string): Promise<{ asset: AssetItem }> {
  return api<{ asset: AssetItem }>(
    `/api/spaces/${encodeURIComponent(spaceSlug)}/assets/${encodeURIComponent(id)}/restore`,
    'POST',
  );
}

// ---------------------------------------------------------------------------
// Global Asset Drawer state & Editor cursor insertion event bridge
// ---------------------------------------------------------------------------

export type AssetInsertHandler = (markdown: string) => void;

interface AssetDrawerSnapshot {
  open: boolean;
  insertHandler: AssetInsertHandler | null;
  documentId: string | null;
}

const SERVER_ASSET_DRAWER_SNAPSHOT: AssetDrawerSnapshot = {
  open: false,
  insertHandler: null,
  documentId: null,
};

let assetDrawerSnapshot: AssetDrawerSnapshot = {
  open: false,
  insertHandler: null,
  documentId: null,
};

const assetDrawerListeners = new Set<() => void>();

function notifyAssetDrawerListeners() {
  assetDrawerListeners.forEach((listener) => listener());
}

export function openAssetDrawer() {
  if (assetDrawerSnapshot.open) return;
  assetDrawerSnapshot = { ...assetDrawerSnapshot, open: true };
  notifyAssetDrawerListeners();
}

export function closeAssetDrawer() {
  if (!assetDrawerSnapshot.open) return;
  assetDrawerSnapshot = { ...assetDrawerSnapshot, open: false };
  notifyAssetDrawerListeners();
}

export function toggleAssetDrawer() {
  assetDrawerSnapshot = { ...assetDrawerSnapshot, open: !assetDrawerSnapshot.open };
  notifyAssetDrawerListeners();
}

export function registerAssetInsertHandler(handler: AssetInsertHandler | null): () => void {
  assetDrawerSnapshot = { ...assetDrawerSnapshot, insertHandler: handler };
  notifyAssetDrawerListeners();
  return () => {
    if (assetDrawerSnapshot.insertHandler === handler) {
      assetDrawerSnapshot = { ...assetDrawerSnapshot, insertHandler: null };
      notifyAssetDrawerListeners();
    }
  };
}

export function setAssetDrawerDocumentId(documentId: string | null | undefined): void {
  const next = documentId?.trim() || null;
  if (assetDrawerSnapshot.documentId === next) return;
  assetDrawerSnapshot = { ...assetDrawerSnapshot, documentId: next };
  notifyAssetDrawerListeners();
}

function subscribeAssetDrawer(listener: () => void) {
  assetDrawerListeners.add(listener);
  return () => {
    assetDrawerListeners.delete(listener);
  };
}

export function useAssetDrawerState(): AssetDrawerSnapshot {
  return useSyncExternalStore(
    subscribeAssetDrawer,
    () => assetDrawerSnapshot,
    () => SERVER_ASSET_DRAWER_SNAPSHOT,
  );
}

