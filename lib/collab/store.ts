import { randomUUID } from 'node:crypto';
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Principal } from '../auth/types';
import { schema } from '../db';
import type { AppDbOrTx } from '../db/types';
import { DocsError } from '../errors';
import type { NotificationType } from './types';

export const newId = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`;

export function pgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth++) {
    const err = current as { code?: unknown; cause?: unknown };
    if (typeof err.code === 'string' && err.code.length > 0) return err.code;
    current = err.cause;
  }
  return undefined;
}

export function cleanText(value: unknown, field: string, max: number, required = true): string {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string' || value.includes('\0')) throw new DocsError('bad_request', `Invalid "${field}"`);
  const text = value.trim();
  if (required && !text) throw new DocsError('bad_request', `"${field}" is required`);
  if (text.length > max) throw new DocsError('bad_request', `"${field}" is longer than ${max} characters`);
  return text;
}

export function cleanIds(value: unknown, field: string, max: number): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new DocsError('bad_request', `"${field}" must be an array`);
  const ids = [...new Set(value.map((entry) => cleanText(entry, field, 128)))];
  if (ids.length > max) throw new DocsError('bad_request', `"${field}" accepts at most ${max} entries`);
  return ids;
}

/** Client-chosen key that makes a retried submit return the first result. */
export function cleanRequestId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(value)) {
    throw new DocsError('bad_request', '"requestId" must be 8-64 letters, digits, "-" or "_"');
  }
  return value;
}

export async function recordReviewEvent(
  db: AppDbOrTx,
  principal: Principal,
  event: {
    spaceId: string;
    eventType: string;
    documentId?: string | null;
    bundleId?: string | null;
    threadId?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  await db.insert(schema.reviewEvents).values({
    ...event,
    id: newId('rev'),
    actorId: principal.actor.id,
    actorName: principal.actor.name,
  });
}

/** One notification per `(user, dedupeKey)`, however often the caller retries. */
export async function notify(
  db: AppDbOrTx,
  input: {
    userIds: readonly string[];
    spaceId: string;
    type: NotificationType;
    sourceId: string;
    actorName: string;
    dedupeKey: string;
    metadata?: Record<string, string>;
  },
): Promise<void> {
  const { userIds, ...row } = input;
  if (userIds.length === 0) return;
  // A removed account can still be named as a requester or key owner.
  const recipients = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(inArray(schema.user.id, [...new Set(userIds)]));
  if (recipients.length === 0) return;
  await db
    .insert(schema.notifications)
    .values(recipients.map((recipient) => ({ ...row, id: newId('ntf'), userId: recipient.id })))
    .onConflictDoUpdate({
      target: [schema.notifications.userId, schema.notifications.dedupeKey],
      set: { revokedAt: null, readAt: null, createdAt: sql`now()`, actorName: input.actorName },
      setWhere: isNotNull(schema.notifications.revokedAt),
    });
}

export async function revokeNotifications(
  db: AppDbOrTx,
  input: { type: NotificationType; sourceId: string; userId?: string },
): Promise<void> {
  await db
    .update(schema.notifications)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(schema.notifications.type, input.type),
        eq(schema.notifications.sourceId, input.sourceId),
        input.userId ? eq(schema.notifications.userId, input.userId) : undefined,
        isNull(schema.notifications.revokedAt),
      ),
    );
}
