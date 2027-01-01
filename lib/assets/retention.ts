import { asc, eq, lte, sql } from 'drizzle-orm';
import { sanitizeErrorForLog } from '../auth/guard';
import { ensureDbReady, schema, type AppDbOrTx } from '../db';
import { expireUnusedPendingAssets } from './pending';
import { ASSET_TRASH_DAYS } from './service';
import { getAssetStorageDriver, removeStaleTempFiles, resolveAssetCacheDir, resolveAssetsDir } from './storage';

const DAY_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Unfinished multipart uploads older than this are aborted; a live upload finishes well within it. */
export const STALE_MULTIPART_UPLOAD_MS = 6 * 60 * 60 * 1000;
const PURGE_BATCH = 200;

/**
 * Queues stored objects for removal after the trash window. Call inside the transaction that
 * drops their rows, so a committed delete always leaves a queue entry behind.
 */
export async function queueAssetPurges(db: AppDbOrTx, storageKeys: string[], purgeAfter: Date): Promise<void> {
  if (storageKeys.length === 0) return;
  await db
    .insert(schema.assetPurges)
    .values(storageKeys.map((storageKey) => ({ storageKey, purgeAfter })))
    .onConflictDoNothing();
}

export function assetPurgeAfter(now = new Date()): Date {
  return new Date(now.getTime() + ASSET_TRASH_DAYS * DAY_MS);
}

/**
 * Removes assets deleted more than {@link ASSET_TRASH_DAYS} days ago and queued objects that are due.
 * A failed object delete stays queued and is retried on the next run.
 */
export async function purgeDeletedAssets(now = new Date()): Promise<{ expired: number; removed: number; failed: number }> {
  const db = await ensureDbReady();
  const cutoff = new Date(now.getTime() - ASSET_TRASH_DAYS * DAY_MS);

  const expired = await db.transaction(async (tx) => {
    const rows = await tx
      .delete(schema.assets)
      .where(lte(schema.assets.deletedAt, cutoff))
      .returning({ storageKey: schema.assets.storageKey });
    await queueAssetPurges(tx, rows.map((row) => row.storageKey), now);
    return rows.length;
  });

  const due = await db
    .select({ storageKey: schema.assetPurges.storageKey })
    .from(schema.assetPurges)
    .where(lte(schema.assetPurges.purgeAfter, now))
    .orderBy(asc(schema.assetPurges.purgeAfter))
    .limit(PURGE_BATCH);

  let removed = 0;
  let failed = 0;
  if (due.length > 0) {
    const driver = getAssetStorageDriver();
    for (const { storageKey } of due) {
      try {
        await driver.delete(storageKey);
        await db.delete(schema.assetPurges).where(eq(schema.assetPurges.storageKey, storageKey));
        removed += 1;
      } catch (error) {
        failed += 1;
        console.error('[assets] purge_failed', sanitizeErrorForLog(error));
        await db
          .update(schema.assetPurges)
          .set({ attempts: sql`${schema.assetPurges.attempts} + 1` })
          .where(eq(schema.assetPurges.storageKey, storageKey));
      }
    }
  }
  return { expired, removed, failed };
}

/** Aborts unfinished multipart uploads left by uploads that were cut off, for stores without lifecycle rules. */
export async function abortStaleMultipartUploads(now = new Date()): Promise<number> {
  const driver = getAssetStorageDriver();
  return (await driver.abortStaleUploads?.(new Date(now.getTime() - STALE_MULTIPART_UPLOAD_MS))) ?? 0;
}

export function startAssetPurgeSweeper(): void {
  // Uploads cut off by a restart leave temp files in the local store and cache; clear those over an hour old.
  void Promise.all([removeStaleTempFiles(resolveAssetsDir()), removeStaleTempFiles(resolveAssetCacheDir())])
    .then(([stored, cached]) => {
      const removed = stored + cached;
      if (removed > 0) console.log(`[assets] removed ${removed} stale upload temp file(s)`);
    })
    .catch((error) => console.error('[assets] temp_sweep_failed', sanitizeErrorForLog(error)));
  const run = () =>
    void ensureDbReady()
      .then((db) => expireUnusedPendingAssets(db))
      .then(() => purgeDeletedAssets())
      .catch((error) => console.error('[assets] purge_sweep_failed', sanitizeErrorForLog(error)))
      .then(() => abortStaleMultipartUploads())
      .then((aborted) => {
        if (aborted) console.log(`[assets] aborted ${aborted} stale multipart upload(s)`);
      })
      .catch((error) => console.error('[assets] multipart_sweep_failed', sanitizeErrorForLog(error)));
  setInterval(run, SWEEP_INTERVAL_MS).unref();
  setTimeout(run, 60_000).unref();
}
