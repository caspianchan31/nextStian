import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import {
  canManageSpace,
  canWriteSpaceWithRole,
  isPathAllowedInSpace,
  type Principal,
  type SpaceRole,
} from '../auth/types';
import { ensureDbReady, schema } from '../db';
import type { SpaceRow } from '../db/schema';
import type { AppDbOrTx } from '../db/types';
import { spaceDocUrl } from '../docs/paths';
import { DocsError } from '../errors';
import {
  findParticipantSpace,
  loadSpacePages,
  loadSpacePeople,
  notFound,
  pageAllows,
  peopleWhoCanRead,
  requireHuman,
  requireSignedIn,
  type SpacePages,
  type SpacePerson,
} from './access';
import {
  cleanIds,
  cleanRequestId,
  cleanText,
  newId,
  notify,
  pgErrorCode,
  recordReviewEvent,
  revokeNotifications,
} from './store';
import {
  BUNDLE_CONTENT_BUDGET,
  BUNDLE_ITEM_MAX,
  BUNDLE_TITLE_MAX,
  REVIEW_NOTE_MAX,
  REVIEWER_MAX,
  type BundleDetail,
  type BundleOptions,
  type BundleSummary,
  type Person,
} from './types';

type BundleRow = typeof schema.reviewBundles.$inferSelect;
type ItemRow = typeof schema.reviewItems.$inferSelect;
type ProposalInfo = {
  id: string;
  documentId: string | null;
  path: string;
  title: string;
  status: 'pending' | 'approved' | 'rejected' | 'stale';
  action: string;
  authorName: string;
  baseVersion: number | null;
};

const proposalInfo = {
  id: schema.proposals.id,
  documentId: schema.proposals.documentId,
  path: schema.proposals.path,
  title: schema.proposals.title,
  status: schema.proposals.status,
  action: schema.proposals.action,
  authorName: schema.proposals.authorName,
  baseVersion: schema.proposals.baseVersion,
};

/** A proposal for a page follows that page; one for a new page follows the key's path range. */
function proposalAllows(
  pages: SpacePages,
  principal: Principal,
  memberRole: SpaceRole | null,
  proposal: ProposalInfo,
): boolean {
  if (!isPathAllowedInSpace(principal, pages.space.id, proposal.path)) return false;
  return proposal.documentId ? pageAllows(pages, principal, memberRole, proposal.documentId) : true;
}

export interface LoadedBundle {
  bundle: BundleRow;
  items: ItemRow[];
  proposals: Map<string, ProposalInfo>;
}

/**
 * A bundle is visible only to someone who can read everything in it, so its title and note
 * can never describe a page the reader is not allowed to see.
 */
export function bundleAllows(
  pages: SpacePages,
  principal: Principal,
  memberRole: SpaceRole | null,
  { items, proposals }: LoadedBundle,
): boolean {
  return (
    items.length > 0 &&
    items.every((item) => {
      if (item.documentId) return pageAllows(pages, principal, memberRole, item.documentId);
      const proposal = item.proposalId ? proposals.get(item.proposalId) : undefined;
      return Boolean(proposal) && proposalAllows(pages, principal, memberRole, proposal!);
    })
  );
}

export async function loadBundles(db: AppDbOrTx, bundles: readonly BundleRow[]): Promise<LoadedBundle[]> {
  if (bundles.length === 0) return [];
  const items = await db
    .select()
    .from(schema.reviewItems)
    .where(inArray(schema.reviewItems.bundleId, bundles.map((bundle) => bundle.id)))
    .orderBy(asc(schema.reviewItems.position));
  const proposalIds = items.flatMap((item) => (item.proposalId ? [item.proposalId] : []));
  const rows = proposalIds.length
    ? await db.select(proposalInfo).from(schema.proposals).where(inArray(schema.proposals.id, proposalIds))
    : [];
  const proposals = new Map(rows.map((row) => [row.id, row]));
  return bundles.map((bundle) => ({
    bundle,
    items: items.filter((item) => item.bundleId === bundle.id),
    proposals,
  }));
}

const documentIdsOf = ({ items, proposals }: LoadedBundle): string[] =>
  items.flatMap((item) => {
    const id = item.documentId ?? (item.proposalId ? proposals.get(item.proposalId)?.documentId : null);
    return id ? [id] : [];
  });

