import { randomUUID } from 'node:crypto';
import { and, asc, count, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { principalAuditActor, recordAuditEventSafe, type AuditEventInput } from '../audit/service';
import { canAssignSpaceRole, canManageSpace, type Principal } from '../auth/types';
import { ensureDbReady, schema } from '../db';
import type { AppDbOrTx, AppTx } from '../db/types';
import { DocsError } from '../errors';
import { activeEntriesForKeys, clearDirectWritesTx } from '../docs/direct-write';
import { realtimeAccessChanged } from '../realtime/hooks';
import { isExpired } from './expiry';
import { loadMemberRole, openManagedSpace } from './managed-space';

type ItemRow = typeof schema.accessReviewItems.$inferSelect;
type Outcome = NonNullable<ItemRow['outcome']>;

const reviewNotFound = () => new DocsError('not_found', 'Access review not found');
const iso = (date: Date | null) => date?.toISOString() ?? null;
const sameTime = (left: Date | null, right: Date | null) => left?.getTime() === right?.getTime();

/** Who answers for a key and what it can do in this space. Other spaces' settings are left out. */
function keyState(key: typeof schema.apiKeys.$inferSelect, spaceId: string): string {
  const prefixes = key.pathPrefixes.filter((prefix) => !prefix.startsWith('space:') || prefix.startsWith(`space:${spaceId}:`));
  return JSON.stringify([key.userId, [...key.scopes].sort(), key.writeMode, prefixes.sort()]);
}

async function summarize(db: AppDbOrTx, reviews: (typeof schema.accessReviews.$inferSelect)[]) {
  const ids = reviews.map((review) => review.id);
  const counts = ids.length
    ? await db
        .select({
          reviewId: schema.accessReviewItems.reviewId,
          total: count(),
          pending: sql<number>`count(*) filter (where ${schema.accessReviewItems.decision} is null)::int`,
        })
        .from(schema.accessReviewItems)
        .where(inArray(schema.accessReviewItems.reviewId, ids))
        .groupBy(schema.accessReviewItems.reviewId)
    : [];
  const byId = new Map(counts.map((row) => [row.reviewId, row]));
  return reviews.map((review) => ({
    id: review.id,
    status: review.status,
    createdByName: review.createdByName,
    createdAt: review.createdAt.toISOString(),
    completedByName: review.completedByName,
    completedAt: iso(review.completedAt),
    itemCount: Number(byId.get(review.id)?.total ?? 0),
    pendingCount: Number(byId.get(review.id)?.pending ?? 0),
  }));
}

async function loadReview(db: AppDbOrTx, spaceId: string, reviewId: string) {
  const [review] = await db
    .select()
    .from(schema.accessReviews)
    .where(and(eq(schema.accessReviews.id, reviewId), eq(schema.accessReviews.spaceId, spaceId)))
    .limit(1);
  if (!review) throw reviewNotFound();
  return review;
}

async function detail(db: AppDbOrTx, spaceId: string, reviewId: string) {
  const [summary] = await summarize(db, [await loadReview(db, spaceId, reviewId)]);
  const items = await db
    .select()
    .from(schema.accessReviewItems)
    .where(eq(schema.accessReviewItems.reviewId, reviewId))
    .orderBy(asc(schema.accessReviewItems.kind), asc(schema.accessReviewItems.subjectName), asc(schema.accessReviewItems.id));
  const writing = await keyWriting(db, spaceId, items.filter((item) => item.kind === 'api_key').map((item) => item.subjectId));
  return {
    ...summary,
    items: items.map(({ reviewId: _reviewId, grantState: _grantState, expiresAt, lastUsedAt, ...item }) => ({
      ...item,
      expiresAt: iso(expiresAt),
      lastUsedAt: iso(lastUsedAt),
      ...(item.kind === 'api_key' ? (writing.get(item.subjectId) ?? {}) : {}),
    })),
  };
}

/**
 * How each key writes in this space right now: its write mode and, for proposal mode, the folders
 * and pages it may still write directly. Live values, so a reviewer never sees a stale "proposal".
 */
async function keyWriting(db: AppDbOrTx, spaceId: string, keyIds: readonly string[]) {
  const result = new Map<string, { writeMode: 'direct' | 'propose'; directWrite: string[] }>();
  if (keyIds.length === 0) return result;
  const keys = await db
    .select({ id: schema.apiKeys.id, userId: schema.apiKeys.userId, writeMode: schema.apiKeys.writeMode })
    .from(schema.apiKeys)
    .where(inArray(schema.apiKeys.id, [...keyIds]));
  const proposing = keys.filter((key) => key.writeMode === 'propose');
  const entries = await activeEntriesForKeys(db, proposing, spaceId);
  const pageIds = [...new Set([...entries.values()].flat().flatMap((entry) => (entry.documentId ? [entry.documentId] : [])))];
  const pages = pageIds.length
    ? await db
        .select({ id: schema.documents.id, title: schema.documents.title })
        .from(schema.documents)
        .where(and(inArray(schema.documents.id, pageIds), isNull(schema.documents.deletedAt)))
    : [];
  for (const key of keys) {
    const labels = (entries.get(key.id) ?? []).flatMap((entry) => {
      if (entry.targetType === 'folder') return entry.folder ? [`${entry.folder}/`] : [];
      const page = pages.find((row) => row.id === entry.documentId);
      return page ? [`《${page.title}》`] : [];
    });
    result.set(key.id, { writeMode: key.writeMode === 'propose' ? 'propose' : 'direct', directWrite: labels });
  }
  return result;
}

export async function listAccessReviews(principal: Principal, slug: string) {
  const db = await ensureDbReady();
  const { space } = await openManagedSpace(db, principal, slug);
  const reviews = await db
    .select()
    .from(schema.accessReviews)
    .where(eq(schema.accessReviews.spaceId, space.id))
    .orderBy(desc(schema.accessReviews.createdAt))
    .limit(50);
  return summarize(db, reviews);
}

export async function getAccessReview(principal: Principal, slug: string, reviewId: string) {
  const db = await ensureDbReady();
  const { space } = await openManagedSpace(db, principal, slug);
  return detail(db, space.id, reviewId);
}

/** Everything that currently grants access to the space: members, page grants and API keys. */
async function snapshot(tx: AppTx, spaceId: string): Promise<Omit<ItemRow, 'id' | 'reviewId' | 'decision' | 'outcome'>[]> {
  const blank = {
    documentId: null,
    pageTitle: null,
    source: null,
    expiresAt: null,
    grantState: null,
    ownerName: null,
    lastUsedAt: null,
  };
  const members = await tx
    .select({
      userId: schema.spaceMembers.userId,
      role: schema.spaceMembers.role,
      source: schema.spaceMembers.source,
      expiresAt: schema.spaceMembers.expiresAt,
      name: schema.user.name,
      email: schema.user.email,
    })
    .from(schema.spaceMembers)
    .innerJoin(schema.user, eq(schema.spaceMembers.userId, schema.user.id))
    .where(eq(schema.spaceMembers.spaceId, spaceId));
  const keys = await tx
    .select({ key: schema.apiKeys, ownerName: schema.user.name })
    .from(schema.apiKeys)
    .innerJoin(schema.user, eq(schema.apiKeys.userId, schema.user.id))
    .where(and(isNull(schema.apiKeys.revokedAt), isNull(schema.user.disabledAt)));
  const pageGrants = await tx
    .select({
      grant: schema.documentPermissions,
      pageTitle: schema.documents.title,
      userName: schema.user.name,
      keyName: schema.apiKeys.name,
    })
    .from(schema.documentPermissions)
    .innerJoin(schema.documents, eq(schema.documentPermissions.documentId, schema.documents.id))
    .leftJoin(schema.user, eq(schema.documentPermissions.subjectId, schema.user.id))
    .leftJoin(schema.apiKeys, eq(schema.documentPermissions.subjectId, schema.apiKeys.id))
    .where(and(eq(schema.documentPermissions.spaceId, spaceId), isNull(schema.documents.deletedAt)));

  return [
    ...members.map((member) => ({
      ...blank,
      kind: 'member' as const,
      subjectType: 'user' as const,
      subjectId: member.userId,
      subjectName: `${member.name} · ${member.email}`,
      role: member.role,
      source: member.source,
      expiresAt: member.expiresAt,
    })),
    ...pageGrants.map(({ grant, pageTitle, userName, keyName }) => ({
      ...blank,
      kind: 'page_grant' as const,
      subjectType: grant.subjectType,
      subjectId: grant.subjectId,
      subjectName: (grant.subjectType === 'user' ? userName : keyName) ?? grant.subjectId,
      documentId: grant.documentId,
      pageTitle,
      role: grant.role,
      expiresAt: grant.expiresAt,
    })),
    ...keys
      .filter(({ key }) => key.spaceIds.includes(spaceId))
      .map(({ key, ownerName }) => ({
        ...blank,
        kind: 'api_key' as const,
        subjectType: 'api_key' as const,
        subjectId: key.id,
        subjectName: key.name,
        role: key.scopes.join(','),
        grantState: keyState(key, spaceId),
        ownerName,
        lastUsedAt: key.lastUsedAt,
      })),
  ];
}

export async function startAccessReview(principal: Principal, slug: string) {
  const db = await ensureDbReady();
  const { space, user } = await openManagedSpace(db, principal, slug);
  const id = `rev_${randomUUID().replaceAll('-', '')}`;
  await db.transaction(async (tx) => {
    await tx.select({ id: schema.spaces.id }).from(schema.spaces).where(eq(schema.spaces.id, space.id)).for('no key update');
    const [open] = await tx
      .select({ id: schema.accessReviews.id })
      .from(schema.accessReviews)
      .where(and(eq(schema.accessReviews.spaceId, space.id), eq(schema.accessReviews.status, 'open')))
      .limit(1);
    if (open) throw new DocsError('already_exists', 'An access review is already open for this space');
    await tx.insert(schema.accessReviews).values({ id, spaceId: space.id, createdByName: user.name });
    const items = await snapshot(tx, space.id);
    for (let start = 0; start < items.length; start += 500) {
      await tx.insert(schema.accessReviewItems).values(
        items.slice(start, start + 500).map((item) => ({ ...item, id: `rvi_${randomUUID().replaceAll('-', '')}`, reviewId: id })),
      );
    }
  });
  await recordAuditEventSafe(db, {
    spaceId: space.id,
    ...principalAuditActor(user),
    eventType: 'access_review.started',
    targetType: 'access_review',
    targetId: id,
  });
  return detail(db, space.id, id);
}

export async function decideAccessReview(
  principal: Principal,
  slug: string,
  reviewId: string,
  decisions: unknown,
) {
  const valid =
    Array.isArray(decisions) &&
    decisions.length > 0 &&
    decisions.length <= 1000 &&
    decisions.every(
      (entry) => typeof entry?.itemId === 'string' && (entry.decision === 'keep' || entry.decision === 'revoke'),
    );
  const db = await ensureDbReady();
  const { space } = await openManagedSpace(db, principal, slug);
  if (!valid) throw new DocsError('bad_request', '"decisions" must be a list of {itemId, decision: keep|revoke}');
  await db.transaction(async (tx) => {
    const [review] = await tx
      .select({ status: schema.accessReviews.status })
      .from(schema.accessReviews)
      .where(and(eq(schema.accessReviews.id, reviewId), eq(schema.accessReviews.spaceId, space.id)))
      .for('update');
    if (!review) throw reviewNotFound();
    if (review.status !== 'open') throw new DocsError('bad_request', 'This access review is closed');
    for (const entry of decisions as { itemId: string; decision: 'keep' | 'revoke' }[]) {
      const updated = await tx
        .update(schema.accessReviewItems)
        .set({ decision: entry.decision })
        .where(and(eq(schema.accessReviewItems.id, entry.itemId), eq(schema.accessReviewItems.reviewId, reviewId)))
        .returning({ id: schema.accessReviewItems.id });
      if (updated.length === 0) throw new DocsError('bad_request', 'Unknown review item');
    }
  });
  return detail(db, space.id, reviewId);
}

export async function cancelAccessReview(principal: Principal, slug: string, reviewId: string) {
  const db = await ensureDbReady();
  const { space, user } = await openManagedSpace(db, principal, slug);
  const cancelled = await db
    .update(schema.accessReviews)
    .set({ status: 'cancelled', completedByName: user.name, completedAt: new Date() })
    .where(
      and(
        eq(schema.accessReviews.id, reviewId),
        eq(schema.accessReviews.spaceId, space.id),
        eq(schema.accessReviews.status, 'open'),
      ),
    )
    .returning({ id: schema.accessReviews.id });
  if (cancelled.length === 0) throw reviewNotFound();
  await recordAuditEventSafe(db, {
    spaceId: space.id,
    ...principalAuditActor(user),
    eventType: 'access_review.cancelled',
    targetType: 'access_review',
    targetId: reviewId,
  });
  return detail(db, space.id, reviewId);
}

interface Applied {
  outcome: Outcome;
  audit?: Pick<AuditEventInput, 'eventType' | 'targetType' | 'targetId' | 'metadata'>;
}

async function applyMember(
  tx: AppTx,
  spaceId: string,
  item: ItemRow,
  assertMayRevoke: (role: string) => Promise<void>,
): Promise<Applied> {
  const where = and(eq(schema.spaceMemberGrants.spaceId, spaceId), eq(schema.spaceMemberGrants.userId, item.subjectId));
  const [current] = await tx.select().from(schema.spaceMemberGrants).where(where).for('update');
  if (!current || isExpired(current.expiresAt)) return { outcome: 'gone' };
  if (current.role !== item.role || current.source !== item.source || !sameTime(current.expiresAt, item.expiresAt)) {
    return { outcome: 'changed' };
  }
  if (item.decision !== 'revoke') return { outcome: 'kept' };
  await assertMayRevoke(current.role);
  await tx.delete(schema.spaceMemberGrants).where(where);
  return {
    outcome: 'revoked',
    audit: { eventType: 'member.removed', targetType: 'user', targetId: item.subjectId, metadata: { role: current.role } },
  };
}

async function applyPageGrant(tx: AppTx, spaceId: string, item: ItemRow): Promise<Applied> {
  const where = and(
    eq(schema.documentPermissionGrants.spaceId, spaceId),
    eq(schema.documentPermissionGrants.documentId, item.documentId!),
    eq(schema.documentPermissionGrants.subjectType, item.subjectType),
    eq(schema.documentPermissionGrants.subjectId, item.subjectId),
  );
  const [current] = await tx.select().from(schema.documentPermissionGrants).where(where).for('update');
  if (!current || isExpired(current.expiresAt)) return { outcome: 'gone' };
  if (current.role !== item.role || !sameTime(current.expiresAt, item.expiresAt)) return { outcome: 'changed' };
  if (item.decision !== 'revoke') return { outcome: 'kept' };
  await tx.delete(schema.documentPermissionGrants).where(where);
  return {
    outcome: 'revoked',
    audit: {
      eventType: 'page.access_changed',
      targetType: 'document',
      targetId: item.documentId,
      metadata: { removed: [{ subjectType: item.subjectType, subjectId: item.subjectId, role: item.role }] },
    },
  };
}

/** Takes this space away from a key. A key with nowhere left to go is revoked, never widened. */
async function applyApiKey(
  tx: AppTx,
  spaceId: string,
  item: ItemRow,
  assertMayRevokeKey: (ownerId: string) => Promise<void>,
): Promise<Applied> {
  const [key] = await tx.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, item.subjectId)).for('update');
  if (!key || key.revokedAt || !key.spaceIds.includes(spaceId)) return { outcome: 'gone' };
  if (keyState(key, spaceId) !== item.grantState) return { outcome: 'changed' };
  if (item.decision !== 'revoke') return { outcome: 'kept' };
  await assertMayRevokeKey(key.userId);
  const spaceIds = key.spaceIds.filter((id) => id !== spaceId);
  const pathPrefixes = key.pathPrefixes.filter((prefix) => !prefix.startsWith(`space:${spaceId}:`));
  const exhausted = spaceIds.length === 0 || (key.pathPrefixes.length > 0 && pathPrefixes.length === 0);
  await tx
    .update(schema.apiKeys)
    .set({ spaceIds, pathPrefixes, ...(exhausted ? { revokedAt: new Date() } : {}) })
    .where(eq(schema.apiKeys.id, key.id));
  await clearDirectWritesTx(tx, { type: 'api_key', id: key.id }, { spaceId, actorName: 'access review' });
  return {
    outcome: 'revoked',
    audit: { eventType: 'key.updated', targetType: 'api_key', targetId: key.id, metadata: { removedSpace: spaceId, revoked: exhausted } },
  };
}

