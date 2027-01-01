import { createHash } from 'node:crypto';
import { asc } from 'drizzle-orm';
import { sanitizeErrorForLog } from '../auth/guard';
import type { AppDbOrTx } from '../db';
import { schema } from '../db';
import type { AssetStorageDriver } from './storage';

export type AssetCopyStatus = 'copied' | 'present' | 'would_copy' | 'missing' | 'mismatch' | 'error';

export interface AssetCopyResult {
  storageKey: string;
  /** `asset` rows carry a recorded checksum; `purge` entries are files still waiting for removal. */
  kind: 'asset' | 'purge';
  status: AssetCopyStatus;
  detail?: string;
}

export interface AssetMigrationReport {
  total: number;
  copied: number;
  present: number;
  failed: number;
  results: AssetCopyResult[];
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function contentTypeFor(storageKey: string, recorded?: string): string {
  if (recorded) return recorded;
  const ext = storageKey.slice(storageKey.lastIndexOf('.') + 1).toLowerCase();
  const byExt: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' };
  return byExt[ext] ?? 'application/octet-stream';
}

async function copyOne(
  source: AssetStorageDriver,
  target: AssetStorageDriver,
  item: { storageKey: string; kind: 'asset' | 'purge'; sha256?: string; mimeType?: string },
  dryRun: boolean,
): Promise<AssetCopyResult> {
  const base = { storageKey: item.storageKey, kind: item.kind };
  try {
    const bytes = await source.get(item.storageKey);
    if (!bytes) return { ...base, status: 'missing', detail: 'not found in source' };
    const expected = item.sha256 ?? sha256Hex(bytes);
    if (sha256Hex(bytes) !== expected) {
      return { ...base, status: 'mismatch', detail: 'source checksum differs from the recorded checksum' };
    }

    const existing = await target.get(item.storageKey);
    if (existing && sha256Hex(existing) === expected) return { ...base, status: 'present' };
    if (dryRun) return { ...base, status: 'would_copy' };

    await target.put(item.storageKey, bytes, contentTypeFor(item.storageKey, item.mimeType));
    const written = await target.get(item.storageKey);
    if (!written) return { ...base, status: 'mismatch', detail: 'not readable from target after copy' };
    if (sha256Hex(written) !== expected) {
      return { ...base, status: 'mismatch', detail: 'target checksum differs after copy' };
    }
    return { ...base, status: 'copied' };
  } catch (error) {
    return { ...base, status: 'error', detail: sanitizeErrorForLog(error) };
  }
}

/**
 * Copies every stored asset object from `source` to `target` and reads each copy back to compare
 * SHA-256 checksums. Never deletes anything from `source`. Soft-deleted assets and files waiting
 * for removal are copied too, so the trash window survives a switch of storage.
 * A queued file that is already gone from `source` is reported as `missing` but is not a failure.
 */
export async function migrateAssetObjects(
  db: AppDbOrTx,
  source: AssetStorageDriver,
  target: AssetStorageDriver,
  options: { dryRun?: boolean; concurrency?: number; onResult?: (result: AssetCopyResult) => void } = {},
): Promise<AssetMigrationReport> {
  const assetRows = await db
    .select({ storageKey: schema.assets.storageKey, sha256: schema.assets.sha256, mimeType: schema.assets.mimeType })
    .from(schema.assets)
    .orderBy(asc(schema.assets.storageKey));
  const purgeRows = await db
    .select({ storageKey: schema.assetPurges.storageKey })
    .from(schema.assetPurges)
    .orderBy(asc(schema.assetPurges.storageKey));

  const seen = new Set<string>();
  const items: Array<{ storageKey: string; kind: 'asset' | 'purge'; sha256?: string; mimeType?: string }> = [];
  for (const row of assetRows) {
    if (seen.has(row.storageKey)) continue;
    seen.add(row.storageKey);
    items.push({ ...row, kind: 'asset' });
  }
  for (const row of purgeRows) {
    if (seen.has(row.storageKey)) continue;
    seen.add(row.storageKey);
    items.push({ storageKey: row.storageKey, kind: 'purge' });
  }

  const results: AssetCopyResult[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 4, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      const result = await copyOne(source, target, items[index], options.dryRun === true);
      results[index] = result;
      options.onResult?.(result);
    }
  });
  await Promise.all(workers);

  const isFailure = (result: AssetCopyResult) =>
    result.status === 'mismatch' || result.status === 'error' || (result.status === 'missing' && result.kind === 'asset');
  return {
    total: results.length,
    copied: results.filter((result) => result.status === 'copied').length,
    present: results.filter((result) => result.status === 'present').length,
    failed: results.filter(isFailure).length,
    results,
  };
}