async function loadReviewers(db: AppDbOrTx, bundleIds: string[]) {
  if (bundleIds.length === 0) return [];
  return db
    .select({
      bundleId: schema.reviewReviewers.bundleId,
      userId: schema.reviewReviewers.userId,
      name: schema.user.name,
      status: schema.reviewReviewers.status,
      note: schema.reviewReviewers.note,
      decidedAt: schema.reviewReviewers.decidedAt,
    })
    .from(schema.reviewReviewers)
    .innerJoin(schema.user, eq(schema.reviewReviewers.userId, schema.user.id))
    .where(inArray(schema.reviewReviewers.bundleId, bundleIds))
    .orderBy(asc(schema.user.name));
}

function summarize(
  principal: Principal,
  spaceSlug: string,
  { bundle, items }: LoadedBundle,
  reviewers: Awaited<ReturnType<typeof loadReviewers>>,
): BundleSummary {
  const own = reviewers.filter((reviewer) => reviewer.bundleId === bundle.id);
  return {
    id: bundle.id,
    spaceSlug,
    title: bundle.title,
    status: bundle.status,
    createdByName: bundle.createdByName,
    createdAt: bundle.createdAt.toISOString(),
    itemCount: items.length,
    reviewers: own.map((reviewer) => ({
      userId: reviewer.userId,
      name: reviewer.name,
      status: reviewer.status,
      note: reviewer.note,
      decidedAt: reviewer.decidedAt?.toISOString() ?? null,
    })),
    awaitingMe:
      principal.kind === 'user' &&
      bundle.status === 'open' &&
      own.some((reviewer) => reviewer.userId === principal.userId && reviewer.status === 'pending'),
  };
}

/** The bundle if the principal may see it; every other case is the same 404. */
async function openBundle(db: AppDbOrTx, principal: Principal, bundleId: string) {
  requireSignedIn(principal);
  const [bundle] = await db.select().from(schema.reviewBundles).where(eq(schema.reviewBundles.id, bundleId)).limit(1);
  const found = bundle ? await findParticipantSpace(db, principal, { id: bundle.spaceId }) : null;
  if (!found) throw notFound();
  const [loaded] = await loadBundles(db, [bundle]);
  const pages = await loadSpacePages(db, found.space);
  if (!bundleAllows(pages, principal, found.memberRole, loaded)) throw notFound();
  const canManage =
    principal.kind === 'user' && (bundle.createdBy === principal.userId || canManageSpace(principal, found.memberRole));
  return { ...found, pages, loaded, canManage };
}

/** Empty when a key's path range does not cover where the page was at that version. */
async function revisionContent(
  db: AppDbOrTx,
  principal: Principal,
  spaceId: string,
  documentId: string,
  version: number | null,
): Promise<string> {
  if (version === null) return '';
  const [row] = await db
    .select({ content: schema.revisions.content, path: schema.revisions.path })
    .from(schema.revisions)
    .where(and(eq(schema.revisions.documentId, documentId), eq(schema.revisions.version, version)))
    .limit(1);
  return row && isPathAllowedInSpace(principal, spaceId, row.path) ? row.content : '';
}

