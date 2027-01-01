import { and, eq, gt, inArray, isNotNull, isNull, lte } from 'drizzle-orm';
import { notify } from '../collab/store';
import { ensureDbReady, schema } from '../db';
import { sanitizeErrorForLog } from './guard';
import { effectiveSpaceRole, isValidUserRole } from './types';

const DAY_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
/** How long before expiry the key owner gets an inbox notice. */
export const KEY_EXPIRY_NOTICE_DAYS = 7;

/**
 * Tells each owner once about a key that expires within the notice window. The dedupe key names
 * the expiry, so a rotated key, which gets a new expiry, is announced again when it nears its end.
 */
export async function remindExpiringKeys(now = new Date()): Promise<number> {
  const db = await ensureDbReady();
  const keys = await db
    .select({
      id: schema.apiKeys.id,
      userId: schema.apiKeys.userId,
      spaceIds: schema.apiKeys.spaceIds,
      expiresAt: schema.apiKeys.expiresAt,
      userRole: schema.user.role,
    })
    .from(schema.apiKeys)
    .innerJoin(schema.user, eq(schema.apiKeys.userId, schema.user.id))
    .where(
      and(
        isNull(schema.apiKeys.revokedAt),
        isNull(schema.user.disabledAt),
        isNotNull(schema.apiKeys.expiresAt),
        gt(schema.apiKeys.expiresAt, now),
        lte(schema.apiKeys.expiresAt, new Date(now.getTime() + KEY_EXPIRY_NOTICE_DAYS * DAY_MS)),
      ),
    );
  if (keys.length === 0) return 0;
  const memberships = await db
    .select({ userId: schema.spaceMembers.userId, spaceId: schema.spaceMembers.spaceId, role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(inArray(schema.spaceMembers.userId, [...new Set(keys.map((key) => key.userId))]));
  const spaces = await db.select({ id: schema.spaces.id }).from(schema.spaces);

  let sent = 0;
  for (const key of keys) {
    // The inbox only shows a notice filed under a space its reader takes part in.
    const userRole = isValidUserRole(key.userRole) ? key.userRole : 'member';
    const roleIn = (spaceId: string) =>
      memberships.find((row) => row.userId === key.userId && row.spaceId === spaceId)?.role ?? null;
    const visible = (spaceId: string) => effectiveSpaceRole(userRole, roleIn(spaceId)) !== null;
    const bound = Array.isArray(key.spaceIds) ? key.spaceIds : [];
    const spaceId =
      bound.find((id) => spaces.some((space) => space.id === id) && visible(id)) ??
      spaces.find((space) => visible(space.id))?.id;
    if (!spaceId) continue;
    const expiresAt = key.expiresAt!.toISOString();
    await notify(db, {
      userIds: [key.userId],
      spaceId,
      type: 'api_key_expiry',
      sourceId: key.id,
      actorName: 'system',
      metadata: { expiresAt },
      dedupeKey: `api-key-expiry:${key.id}:${expiresAt}`,
    });
    sent += 1;
  }
  return sent;
}

export function startKeyExpiryReminder(): void {
  const run = () =>
    void remindExpiringKeys().catch((error) => console.error('[keys] expiry_reminder_failed', sanitizeErrorForLog(error)));
  setInterval(run, SWEEP_INTERVAL_MS).unref();
  setTimeout(run, 60_000).unref();
}
