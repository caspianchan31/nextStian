import { and, asc, eq, inArray, isNotNull, lt } from 'drizzle-orm';
import { principalAuditActor, recordAuditEventSafe } from '../audit/service';
import { sanitizeErrorForLog } from '../auth/guard';
import { canManageSpace, type Principal } from '../auth/types';
import { ensureDbReady, schema } from '../db';
import type { AppDbOrTx } from '../db/types';
import { DocsError } from '../errors';
import { findParticipantSpace, loadSpacePages, notFound, pageAllows, requireHuman } from './access';
import { bundleAllows, loadBundles } from './reviews';
import {
  RETENTION_MAX_DAYS,
  RETENTION_MIN_DAYS,
  type CollaborationSettings,
  type PurgeResult,
} from './types';

const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

async function openManagedSpace(principal: Principal, slug: string) {
  requireHuman(principal);
  const db = await ensureDbReady();
  const found = await findParticipantSpace(db, principal, { slug });
  if (!found) throw notFound();
  if (!canManageSpace(principal, found.memberRole)) {
    throw new DocsError('forbidden', 'Space management permission required');
  }
  return { db, principal, ...found };
}

async function readSettings(db: AppDbOrTx, spaceId: string): Promise<CollaborationSettings> {
  const [row] = await db
    .select()
    .from(schema.collaborationSettings)
    .where(eq(schema.collaborationSettings.spaceId, spaceId))
    .limit(1);
  return {
    retentionDays: row?.retentionDays ?? null,
    updatedByName: row?.updatedByName ?? null,
    updatedAt: row?.updatedAt.toISOString() ?? null,
  };
}

export async function getCollaborationSettings(principal: Principal, slug: string): Promise<CollaborationSettings> {
  const { db, space } = await openManagedSpace(principal, slug);
  return readSettings(db, space.id);
}

export async function setCollaborationSettings(
  principal: Principal,
  slug: string,
  input: { retentionDays?: unknown },
): Promise<CollaborationSettings> {
  const days = input.retentionDays;
  if (
    days !== null &&
    (typeof days !== 'number' || !Number.isSafeInteger(days) || days < RETENTION_MIN_DAYS || days > RETENTION_MAX_DAYS)
  ) {
    throw new DocsError('bad_request', `"retentionDays" must be null or ${RETENTION_MIN_DAYS}-${RETENTION_MAX_DAYS}`);
  }
  const { db, space, principal: user } = await openManagedSpace(principal, slug);
  const value = { retentionDays: days, updatedByName: user.name, updatedAt: new Date() };
  await db
    .insert(schema.collaborationSettings)
    .values({ spaceId: space.id, ...value })
    .onConflictDoUpdate({ target: schema.collaborationSettings.spaceId, set: value });
  await recordAuditEventSafe(db, {
    spaceId: space.id,
    ...principalAuditActor(user),
    eventType: 'collaboration.retention_changed',
    targetType: 'space',
    targetId: space.id,
    metadata: { retentionDays: days },
  });
  return readSettings(db, space.id);
}

/** Deletes finished discussion older than the window. Open threads and reviews are never touched. */
export async function purgeSpace(db: AppDbOrTx, spaceId: string, days: number, now = new Date()): Promise<PurgeResult> {
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  return db.transaction(async (tx) => {
    const threads = await tx
      .delete(schema.commentThreads)
      .where(
        and(
          eq(schema.commentThreads.spaceId, spaceId),
          eq(schema.commentThreads.status, 'resolved'),
          lt(schema.commentThreads.updatedAt, cutoff),
        ),
      )
      .returning({ id: schema.commentThreads.id });
    const bundles = await tx
      .delete(schema.reviewBundles)
      .where(
        and(
          eq(schema.reviewBundles.spaceId, spaceId),
          eq(schema.reviewBundles.status, 'closed'),
          lt(schema.reviewBundles.closedAt, cutoff),
        ),
      )
      .returning({ id: schema.reviewBundles.id });
    const events = await tx
      .delete(schema.reviewEvents)
      .where(and(eq(schema.reviewEvents.spaceId, spaceId), lt(schema.reviewEvents.createdAt, cutoff)))
      .returning({ id: schema.reviewEvents.id });
    const notifications = await tx
      .delete(schema.notifications)
      .where(and(eq(schema.notifications.spaceId, spaceId), lt(schema.notifications.createdAt, cutoff)))
      .returning({ id: schema.notifications.id });
    return {
      threads: threads.length,
      bundles: bundles.length,
      events: events.length,
      notifications: notifications.length,
    };
  });
}