export async function getBundle(principal: Principal, bundleId: string): Promise<BundleDetail> {
  const db = await ensureDbReady();
  const { space, pages, loaded, canManage } = await openBundle(db, principal, bundleId);
  const reviewers = await loadReviewers(db, [bundleId]);
  const items: BundleDetail['items'] = [];
  let remaining = BUNDLE_CONTENT_BUDGET;
  const withinBudget = (fromContent: string, toContent: string) => {
    const size = fromContent.length + toContent.length;
    if (size > remaining) return { fromContent: '', toContent: '', omitted: true };
    remaining -= size;
    return { fromContent, toContent, omitted: false };
  };
  for (const item of loaded.items) {
    if (item.documentId) {
      const page = pages.all.get(item.documentId)!;
      items.push({
        kind: 'page',
        id: item.id,
        documentId: page.id,
        title: page.title,
        url: page.deletedAt ? null : spaceDocUrl(page.path, space.slug),
        deleted: page.deletedAt !== null,
        fromVersion: item.fromVersion!,
        toVersion: item.toVersion!,
        currentVersion: page.version,
        ...withinBudget(
          await revisionContent(db, principal, space.id, page.id, item.fromVersion),
          await revisionContent(db, principal, space.id, page.id, item.toVersion),
        ),
        changedSince: page.version > item.toVersion!,
      });
      continue;
    }
    const proposal = loaded.proposals.get(item.proposalId!)!;
    const proposalContent = async () => {
      if (principal.kind !== 'user') return { fromContent: '', toContent: '', omitted: false, withheld: true };
      const [content] = await db
        .select({ proposed: schema.proposals.proposedContent })
        .from(schema.proposals)
        .where(eq(schema.proposals.id, proposal.id))
        .limit(1);
      const base = proposal.documentId
        ? await revisionContent(db, principal, space.id, proposal.documentId, proposal.baseVersion)
        : '';
      return { ...withinBudget(base, content.proposed), withheld: false };
    };
    items.push({
      kind: 'proposal',
      id: item.id,
      proposalId: proposal.id,
      documentId: proposal.documentId,
      title: proposal.title,
      path: proposal.path,
      status: proposal.status,
      action: proposal.action,
      authorName: proposal.authorName,
      baseVersion: proposal.baseVersion,
      currentVersion: proposal.documentId ? (pages.live.get(proposal.documentId)?.version ?? null) : null,
      ...(await proposalContent()),
    });
  }
  return {
    ...summarize(principal, space.slug, loaded, reviewers),
    note: loaded.bundle.note,
    items,
    canManage,
    people: canManage
      ? peopleWhoCanRead(pages, await loadSpacePeople(db, space.id), documentIdsOf(loaded)).map(toPerson)
      : [],
  };
}

const toPerson = (person: SpacePerson): Person => ({ id: person.principal.userId, name: person.principal.name });

export async function listBundles(
  principal: Principal,
  filter: { space?: string; documentId?: string } = {},
): Promise<{ bundles: BundleSummary[] }> {
  requireSignedIn(principal);
  const db = await ensureDbReady();
  let spaces: Array<{ slug: string }>;
  if (filter.space) {
    spaces = [{ slug: filter.space }];
  } else {
    const query = db.select({ slug: schema.spaces.slug }).from(schema.spaces);
    spaces = filter.documentId
      ? await query
          .innerJoin(schema.documents, eq(schema.documents.spaceId, schema.spaces.id))
          .where(eq(schema.documents.id, filter.documentId))
      : await query.orderBy(asc(schema.spaces.slug));
  }
  const bundles: BundleSummary[] = [];
  for (const { slug } of spaces) {
    const found = await findParticipantSpace(db, principal, { slug });
    if (!found) {
      if (filter.space) throw notFound();
      continue;
    }
    const rows = await db
      .select()
      .from(schema.reviewBundles)
      .where(eq(schema.reviewBundles.spaceId, found.space.id))
      .orderBy(desc(schema.reviewBundles.createdAt));
    if (rows.length === 0) continue;
    const pages = await loadSpacePages(db, found.space);
    const visible = (await loadBundles(db, rows)).filter(
      (loaded) =>
        bundleAllows(pages, principal, found.memberRole, loaded) &&
        (!filter.documentId || documentIdsOf(loaded).includes(filter.documentId)),
    );
    const reviewers = await loadReviewers(db, visible.map((loaded) => loaded.bundle.id));
    bundles.push(...visible.map((loaded) => summarize(principal, found.space.slug, loaded, reviewers)));
  }
  bundles.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  return { bundles: bundles.slice(0, 100) };
}

export async function listBundleOptions(principal: Principal, spaceSlug: string): Promise<BundleOptions> {
  requireHuman(principal);
  const db = await ensureDbReady();
  const found = await findParticipantSpace(db, principal, { slug: spaceSlug });
  if (!found) throw notFound();
  const people = (await loadSpacePeople(db, found.space.id)).map(toPerson);
  if (!canWriteSpaceWithRole(principal, found.space, 'write', found.memberRole)) {
    return { pages: [], proposals: [], people };
  }
  const pages = await loadSpacePages(db, found.space);
  const editable = [...pages.live.values()]
    .filter((page) => pageAllows(pages, principal, found.memberRole, page.id, 'edit'))
    .sort((left, right) => left.path.localeCompare(right.path));
  const pending = await db
    .select(proposalInfo)
    .from(schema.proposals)
    .where(and(eq(schema.proposals.spaceId, found.space.id), eq(schema.proposals.status, 'pending')))
    .orderBy(desc(schema.proposals.createdAt));
  return {
    pages: editable.map((page) => ({ documentId: page.id, title: page.title, path: page.path, version: page.version })),
    proposals: pending
      .filter((proposal) => proposalAllows(pages, principal, found.memberRole, proposal))
      .map((proposal) => ({
        proposalId: proposal.id,
        title: proposal.title,
        path: proposal.path,
        authorName: proposal.authorName,
        documentId: proposal.documentId,
      })),
    people,
  };
}

