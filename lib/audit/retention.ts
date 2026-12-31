import { and, lt, ne } from 'drizzle-orm';
import { sanitizeErrorForLog } from '../auth/guard';
import { ensureDbReady, schema } from '../db';
import { recordAuditEventSafe } from './service';

export const AUDIT_RETENTION_MIN_DAYS = 30;
const AUDIT_RETENTION_MAX_DAYS = 3650;
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Retention is an operator setting, so that a space manager cannot shorten it to erase evidence.
 * Unset keeps everything, and so does a value out of range.
 */
export function auditRetentionDays(): number | null {
  const raw = process.env.NEXTSTIAN_AUDIT_RETENTION_DAYS?.trim();
  if (!raw) return null;
  const days = Number(raw);
  if (Number.isSafeInteger(days) && days >= AUDIT_RETENTION_MIN_DAYS && days <= AUDIT_RETENTION_MAX_DAYS) return days;
  console.error(
    `[audit] NEXTSTIAN_AUDIT_RETENTION_DAYS must be ${AUDIT_RETENTION_MIN_DAYS}-${AUDIT_RETENTION_MAX_DAYS}; nothing is deleted`,
  );
  return null;
}

/** Deletes audit events and closed access reviews older than the retention window. */
export async function purgeAuditEvents(now = new Date()): Promise<{ events: number; reviews: number }> {
  const days = auditRetentionDays();
  if (days === null) return { events: 0, reviews: 0 };
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const db = await ensureDbReady();
  const events = await db
    .delete(schema.auditEvents)
    .where(lt(schema.auditEvents.createdAt, cutoff))
    .returning({ id: schema.auditEvents.id });
  const reviews = await db
    .delete(schema.accessReviews)
    .where(and(ne(schema.accessReviews.status, 'open'), lt(schema.accessReviews.createdAt, cutoff)))
    .returning({ id: schema.accessReviews.id });
  const result = { events: events.length, reviews: reviews.length };
  if (result.events > 0 || result.reviews > 0) {
    await recordAuditEventSafe(db, {
      spaceId: null,
      actorType: 'system',
      eventType: 'audit.purged',
      targetType: 'site',
      metadata: { retentionDays: days, ...result },
    });
  }
  return result;
}

export function startAuditRetentionSweeper(): void {
  if (auditRetentionDays() === null) return;
  const run = () =>
    void purgeAuditEvents().catch((error) => console.error('[audit] retention_failed', sanitizeErrorForLog(error)));
  setInterval(run, SWEEP_INTERVAL_MS).unref();
  setTimeout(run, 60_000).unref();
}