export async function purgeNow(principal: Principal, slug: string): Promise<PurgeResult> {
  const { db, space, principal: user } = await openManagedSpace(principal, slug);
  const { retentionDays } = await readSettings(db, space.id);
  if (retentionDays === null) throw new DocsError('bad_request', 'Set a retention period first');
  const result = await purgeSpace(db, space.id, retentionDays);
  await recordAuditEventSafe(db, {
    spaceId: space.id,
    ...principalAuditActor(user),
    eventType: 'collaboration.purged',
    targetType: 'space',
    targetId: space.id,
    metadata: { retentionDays, ...result },
  });
  return result;
}

export async function sweepRetention(now = new Date()): Promise<void> {
  const db = await ensureDbReady();
  const rows = await db
    .select()
    .from(schema.collaborationSettings)
    .where(isNotNull(schema.collaborationSettings.retentionDays));
  for (const row of rows) await purgeSpace(db, row.spaceId, row.retentionDays!, now);
}

export function startRetentionSweeper(): void {
  const run = () =>
    void sweepRetention().catch((error) => console.error('[collab] retention_failed', sanitizeErrorForLog(error)));
  setInterval(run, SWEEP_INTERVAL_MS).unref();
  setTimeout(run, 60_000).unref();
}

/** Comments, reviews and their events, filtered by the same page ACL as reading them. */
export async function exportCollaboration(principal: Principal, slug: string) {
  const { db, space, memberRole, principal: user } = await openManagedSpace(principal, slug);
  const pages = await loadSpacePages(db, space);
  const readable = (documentId: string) => pageAllows(pages, user, memberRole, documentId);

  const threads = (
    await db
      .select()
      .from(schema.commentThreads)
      .where(eq(schema.commentThreads.spaceId, space.id))
      .orderBy(asc(schema.commentThreads.createdAt))
  ).filter((thread) => readable(thread.documentId));
  const comments = threads.length
    ? await db
        .select()
        .from(schema.comments)
        .where(inArray(schema.comments.threadId, threads.map((thread) => thread.id)))
        .orderBy(asc(schema.comments.createdAt))
    : [];
  const bundles = (
    await loadBundles(
      db,
      await db
        .select()
        .from(schema.reviewBundles)
        .where(eq(schema.reviewBundles.spaceId, space.id))
        .orderBy(asc(schema.reviewBundles.createdAt)),
    )
  ).filter((loaded) => bundleAllows(pages, user, memberRole, loaded));
  const reviewers = bundles.length
    ? await db
        .select()
        .from(schema.reviewReviewers)
        .where(inArray(schema.reviewReviewers.bundleId, bundles.map((loaded) => loaded.bundle.id)))
    : [];
  const visibleBundles = new Set(bundles.map((loaded) => loaded.bundle.id));
  const events = (
    await db
      .select()
      .from(schema.reviewEvents)
      .where(eq(schema.reviewEvents.spaceId, space.id))
      .orderBy(asc(schema.reviewEvents.createdAt))
  ).filter(
    (event) =>
      (!event.documentId || readable(event.documentId)) && (!event.bundleId || visibleBundles.has(event.bundleId)),
  );
  await recordAuditEventSafe(db, {
    spaceId: space.id,
    ...principalAuditActor(user),
    eventType: 'collaboration.exported',
    targetType: 'space',
    targetId: space.id,
  });

  return {
    exportedAt: new Date().toISOString(),
    space: { id: space.id, slug: space.slug },
    retentionDays: (await readSettings(db, space.id)).retentionDays,
    threads: threads.map(({ createdBy: _createdBy, statusSeq: _statusSeq, spaceId: _spaceId, ...thread }) => ({
      ...thread,
      page: {
        id: thread.documentId,
        title: pages.all.get(thread.documentId)!.title,
        path: pages.all.get(thread.documentId)!.path,
      },
      comments: comments
        .filter((comment) => comment.threadId === thread.id)
        .map(({ requestId: _requestId, spaceId: _space, threadId: _thread, ...comment }) => comment),
    })),
    reviews: bundles.map((loaded) => ({
      id: loaded.bundle.id,
      title: loaded.bundle.title,
      note: loaded.bundle.note,
      status: loaded.bundle.status,
      createdByName: loaded.bundle.createdByName,
      createdAt: loaded.bundle.createdAt,
      closedAt: loaded.bundle.closedAt,
      items: loaded.items.map(({ documentId, proposalId, fromVersion, toVersion }) => ({
        documentId,
        proposalId,
        fromVersion,
        toVersion,
      })),
      reviewers: reviewers
        .filter((reviewer) => reviewer.bundleId === loaded.bundle.id)
        .map(({ userId, status, note, decidedAt }) => ({ userId, status, note, decidedAt })),
    })),
    events: events.map(({ spaceId: _spaceId, ...event }) => event),
  };
}