function assertReviewers(pages: SpacePages, people: SpacePerson[], loaded: LoadedBundle, reviewerIds: string[]) {
  const readers = new Set(
    peopleWhoCanRead(pages, people, documentIdsOf(loaded)).map((person) => person.principal.userId),
  );
  if (reviewerIds.some((id) => !readers.has(id))) {
    throw new DocsError('bad_request', 'A reviewer cannot read every item in this review');
  }
}

async function assignReviewer(
  tx: AppDbOrTx,
  principal: Principal,
  bundle: { id: string; spaceId: string },
  userId: string,
  seq: number,
) {
  await notify(tx, {
    userIds: userId === principal.actor.id ? [] : [userId],
    spaceId: bundle.spaceId,
    type: 'review_request',
    sourceId: bundle.id,
    actorName: principal.actor.name,
    dedupeKey: `review:${bundle.id}:${seq}`,
  });
  await recordReviewEvent(tx, principal, {
    spaceId: bundle.spaceId,
    bundleId: bundle.id,
    eventType: 'reviewer.assigned',
    metadata: { reviewerId: userId, round: seq },
  });
}

export async function createBundle(
  principal: Principal,
  input: {
    space?: unknown;
    title?: unknown;
    note?: unknown;
    requestId?: unknown;
    pages?: unknown;
    proposalIds?: unknown;
    reviewerIds?: unknown;
  },
): Promise<{ id: string }> {
  requireHuman(principal);
  const spaceSlug = cleanText(input.space, 'space', 128);
  const title = cleanText(input.title, 'title', BUNDLE_TITLE_MAX);
  const note = cleanText(input.note, 'note', REVIEW_NOTE_MAX, false);
  const requestId = cleanRequestId(input.requestId);
  const reviewerIds = cleanIds(input.reviewerIds, 'reviewerIds', REVIEWER_MAX);
  const proposalIds = cleanIds(input.proposalIds, 'proposalIds', BUNDLE_ITEM_MAX);
  if (input.pages !== undefined && !Array.isArray(input.pages)) {
    throw new DocsError('bad_request', '"pages" must be an array');
  }
  const requested = new Map<string, unknown>();
  for (const entry of (input.pages ?? []) as Array<{ documentId?: unknown; fromVersion?: unknown } | null>) {
    requested.set(cleanText(entry?.documentId, 'documentId', 128), entry?.fromVersion);
  }
  const total = requested.size + proposalIds.length;
  if (total < 1 || total > BUNDLE_ITEM_MAX) {
    throw new DocsError('bad_request', `A review needs 1-${BUNDLE_ITEM_MAX} items`);
  }

  const db = await ensureDbReady();
  const found = await findParticipantSpace(db, principal, { slug: spaceSlug });
  if (!found) throw notFound();
  const { space, memberRole } = found;
  const findSubmitted = async () => {
    const [existing] = await db
      .select({ id: schema.reviewBundles.id, spaceId: schema.reviewBundles.spaceId })
      .from(schema.reviewBundles)
      .where(and(eq(schema.reviewBundles.createdBy, principal.userId), eq(schema.reviewBundles.requestId, requestId)))
      .limit(1);
    if (!existing) return null;
    if (existing.spaceId !== space.id) throw new DocsError('bad_request', '"requestId" was already used');
    return { id: existing.id };
  };
  const submitted = await findSubmitted();
  if (submitted) return submitted;
  // A new-page proposal has no page ACL, so the space role decides who may request its review.
  if (!canWriteSpaceWithRole(principal, space, 'write', memberRole)) {
    throw new DocsError('forbidden', 'You need edit access to request a review of this page');
  }

  const pages = await loadSpacePages(db, space);
  const assertEditable = (documentId: string) => {
    if (!pageAllows(pages, principal, memberRole, documentId)) throw notFound();
    if (!pageAllows(pages, principal, memberRole, documentId, 'edit')) {
      throw new DocsError('forbidden', 'You need edit access to request a review of this page');
    }
  };
  const id = newId('bnd');
  const items: ItemRow[] = [];
  const item = (row: Partial<ItemRow>) =>
    items.push({
      id: newId('itm'),
      bundleId: id,
      position: items.length,
      documentId: null,
      proposalId: null,
      fromVersion: null,
      toVersion: null,
      ...row,
    });

  for (const [documentId, from] of requested) {
    const page = pages.live.get(documentId);
    if (!page) throw notFound();
    assertEditable(documentId);
    const fromVersion = from === undefined ? Math.max(1, page.version - 1) : from;
    if (typeof fromVersion !== 'number' || !Number.isSafeInteger(fromVersion) || fromVersion < 1 || fromVersion > page.version) {
      throw new DocsError('bad_request', '"fromVersion" must be an earlier version of the page');
    }
    item({ documentId, fromVersion, toVersion: page.version });
  }
  const proposals = proposalIds.length
    ? await db
        .select(proposalInfo)
        .from(schema.proposals)
        .where(and(eq(schema.proposals.spaceId, space.id), inArray(schema.proposals.id, proposalIds)))
    : [];
  const proposalsById = new Map(proposals.map((proposal) => [proposal.id, proposal]));
  for (const proposalId of proposalIds) {
    const proposal = proposalsById.get(proposalId);
    if (!proposal || !proposalAllows(pages, principal, memberRole, proposal)) throw notFound();
    if (proposal.status !== 'pending') throw new DocsError('bad_request', 'Only pending proposals can be reviewed');
    if (proposal.documentId && pages.live.has(proposal.documentId)) assertEditable(proposal.documentId);
    item({ proposalId });
  }

  const bundle = { id, spaceId: space.id };
  const loaded = { bundle: bundle as BundleRow, items, proposals: proposalsById };
  assertReviewers(pages, await loadSpacePeople(db, space.id), loaded, reviewerIds);

  try {
    await db.transaction(async (tx) => {
      await tx.insert(schema.reviewBundles).values({
        ...bundle,
        title,
        note,
        createdBy: principal.userId,
        createdByName: principal.name,
        requestId,
      });
      await tx.insert(schema.reviewItems).values(items);
      await recordReviewEvent(tx, principal, { spaceId: space.id, bundleId: id, eventType: 'bundle.created' });
      for (const userId of reviewerIds) {
        await tx.insert(schema.reviewReviewers).values({ bundleId: id, userId });
        await assignReviewer(tx, principal, bundle, userId, 1);
      }
    });
  } catch (error) {
    const winner = pgErrorCode(error) === '23505' ? await findSubmitted() : null;
    if (winner) return winner;
    throw error;
  }
  return { id };
}

