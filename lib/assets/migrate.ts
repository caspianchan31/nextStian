import { createHash } from 'node:crypto';
import { asc } from 'drizzle-orm';
import { sanitizeErrorForLog } from '../auth/guard';
import type { AppDbOrTx } from '../db';
import { schema } from '../db';
import { EXT_BY_MIME } from './magic';
import { readAssetStream, writeAssetStream, type AssetStorageDriver } from './storage';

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

export function contentTypeFor(storageKey: string, recorded?: string): string {
  if (recorded) return recorded;
  const ext = storageKey.slice(storageKey.lastIndexOf('.') + 1).toLowerCase();
  const found = Object.entries(EXT_BY_MIME).find(([, value]) => value === ext);
  return found?.[0] ?? 'application/octet-stream';
}

/** The chunks of a web stream. Stopping early cancels the stream. */
export async function* streamChunks(body: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let done = false;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        done = true;
        return;
      }
      if (next.value && next.value.byteLength > 0) yield next.value;
    }
  } finally {
    if (!done) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export interface StreamDigest {
  bytes: number;
  sha256: string;
}

/** Passes chunks through unchanged while counting and hashing them; `digest()` is final after the last chunk. */
export function digestingStream(chunks: AsyncIterable<Uint8Array>): {
  chunks: AsyncGenerator<Uint8Array>;
  digest: () => StreamDigest;
} {
  const hash = createHash('sha256');
  let bytes = 0;
  let result: StreamDigest | null = null;
  async function* pass(): AsyncGenerator<Uint8Array> {
    for await (const chunk of chunks) {
      hash.update(chunk);
      bytes += chunk.byteLength;
      yield chunk;
    }
    result = { bytes, sha256: hash.digest('hex') };
  }
  return {
    chunks: pass(),
    digest: () => {
      if (!result) throw new Error('stream was not read to the end');
      return result;
    },
  };
}

/** Size and SHA-256 of a stored object, read as a stream. `null` when it does not exist. */
export async function digestStoredObject(driver: AssetStorageDriver, key: string): Promise<StreamDigest | null> {
  const stream = await readAssetStream(driver, key);
  if (!stream) return null;
  const reading = digestingStream(streamChunks(stream.body));
  for await (const _chunk of reading.chunks) {
    // Only the digest is needed.
  }
  return reading.digest();
}

/**
 * Streams one object from `source` to `target` and returns what was read. Never holds the whole
 * object. `null` when the source object does not exist.
 */
export async function copyStoredObject(
  source: AssetStorageDriver,
  target: AssetStorageDriver,
  key: string,
  mimeType: string,
): Promise<StreamDigest | null> {
  const stream = await readAssetStream(source, key);
  if (!stream) return null;
  const reading = digestingStream(streamChunks(stream.body));
  await writeAssetStream(target, key, reading.chunks, mimeType, { sizeHint: stream.size });
  return reading.digest();
}

async function copyOne(
  source: AssetStorageDriver,
  target: AssetStorageDriver,
  item: { storageKey: string; kind: 'asset' | 'purge'; sha256?: string; mimeType?: string },
  dryRun: boolean,
): Promise<AssetCopyResult> {
  const base = { storageKey: item.storageKey, kind: item.kind };
  try {
    const found = await digestStoredObject(source, item.storageKey);
    if (!found) return { ...base, status: 'missing', detail: 'not found in source' };
    const expected = item.sha256 ?? found.sha256;
    if (found.sha256 !== expected) {
      return { ...base, status: 'mismatch', detail: 'source checksum differs from the recorded checksum' };
    }

    const existing = await digestStoredObject(target, item.storageKey);
    if (existing && existing.sha256 === expected && existing.bytes === found.bytes) return { ...base, status: 'present' };
    if (dryRun) return { ...base, status: 'would_copy' };

    const copied = await copyStoredObject(source, target, item.storageKey, contentTypeFor(item.storageKey, item.mimeType));
    if (!copied) return { ...base, status: 'missing', detail: 'not found in source' };
    if (copied.sha256 !== expected) {
      return { ...base, status: 'mismatch', detail: 'source changed while copying' };
    }
    const written = await digestStoredObject(target, item.storageKey);
    if (!written) return { ...base, status: 'mismatch', detail: 'not readable from target after copy' };
    if (written.sha256 !== expected || written.bytes !== found.bytes) {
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