/** Carries out every revoke decision in one transaction. Anything changed since the snapshot is left alone. */
export async function approveAccessReview(principal: Principal, slug: string, reviewId: string) {
  const db = await ensureDbReady();
  const { space, user } = await openManagedSpace(db, principal, slug);
  const applied = await db.transaction(async (tx) => {
    await tx.select({ id: schema.spaces.id }).from(schema.spaces).where(eq(schema.spaces.id, space.id)).for('no key update');
    const actorRole = await loadMemberRole(tx, space.id, user.userId);
    if (!canManageSpace(user, actorRole)) throw new DocsError('forbidden', 'Space management permission required');
    const [review] = await tx
      .select({ status: schema.accessReviews.status })
      .from(schema.accessReviews)
      .where(and(eq(schema.accessReviews.id, reviewId), eq(schema.accessReviews.spaceId, space.id)))
      .for('update');
    if (!review) throw reviewNotFound();
    if (review.status !== 'open') throw new DocsError('bad_request', 'This access review is closed');
    const items = await tx.select().from(schema.accessReviewItems).where(eq(schema.accessReviewItems.reviewId, reviewId));
    if (items.some((item) => item.decision === null)) {
      throw new DocsError('bad_request', 'Decide every item before approving');
    }

    const assertMayRevoke = async (role: string) => {
      if (!canAssignSpaceRole(user.role, actorRole, role as 'owner')) {
        throw new DocsError('forbidden', 'Only space or site owners can revoke "owner" or "admin" roles');
      }
      if (role !== 'owner') return;
      const [owners] = await tx
        .select({ total: count() })
        .from(schema.spaceMembers)
        .innerJoin(schema.user, eq(schema.spaceMembers.userId, schema.user.id))
        .where(
          and(eq(schema.spaceMembers.spaceId, space.id), eq(schema.spaceMembers.role, 'owner'), isNull(schema.user.disabledAt)),
        );
      if (Number(owners.total) <= 1) throw new DocsError('bad_request', 'Cannot remove the last active owner of this space');
    };

    // A key counts as its owner: revoking it needs the same standing as revoking that member.
    const assertMayRevokeKey = async (ownerId: string) => {
      if (ownerId === user.userId) return;
      const [keyOwner] = await tx.select({ role: schema.user.role }).from(schema.user).where(eq(schema.user.id, ownerId));
      const ownerRole = keyOwner?.role === 'owner' ? 'owner' : await loadMemberRole(tx, space.id, ownerId);
      if (ownerRole && !canAssignSpaceRole(user.role, actorRole, ownerRole)) {
        throw new DocsError('forbidden', 'Only space or site owners can revoke keys of "owner" or "admin" members');
      }
    };

    const results: Applied[] = [];
    for (const item of items) {
      const result =
        item.kind === 'member'
          ? await applyMember(tx, space.id, item, assertMayRevoke)
          : item.kind === 'page_grant'
            ? await applyPageGrant(tx, space.id, item)
            : await applyApiKey(tx, space.id, item, assertMayRevokeKey);
      await tx.update(schema.accessReviewItems).set({ outcome: result.outcome }).where(eq(schema.accessReviewItems.id, item.id));
      results.push(result);
    }
    await tx
      .update(schema.accessReviews)
      .set({ status: 'completed', completedByName: user.name, completedAt: new Date() })
      .where(eq(schema.accessReviews.id, reviewId));
    if (results.some((result) => result.outcome === 'revoked')) {
      await tx
        .update(schema.spaces)
        .set({ version: sql`${schema.spaces.version} + 1`, updatedAt: new Date() })
        .where(eq(schema.spaces.id, space.id));
    }
    return results;
  });

  const actor = principalAuditActor(user);
  for (const { audit } of applied) {
    if (audit) {
      await recordAuditEventSafe(db, { spaceId: space.id, ...actor, ...audit, metadata: { ...audit.metadata, reviewId } });
    }
  }
  const tally = (outcome: Outcome) => applied.filter((result) => result.outcome === outcome).length;
  await recordAuditEventSafe(db, {
    spaceId: space.id,
    ...actor,
    eventType: 'access_review.completed',
    targetType: 'access_review',
    targetId: reviewId,
    metadata: { revoked: tally('revoked'), kept: tally('kept'), changed: tally('changed'), gone: tally('gone') },
  });
  if (tally('revoked') > 0) await realtimeAccessChanged(space.id);
  return detail(db, space.id, reviewId);
}