export async function updateBundle(
  principal: Principal,
  bundleId: string,
  input: { status?: unknown; addReviewerIds?: unknown; removeReviewerIds?: unknown },
): Promise<BundleDetail> {
  requireHuman(principal);
  const { status } = input;
  if (status !== undefined && status !== 'open' && status !== 'closed') {
    throw new DocsError('bad_request', 'Invalid "status"');
  }
  const added = cleanIds(input.addReviewerIds, 'addReviewerIds', REVIEWER_MAX);
  const removed = cleanIds(input.removeReviewerIds, 'removeReviewerIds', REVIEWER_MAX);
  const db = await ensureDbReady();
  const { space, pages, loaded, canManage } = await openBundle(db, principal, bundleId);
  if (!canManage) throw new DocsError('forbidden', 'Only the requester or a space manager can change this review');
  assertReviewers(pages, await loadSpacePeople(db, space.id), loaded, added);

  await db.transaction(async (tx) => {
    const [bundle] = await tx.select().from(schema.reviewBundles).where(eq(schema.reviewBundles.id, bundleId)).for('update');
    if (!bundle) throw notFound();
    const now = new Date();
    if (added.length > 0 && (status ?? bundle.status) === 'closed') {
      throw new DocsError('bad_request', 'This review is closed');
    }
    if (status !== undefined && status !== bundle.status) {
      await tx
        .update(schema.reviewBundles)
        .set({ status, statusSeq: bundle.statusSeq + 1, closedAt: status === 'closed' ? now : null, updatedAt: now })
        .where(eq(schema.reviewBundles.id, bundleId));
      await recordReviewEvent(tx, principal, {
        spaceId: space.id,
        bundleId,
        eventType: status === 'closed' ? 'bundle.closed' : 'bundle.reopened',
      });
    }
    const current = await tx.select().from(schema.reviewReviewers).where(eq(schema.reviewReviewers.bundleId, bundleId));
    const byId = new Map(current.map((row) => [row.userId, row]));
    for (const userId of removed) {
      if (!byId.delete(userId)) continue;
      await tx
        .delete(schema.reviewReviewers)
        .where(and(eq(schema.reviewReviewers.bundleId, bundleId), eq(schema.reviewReviewers.userId, userId)));
      await revokeNotifications(tx, { type: 'review_request', sourceId: bundleId, userId });
      await recordReviewEvent(tx, principal, {
        spaceId: space.id,
        bundleId,
        eventType: 'reviewer.removed',
        metadata: { reviewerId: userId },
      });
    }
    if (byId.size + added.filter((id) => !byId.has(id)).length > REVIEWER_MAX) {
      throw new DocsError('bad_request', `A review accepts at most ${REVIEWER_MAX} reviewers`);
    }
    for (const userId of added) {
      const row = byId.get(userId);
      if (row?.status === 'pending') continue;
      const seq = row ? row.requestSeq + 1 : 1;
      await tx
        .insert(schema.reviewReviewers)
        .values({ bundleId, userId, requestSeq: seq })
        .onConflictDoUpdate({
          target: [schema.reviewReviewers.bundleId, schema.reviewReviewers.userId],
          set: { status: 'pending', requestSeq: seq, note: '', decidedAt: null },
        });
      await assignReviewer(tx, principal, bundle, userId, seq);
    }
  });
  return getBundle(principal, bundleId);
}

export async function decideReview(
  principal: Principal,
  bundleId: string,
  input: { decision?: unknown; note?: unknown },
): Promise<BundleDetail> {
  requireHuman(principal);
  const { decision } = input;
  if (decision !== 'approved' && decision !== 'changes_requested') {
    throw new DocsError('bad_request', 'Invalid "decision"');
  }
  const note = cleanText(input.note, 'note', REVIEW_NOTE_MAX, false);
  const db = await ensureDbReady();
  const { space } = await openBundle(db, principal, bundleId);

  await db.transaction(async (tx) => {
    const [bundle] = await tx.select().from(schema.reviewBundles).where(eq(schema.reviewBundles.id, bundleId)).for('update');
    if (!bundle) throw notFound();
    const [row] = await tx
      .select()
      .from(schema.reviewReviewers)
      .where(and(eq(schema.reviewReviewers.bundleId, bundleId), eq(schema.reviewReviewers.userId, principal.userId)))
      .limit(1);
    if (!row) throw new DocsError('forbidden', 'You are not a reviewer of this review');
    if (bundle.status !== 'open') throw new DocsError('bad_request', 'This review is closed');
    if (row.status === decision && row.note === note) return;
    await tx
      .update(schema.reviewReviewers)
      .set({ status: decision, note, decidedAt: new Date() })
      .where(and(eq(schema.reviewReviewers.bundleId, bundleId), eq(schema.reviewReviewers.userId, principal.userId)));
    await tx
      .update(schema.notifications)
      .set({ readAt: new Date() })
      .where(
        and(
          eq(schema.notifications.userId, principal.userId),
          eq(schema.notifications.type, 'review_request'),
          eq(schema.notifications.sourceId, bundleId),
        ),
      );
    // One decision notice per reviewer and round; a changed verdict replaces it.
    const dedupeKey = `decision:${bundleId}:${principal.userId}:${row.requestSeq}`;
    await tx.delete(schema.notifications).where(eq(schema.notifications.dedupeKey, dedupeKey));
    await notify(tx, {
      userIds: bundle.createdBy === principal.userId ? [] : [bundle.createdBy],
      spaceId: space.id,
      type: 'review_decision',
      sourceId: bundleId,
      actorName: principal.name,
      metadata: { decision },
      dedupeKey,
    });
    await recordReviewEvent(tx, principal, {
      spaceId: space.id,
      bundleId,
      eventType: `review.${decision}`,
      metadata: { round: row.requestSeq, note },
    });
  });
  return getBundle(principal, bundleId);
}
