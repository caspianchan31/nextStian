import { randomBytes } from 'node:crypto';
import { and, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import {
  canWriteSpaceWithRole,
  effectiveSpaceRole,
  hasScope,
  isPathAllowedInSpace,
  isValidProposalAction,
  isValidProposalStatus,
  type ApiKeyPrincipal,
  type Principal,
  type ProposalAction,
  type ProposalStatus,
  type SpaceRole,
  type UserPrincipal,
} from '../auth/types';
import { ensureDbReady, schema, type AppDbOrTx } from '../db';
import { linkProposalAssetsTx, promoteProposalAssetsTx, releaseProposalAssets } from '../assets/pending';
import { notifyProposalChange } from '../collab/events';
import type { ProposalRow } from '../db/schema';
import { normalizeDocPath, normalizeSpaceSlug } from '../docs/paths';
import {
  canReadPageChain,
  listPagePermissionsForSpace,
  type PagePermissionDocument,
} from '../docs/page-permissions';
import { hashContent, insertRevisionTx, newDocId } from '../docs/revisions';
import { rebaseSectionEdit } from '../docs/sections';
import { attachToDirectoryPagesTx } from '../docs/directory-pages';
import {
  bumpSpaceStatsTx,
  ensureListedTx,
  getMemberRole,
  getMemberRolesForUser,
  isSpaceVisibleToPrincipal,
  listVisibleSpaces,
  resolveAuthorizedSpace,
  resolveAuthorizedSpaceWithRole,
} from '../docs/service';
import { assertNoNul, validateDocument } from '../docs/validate';
import { DocsError } from '../errors';
import { realtimePagesChanged, withRealtimeWrite } from '../realtime/hooks';
import {
  dispatchQueuedWebhookEvents,
  enqueueWebhookEventsTx,
  type QueuedWebhookEvents,
} from '../webhooks/dispatcher';

const NOT_FOUND_MESSAGE = 'Document or space not found';
const PROPOSAL_MEMBER_FORBIDDEN_MESSAGE =
  'Only space members or the site owner can view proposals for this space';

const PROPOSAL_STATUS_PRIORITY = sql<number>`CASE ${schema.proposals.status}
  WHEN 'pending' THEN 0
  WHEN 'stale' THEN 1
  WHEN 'approved' THEN 2
  WHEN 'rejected' THEN 3
  ELSE 4
END`;

const formatOf = (docPath: string): 'md' | 'mdx' => (docPath.endsWith('.md') ? 'md' : 'mdx');

/**
 * What a `patch_section` proposal merges as after its page got a newer version: the proposed
 * section put into the live page. Null when the section changed since the base version, cannot
 * be found exactly once, or the base version's content is gone; such a proposal goes stale.
 */
function rebasedSectionContent(
  row: Pick<ProposalRow, 'action' | 'targetHeading' | 'path' | 'proposedContent'>,
  live: { path: string; content: string },
  baseContent: string | null | undefined,
): string | null {
  if (row.action !== 'patch_section' || !row.targetHeading || typeof baseContent !== 'string') return null;
  const format = formatOf(live.path);
  if (formatOf(row.path) !== format) return null;
  return rebaseSectionEdit({
    base: baseContent,
    proposed: row.proposedContent,
    live: live.content,
    heading: row.targetHeading,
    format,
  });
}

/** Base version content of edit proposals, read from the target document's own revisions. */
async function loadBaseContents(
  db: AppDbOrTx,
  rows: readonly Pick<ProposalRow, 'id' | 'spaceId' | 'documentId' | 'baseVersion'>[],
): Promise<Map<string, string>> {
  const wanted = rows.filter((row) => row.documentId !== null && row.baseVersion !== null);
  const contents = new Map<string, string>();
  if (wanted.length === 0) return contents;
  const revisions = await db
    .select({
      spaceId: schema.revisions.spaceId,
      documentId: schema.revisions.documentId,
      version: schema.revisions.version,
      content: schema.revisions.content,
    })
    .from(schema.revisions)
    .where(
      or(
        ...wanted.map((row) =>
          and(
            eq(schema.revisions.spaceId, row.spaceId),
            eq(schema.revisions.documentId, row.documentId!),
            eq(schema.revisions.version, row.baseVersion!),
          ),
        ),
      ),
    );
  const byKey = new Map(
    revisions.map((revision) => [`${revision.spaceId}\0${revision.documentId}\0${revision.version}`, revision.content]),
  );
  for (const row of wanted) {
    const content = byKey.get(`${row.spaceId}\0${row.documentId}\0${row.baseVersion}`);
    if (content !== undefined) contents.set(row.id, content);
  }
  return contents;
}

/**
 * Pages approved from other create proposals while this one was pending, sitting directly under
 * the page it creates. They could not find their parent when they were approved, so approving
 * the parent links them up and the approval order does not matter.
 */
async function findChildrenApprovedWhilePendingTx(
  tx: AppDbOrTx,
  proposal: ProposalRow,
): Promise<string[]> {
  const prefix = `${proposal.path.replace(/\.mdx?$/i, '').toLowerCase()}/`;
  const rows = await tx
    .select({ id: schema.documents.id, path: schema.documents.path })
    .from(schema.proposals)
    .innerJoin(schema.documents, eq(schema.proposals.documentId, schema.documents.id))
    .where(
      and(
        eq(schema.proposals.spaceId, proposal.spaceId),
        eq(schema.proposals.action, 'create'),
        eq(schema.proposals.status, 'approved'),
        gte(schema.proposals.reviewedAt, proposal.createdAt),
        eq(schema.documents.spaceId, proposal.spaceId),
        isNull(schema.documents.parentId),
        isNull(schema.documents.deletedAt),
      ),
    );
  return rows
    .filter((row) => {
      const lower = row.path.toLowerCase();
      if (!lower.startsWith(prefix)) return false;
      const name = lower.slice(prefix.length);
      return !name.includes('/') && name.replace(/\.mdx?$/, '') !== 'index';
    })
    .map((row) => row.id);
}

function getPgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth++) {
    const err = current as { code?: unknown; cause?: unknown };
    if (typeof err.code === 'string' && err.code.length > 0) return err.code;
    current = err.cause;
  }
  return undefined;
}

function isUniqueViolation(error: unknown): boolean {
  return getPgErrorCode(error) === '23505';
}

function isDeadlockError(error: unknown): boolean {
  return getPgErrorCode(error) === '40P01';
}

export interface ProposalCounts {
  all: number;
  /** Includes the `outdated` ones, which are still pending until someone tries to approve them. */
  pending: number;
  stale: number;
  approved: number;
  rejected: number;
  /** Pending proposals whose page moved on, so approving them would mark them stale. */
  outdated: number;
}

export interface ProposalSummary {
  id: string;
  spaceId: string;
  spaceSlug: string;
  documentId: string | null;
  path: string;
  title: string;
  targetHeading: string | null;
  action: ProposalAction;
  baseVersion: number | null;
  summary: string;
  status: ProposalStatus;
  authorKeyId: string | null;
  authorName: string;
  reviewerId: string | null;
  reviewerName: string | null;
  reviewNote: string | null;
  mergedVersion: number | null;
  createdAt: string;
  reviewedAt: string | null;
  /**
   * Set in proposal lists on pending proposals that approval would turn stale, using the same
   * checks as `approveProposal`. The stored status stays `pending` until someone acts on it.
   */
  outdated?: ProposalOutdated | null;
}

export interface ProposalOutdated {
  /**
   * `page_changed`: the page has a newer version (for `patch_section`, one whose target section
   * changed too). `page_deleted`: the page is gone. `path_taken`: a page now exists at a create
   * proposal's path.
   */
  reason: 'page_changed' | 'page_deleted' | 'path_taken';
  /** The live page version when `reason` is `page_changed`, otherwise null. */
  currentVersion: number | null;
}

export interface ProposalDetail extends ProposalSummary {
  proposedContent: string;
  /** Current live document content (null if document does not exist yet or was deleted). */
  currentContent: string | null;
  /** Current live document version (null if document does not exist yet or was deleted). */
  currentVersion: number | null;
  /** Pre-merge baseline content: `''` for `create`, or historical revision content matching `baseVersion` (null if unavailable). */
  baseContent: string | null;
  /**
   * Set on pending `patch_section` proposals whose page has a newer version but whose section
   * did not change: the content approval will write, the proposed section in the live page.
   */
  rebasedContent?: string | null;
}

export interface CreateProposalInput {
  spaceSlug: string;
  documentId: string | null;
  path: string;
  title: string;
  targetHeading?: string | null;
  action: ProposalAction;
  baseVersion: number | null;
  proposedContent: string;
  summary?: string;
}

function toProposalSummary(row: ProposalRow, spaceSlug: string): ProposalSummary {
  return {
    id: row.id,
    spaceId: row.spaceId,
    spaceSlug,
    documentId: row.documentId,
    path: row.path,
    title: row.title,
    targetHeading: row.targetHeading,
    action: row.action,
    baseVersion: row.baseVersion,
    summary: row.summary,
    status: row.status,
    authorKeyId: row.authorKeyId,
    authorName: row.authorName,
    reviewerId: row.reviewerId,
    reviewerName: row.reviewerName,
    reviewNote: row.reviewNote,
    mergedVersion: row.mergedVersion,
    createdAt: row.createdAt.toISOString(),
    reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
  };
}

function emptyCounts(): ProposalCounts {
  return { all: 0, pending: 0, stale: 0, approved: 0, rejected: 0, outdated: 0 };
}

const pageStemOf = (docPath: string) => docPath.replace(/\.mdx?$/i, '').toLowerCase();

/** Pending proposals whose page moved on since they were submitted, keyed by proposal ID. */
async function findOutdatedProposals(
  db: AppDbOrTx,
  rows: readonly ProposalRow[],
): Promise<Map<string, ProposalOutdated>> {
  const outdated = new Map<string, ProposalOutdated>();
  const pending = rows.filter((row) => row.status === 'pending');
  const creates = pending.filter((row) => row.action === 'create');
  const edits = pending.filter((row) => row.action !== 'create');

  const documentIds = Array.from(new Set(edits.flatMap((row) => (row.documentId ? [row.documentId] : []))));
  const documents = documentIds.length
    ? await db
        .select({
          id: schema.documents.id,
          spaceId: schema.documents.spaceId,
          version: schema.documents.version,
          deletedAt: schema.documents.deletedAt,
        })
        .from(schema.documents)
        .where(inArray(schema.documents.id, documentIds))
    : [];
  const documentsById = new Map(documents.map((row) => [row.id, row]));
  const moved: ProposalRow[] = [];
  for (const row of edits) {
    const document = row.documentId ? documentsById.get(row.documentId) : undefined;
    if (!document || document.spaceId !== row.spaceId || document.deletedAt !== null) {
      outdated.set(row.id, { reason: 'page_deleted', currentVersion: null });
    } else if (row.baseVersion === null) {
      outdated.set(row.id, { reason: 'page_changed', currentVersion: document.version });
    } else if (document.version !== row.baseVersion) {
      if (row.action === 'patch_section') moved.push(row);
      else outdated.set(row.id, { reason: 'page_changed', currentVersion: document.version });
    }
  }
  if (moved.length > 0) {
    const [live, bases] = await Promise.all([
      db
        .select({ id: schema.documents.id, path: schema.documents.path, content: schema.documents.content })
        .from(schema.documents)
        .where(inArray(schema.documents.id, Array.from(new Set(moved.map((row) => row.documentId!))))),
      loadBaseContents(db, moved),
    ]);
    const liveById = new Map(live.map((row) => [row.id, row]));
    for (const row of moved) {
      const page = liveById.get(row.documentId!);
      if (page && rebasedSectionContent(row, page, bases.get(row.id)) !== null) continue;
      outdated.set(row.id, { reason: 'page_changed', currentVersion: documentsById.get(row.documentId!)!.version });
    }
  }

  const createSpaceIds = Array.from(new Set(creates.map((row) => row.spaceId)));
  if (createSpaceIds.length) {
    const live = await db
      .select({ spaceId: schema.documents.spaceId, path: schema.documents.path })
      .from(schema.documents)
      .where(and(inArray(schema.documents.spaceId, createSpaceIds), isNull(schema.documents.deletedAt)));
    const taken = new Set(live.map((row) => `${row.spaceId}\0${pageStemOf(row.path)}`));
    for (const row of creates) {
      if (taken.has(`${row.spaceId}\0${pageStemOf(row.path)}`)) {
        outdated.set(row.id, { reason: 'path_taken', currentVersion: null });
      }
    }
  }
  return outdated;
}

function toListedSummaries(
  rows: readonly ProposalRow[],
  spaceSlugById: ReadonlyMap<string, string>,
  outdated: ReadonlyMap<string, ProposalOutdated>,
): ProposalSummary[] {
  return rows.map((row) => ({
    ...toProposalSummary(row, spaceSlugById.get(row.spaceId) ?? ''),
    outdated: outdated.get(row.id) ?? null,
  }));
}

function computeCounts(rows: readonly ProposalRow[], outdated: ReadonlyMap<string, ProposalOutdated>): ProposalCounts {
  const counts = emptyCounts();
  counts.outdated = outdated.size;
  for (const row of rows) {
    counts.all += 1;
    switch (row.status) {
      case 'pending':
        counts.pending += 1;
        break;
      case 'stale':
        counts.stale += 1;
        break;
      case 'approved':
        counts.approved += 1;
        break;
      case 'rejected':
        counts.rejected += 1;
        break;
    }
  }
  return counts;
}

type ProposalAccessSpace = {
  id: string;
  visibility: 'public' | 'internal' | 'private';
  allowMcpWrite: boolean;
};

async function filterProposalRowsByPageAccess(
  db: AppDbOrTx,
  principal: Principal,
  rows: readonly ProposalRow[],
  spacesById: ReadonlyMap<string, ProposalAccessSpace>,
  memberRoles: ReadonlyMap<string, SpaceRole | null>,
): Promise<ProposalRow[]> {
  const spaceIds = Array.from(new Set(rows.filter((row) => row.documentId).map((row) => row.spaceId)));
  if (spaceIds.length === 0) return [...rows];

  const documents = await db
    .select({
      id: schema.documents.id,
      spaceId: schema.documents.spaceId,
      parentId: schema.documents.parentId,
      path: schema.documents.path,
      accessMode: schema.documents.accessMode,
    })
    .from(schema.documents)
    .where(inArray(schema.documents.spaceId, spaceIds));
  const documentsBySpace = new Map<string, Map<string, PagePermissionDocument>>();
  for (const spaceId of spaceIds) documentsBySpace.set(spaceId, new Map());
  for (const document of documents) {
    documentsBySpace.get(document.spaceId)?.set(document.id, document);
  }

  const grantsBySpace = new Map<string, Awaited<ReturnType<typeof listPagePermissionsForSpace>>>();
  await Promise.all(
    spaceIds.map(async (spaceId) => {
      grantsBySpace.set(spaceId, await listPagePermissionsForSpace(db, spaceId));
    }),
  );

  return rows.filter((row) => {
    if (!row.documentId) return true;
    const document = documentsBySpace.get(row.spaceId)?.get(row.documentId);
    if (!document) return true;
    const space = spacesById.get(row.spaceId);
    if (!space) return false;
    return canReadPageChain(
      principal,
      space,
      memberRoles.get(row.spaceId) ?? null,
      document,
      grantsBySpace.get(row.spaceId) ?? new Map(),
      documentsBySpace.get(row.spaceId) ?? new Map(),
      row.path,
    );
  });
}

async function assertProposalPageAccess(
  db: AppDbOrTx,
  principal: Principal,
  proposal: ProposalRow,
  space: ProposalAccessSpace,
  memberRole: SpaceRole | null,
  action: 'read' | 'edit',
): Promise<void> {
  if (!proposal.documentId) return;
  // Soft-deleted rows stay in the chain: deleting a page must not lift its restrictions.
  const documents = await db
    .select({
      id: schema.documents.id,
      spaceId: schema.documents.spaceId,
      parentId: schema.documents.parentId,
      path: schema.documents.path,
      accessMode: schema.documents.accessMode,
    })
    .from(schema.documents)
    .where(eq(schema.documents.spaceId, proposal.spaceId));
  const documentsById = new Map<string, PagePermissionDocument>(documents.map((row) => [row.id, row]));
  const document = documentsById.get(proposal.documentId);
  if (!document) return;
  const grants = await listPagePermissionsForSpace(db, proposal.spaceId);
  if (!canReadPageChain(principal, space, memberRole, document, grants, documentsById, proposal.path, action)) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
}

function normalizeStatusFilter(status?: ProposalStatus | 'all' | string): ProposalStatus | 'all' {
  if (status === undefined || status === '' || status === 'all') return 'all';
  if (!isValidProposalStatus(status)) {
    throw new DocsError(
      'bad_request',
      'Invalid "status": expected one of all, pending, approved, rejected, stale',
    );
  }
  return status;
}

function normalizeReviewNote(reviewNote?: string): string | null {
  if (reviewNote === undefined) return null;
  assertNoNul(reviewNote, 'Review note');
  const trimmed = reviewNote.trim();
  return trimmed ? trimmed.slice(0, 500) : null;
}

async function resolveExistingReviewerId(db: AppDbOrTx, userId: string): Promise<string | null> {
  const [found] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.id, userId))
    .limit(1);
  return found ? found.id : null;
}

async function buildProposalDetail(
  db: AppDbOrTx,
  row: ProposalRow,
  spaceSlug: string,
): Promise<ProposalDetail> {
  let liveDoc: { content: string; version: number; path: string } | undefined;

  if (row.documentId) {
    const [byId] = await db
      .select({
        content: schema.documents.content,
        version: schema.documents.version,
        path: schema.documents.path,
      })
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.id, row.documentId),
          eq(schema.documents.spaceId, row.spaceId),
          isNull(schema.documents.deletedAt),
        ),
      )
      .limit(1);
    liveDoc = byId;
  } else if (row.action === 'create') {
    // Only create proposals without a bound documentId check stem collisions against live docs.
    // Non-create proposals whose target document was soft-deleted or hard-deleted (documentId=null)
    // must report currentContent=null, currentVersion=null.
    const stem = row.path.replace(/\.mdx?$/i, '').toLowerCase();
    const mdPath = `${stem}.md`;
    const mdxPath = `${stem}.mdx`;
    const [byStem] = await db
      .select({
        content: schema.documents.content,
        version: schema.documents.version,
        path: schema.documents.path,
      })
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, row.spaceId),
          isNull(schema.documents.deletedAt),
          sql`lower(${schema.documents.path}) IN (${mdPath}, ${mdxPath})`,
        ),
      )
      .limit(1);
    liveDoc = byStem;
  }

  let baseContent: string | null = null;
  let baseFromDocument = false;
  if (row.action === 'create') {
    baseContent = '';
  } else if (row.baseVersion !== null) {
    if (row.documentId !== null) {
      const [revByDoc] = await db
        .select({ content: schema.revisions.content })
        .from(schema.revisions)
        .where(
          and(
            eq(schema.revisions.spaceId, row.spaceId),
            eq(schema.revisions.documentId, row.documentId),
            eq(schema.revisions.version, row.baseVersion),
          ),
        )
        .limit(1);
      if (revByDoc) {
        baseContent = revByDoc.content;
        baseFromDocument = true;
      }
    }

    if (baseContent === null) {
      const [revByPath] = await db
        .select({ content: schema.revisions.content })
        .from(schema.revisions)
        .where(
          and(
            eq(schema.revisions.spaceId, row.spaceId),
            sql`lower(${schema.revisions.path}) = lower(${row.path})`,
            eq(schema.revisions.version, row.baseVersion),
          ),
        )
        .orderBy(desc(schema.revisions.createdAt))
        .limit(1);
      baseContent = revByPath?.content ?? null;
    }
  }

  const rebasedContent =
    row.status === 'pending' && liveDoc && row.baseVersion !== null && liveDoc.version !== row.baseVersion
      ? rebasedSectionContent(row, liveDoc, baseFromDocument ? baseContent : null)
      : null;

  return {
    ...toProposalSummary(row, spaceSlug),
    proposedContent: row.proposedContent,
    currentContent: liveDoc?.content ?? null,
    currentVersion: liveDoc?.version ?? null,
    baseContent,
    ...(rebasedContent !== null ? { rebasedContent } : {}),
  };
}

export async function createProposal(
  principal: ApiKeyPrincipal,
  input: CreateProposalInput,
): Promise<ProposalSummary> {
  if (principal.kind !== 'api_key') {
    throw new DocsError('forbidden', 'Only API keys can create proposals');
  }
  assertNoNul(input.spaceSlug, 'Space');
  assertNoNul(input.path, 'Document path');
  assertNoNul(input.title, 'Title');
  assertNoNul(input.targetHeading, 'Target heading');
  assertNoNul(input.proposedContent, 'Proposed content');
  assertNoNul(input.summary, 'Summary');
  assertNoNul(input.documentId, 'Document ID');

  if (!isValidProposalAction(input.action)) {
    throw new DocsError('bad_request', `Invalid proposal action "${String(input.action)}"`);
  }

  const spaceSlug = normalizeSpaceSlug(input.spaceSlug);
  const docPath = normalizeDocPath(input.path);
  const db = await ensureDbReady();

  const space = await resolveAuthorizedSpace(db, principal, spaceSlug, 'write');
  if (!isPathAllowedInSpace(principal, space.id, docPath)) {
    throw new DocsError(
      'forbidden',
      `Path is outside the allowed prefixes of this key: ${space.slug}/${docPath}`,
    );
  }

  const { data: fm } = validateDocument(input.proposedContent, formatOf(docPath));

  const id = `prop_${randomBytes(6).toString('hex')}`;
  const now = new Date();
  const isCreate = input.action === 'create';

  let queued: QueuedWebhookEvents | undefined;
  let created: { row: ProposalRow; spaceSlug: string };
  try {
    created = await db.transaction(async (tx) => {
      // Lock target space row first to prevent FK 23503 errors if the space is concurrently deleted.
      const [lockedSpace] = await tx
        .select({ id: schema.spaces.id, slug: schema.spaces.slug })
        .from(schema.spaces)
        .where(eq(schema.spaces.id, space.id))
        .for('no key update')
        .limit(1);
      if (!lockedSpace) {
        throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      }

      const [existingKey] = await tx
        .select({ id: schema.apiKeys.id })
        .from(schema.apiKeys)
        .where(eq(schema.apiKeys.id, principal.keyId))
        .limit(1);

      const [inserted] = await tx
        .insert(schema.proposals)
        .values({
          id,
          spaceId: lockedSpace.id,
          documentId: isCreate ? null : input.documentId,
          path: docPath,
          title: input.title?.trim() || fm.title,
          targetHeading: input.action === 'patch_section' ? (input.targetHeading ?? null) : null,
          action: input.action,
          baseVersion: isCreate ? null : input.baseVersion,
          proposedContent: input.proposedContent,
          summary: (input.summary ?? '').trim().slice(0, 240),
          status: 'pending',
          authorKeyId: existingKey ? existingKey.id : null,
          authorName: principal.keyName,
          createdAt: now,
        })
        .returning();

      await linkProposalAssetsTx(tx, {
        proposalId: inserted.id,
        spaceId: lockedSpace.id,
        spaceSlug: lockedSpace.slug,
        principal,
        content: input.proposedContent,
      });

      queued = await enqueueWebhookEventsTx(tx, [{
        spaceId: inserted.spaceId,
        spaceSlug: lockedSpace.slug,
        event: 'proposal.created',
        actor: principal.actor,
        data: {
          proposalId: inserted.id,
          path: inserted.path,
          action: inserted.action,
          baseVersion: inserted.baseVersion,
          status: 'pending',
        },
      }]);

      return { row: inserted, spaceSlug: lockedSpace.slug };
    });
  } catch (error) {
    if (error instanceof DocsError) throw error;
    if (isDeadlockError(error)) {
      throw new DocsError('version_conflict', 'Concurrent modification conflict; please retry');
    }
    throw error;
  }

  void dispatchQueuedWebhookEvents(queued);
  await notifyProposalChange(created.row.id);

  return toProposalSummary(created.row, created.spaceSlug);
}

export async function listProposals(
  actor: UserPrincipal,
  options?: { spaceSlug?: string; status?: ProposalStatus | 'all' },
): Promise<{ proposals: ProposalSummary[]; counts: ProposalCounts }> {
  if (actor.kind !== 'user') {
    throw new DocsError('forbidden', 'Only signed-in users can view proposals');
  }
  assertNoNul(options?.spaceSlug, 'Space');
  assertNoNul(options?.status, 'Status');

  const statusFilter = normalizeStatusFilter(options?.status);
  const db = await ensureDbReady();

  const spaceSlugById = new Map<string, string>();
  const spacesById = new Map<string, ProposalAccessSpace>();
  const memberRoles = new Map<string, SpaceRole | null>();
  let targetSpaceIds: string[];

  const trimmedSpace = options?.spaceSlug?.trim();
  if (trimmedSpace) {
    const { space, effectiveRole } = await resolveAuthorizedSpaceWithRole(
      db,
      actor,
      trimmedSpace,
      'read',
    );
    if (effectiveRole === null) {
      throw new DocsError('forbidden', PROPOSAL_MEMBER_FORBIDDEN_MESSAGE);
    }
    targetSpaceIds = [space.id];
    spaceSlugById.set(space.id, space.slug);
    spacesById.set(space.id, space);
    memberRoles.set(space.id, await getMemberRole(db, space.id, actor.userId));
  } else {
    const [visibleSpaces, loadedMemberRoles] = await Promise.all([
      listVisibleSpaces(actor, db),
      actor.role === 'owner'
        ? Promise.resolve(null)
        : getMemberRolesForUser(db, actor.userId),
    ]);
    const memberSpaces = visibleSpaces.filter(
      (space) => effectiveSpaceRole(actor.role, loadedMemberRoles?.get(space.id) ?? null) !== null,
    );
    targetSpaceIds = memberSpaces.map((space) => {
      spaceSlugById.set(space.id, space.slug);
      spacesById.set(space.id, space);
      memberRoles.set(space.id, loadedMemberRoles?.get(space.id) ?? null);
      return space.id;
    });
  }

  if (targetSpaceIds.length === 0) {
    return { proposals: [], counts: emptyCounts() };
  }

  const rows = await db
    .select()
    .from(schema.proposals)
    .where(inArray(schema.proposals.spaceId, targetSpaceIds))
    .orderBy(PROPOSAL_STATUS_PRIORITY, desc(schema.proposals.createdAt));

  const readableRows = await filterProposalRowsByPageAccess(db, actor, rows, spacesById, memberRoles);
  const outdated = await findOutdatedProposals(db, readableRows);
  const counts = computeCounts(readableRows, outdated);
  const filtered = statusFilter === 'all' ? readableRows : readableRows.filter((row) => row.status === statusFilter);

  return {
    proposals: toListedSummaries(filtered, spaceSlugById, outdated),
    counts,
  };
}

export async function listProposalsForApiKey(
  principal: ApiKeyPrincipal,
  options?: {
    spaceSlug?: string;
    status?: ProposalStatus | 'all';
    onAuthorizedSpace?: (spaceId: string) => void;
  },
): Promise<{ proposals: ProposalSummary[]; counts: ProposalCounts }> {
  if (principal.kind !== 'api_key') {
    throw new DocsError('forbidden', 'API key principal required');
  }
  if (!hasScope(principal, 'read')) {
    throw new DocsError('forbidden', 'This key lacks the "read" scope', { requiredScope: 'read' });
  }
  assertNoNul(options?.spaceSlug, 'Space');
  assertNoNul(options?.status, 'Status');

  const statusFilter = normalizeStatusFilter(options?.status);
  const db = await ensureDbReady();

  const spaceSlugById = new Map<string, string>();
  const spacesById = new Map<string, ProposalAccessSpace>();
  const memberRoles = new Map<string, SpaceRole | null>();
  let targetSpaceIds: string[];

  const trimmedSpace = options?.spaceSlug?.trim();
  if (trimmedSpace) {
    const { space, effectiveRole } = await resolveAuthorizedSpaceWithRole(
      db,
      principal,
      trimmedSpace,
      'read',
    );
    if (effectiveRole === null) {
      throw new DocsError('forbidden', PROPOSAL_MEMBER_FORBIDDEN_MESSAGE);
    }
    targetSpaceIds = [space.id];
    spaceSlugById.set(space.id, space.slug);
    spacesById.set(space.id, space);
    memberRoles.set(space.id, await getMemberRole(db, space.id, principal.userId));
    options?.onAuthorizedSpace?.(space.id);
  } else {
    const [visibleSpaces, loadedMemberRoles] = await Promise.all([
      listVisibleSpaces(principal, db),
      principal.userRole === 'owner'
        ? Promise.resolve(null)
        : getMemberRolesForUser(db, principal.userId),
    ]);
    const memberSpaces = visibleSpaces.filter(
      (space) =>
        effectiveSpaceRole(principal.userRole, loadedMemberRoles?.get(space.id) ?? null) !== null,
    );
    targetSpaceIds = memberSpaces.map((space) => {
      spaceSlugById.set(space.id, space.slug);
      spacesById.set(space.id, space);
      memberRoles.set(space.id, loadedMemberRoles?.get(space.id) ?? null);
      return space.id;
    });
    if (memberSpaces.length === 1) {
      options?.onAuthorizedSpace?.(memberSpaces[0].id);
    }
  }

  if (targetSpaceIds.length === 0) {
    return { proposals: [], counts: emptyCounts() };
  }

  const rows = await db
    .select()
    .from(schema.proposals)
    .where(inArray(schema.proposals.spaceId, targetSpaceIds))
    .orderBy(PROPOSAL_STATUS_PRIORITY, desc(schema.proposals.createdAt));

  // Enforce strict per-space, per-prefix, and page ACL isolation before counting or returning.
  const allowedRows = (await filterProposalRowsByPageAccess(db, principal, rows, spacesById, memberRoles)).filter(
    (row) => isPathAllowedInSpace(principal, row.spaceId, row.path),
  );
  const outdated = await findOutdatedProposals(db, allowedRows);
  const counts = computeCounts(allowedRows, outdated);
  const filtered =
    statusFilter === 'all' ? allowedRows : allowedRows.filter((row) => row.status === statusFilter);

  return {
    proposals: toListedSummaries(filtered, spaceSlugById, outdated),
    counts,
  };
}

export async function getProposal(
  actor: UserPrincipal,
  proposalId: string,
): Promise<ProposalDetail> {
  if (actor.kind !== 'user') {
    throw new DocsError('forbidden', 'Only signed-in users can view proposals');
  }
  assertNoNul(proposalId, 'Proposal ID');
  const trimmedId = proposalId.trim();
  if (!trimmedId) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }

  const db = await ensureDbReady();
  const [found] = await db
    .select({
      proposal: schema.proposals,
      space: schema.spaces,
    })
    .from(schema.proposals)
    .innerJoin(schema.spaces, eq(schema.proposals.spaceId, schema.spaces.id))
    .where(eq(schema.proposals.id, trimmedId))
    .limit(1);

  if (!found) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }

  const memberRole = await getMemberRole(db, found.space.id, actor.userId);
  if (!isSpaceVisibleToPrincipal(actor, found.space, memberRole)) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
  if (effectiveSpaceRole(actor.role, memberRole) === null) {
    throw new DocsError('forbidden', PROPOSAL_MEMBER_FORBIDDEN_MESSAGE);
  }

  await assertProposalPageAccess(db, actor, found.proposal, found.space, memberRole, 'read');
  return buildProposalDetail(db, found.proposal, found.space.slug);
}

export async function approveProposal(
  actor: UserPrincipal,
  proposalId: string,
  options?: { reviewNote?: string },
): Promise<
  | {
      conflict: false;
      proposal: ProposalDetail;
      document: { id: string; spaceSlug: string; path: string; version: number };
    }
  | { conflict: true; proposal: ProposalDetail }
> {
  /* A live room on the page saves first; the stale proposal rules then apply as usual. */
  return withRealtimeWrite(
    async () => {
      if (typeof proposalId !== 'string') return [];
      const db = await ensureDbReady();
      const [row] = await db
        .select({ documentId: schema.proposals.documentId })
        .from(schema.proposals)
        .where(eq(schema.proposals.id, proposalId.trim()))
        .limit(1);
      return row?.documentId ? [row.documentId] : [];
    },
    () => approveProposalNow(actor, proposalId, options),
  );
}

async function approveProposalNow(
  actor: UserPrincipal,
  proposalId: string,
  options?: { reviewNote?: string },
): Promise<
  | {
      conflict: false;
      proposal: ProposalDetail;
      document: { id: string; spaceSlug: string; path: string; version: number };
    }
  | { conflict: true; proposal: ProposalDetail }
> {
  if (actor.kind !== 'user') {
    throw new DocsError('forbidden', 'Only signed-in human users can approve proposals');
  }
  assertNoNul(proposalId, 'Proposal ID');
  const trimmedId = proposalId.trim();
  if (!trimmedId) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
  const reviewNote = normalizeReviewNote(options?.reviewNote);

  const db = await ensureDbReady();

  // Pre-transaction lookup to identify spaceId and fail fast with unified 404 / 403.
  const [initial] = await db
    .select({
      proposal: schema.proposals,
      space: schema.spaces,
    })
    .from(schema.proposals)
    .innerJoin(schema.spaces, eq(schema.proposals.spaceId, schema.spaces.id))
    .where(eq(schema.proposals.id, trimmedId))
    .limit(1);

  if (!initial) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }

  const preMemberRole = await getMemberRole(db, initial.space.id, actor.userId);
  if (!isSpaceVisibleToPrincipal(actor, initial.space, preMemberRole)) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
  if (!canWriteSpaceWithRole(actor, initial.space, 'write', preMemberRole, false)) {
    throw new DocsError('forbidden', 'You do not have permission to approve proposals in this space');
  }
  await assertProposalPageAccess(db, actor, initial.proposal, initial.space, preMemberRole, 'edit');

  type TxOutcome =
    | { conflict: true; proposalRow: ProposalRow; spaceSlug: string }
    | {
        conflict: false;
        proposalRow: ProposalRow;
        spaceSlug: string;
        document: { id: string; spaceSlug: string; path: string; version: number };
      };

  let queued: QueuedWebhookEvents | undefined;
  let txOutcome: TxOutcome;

  try {
    txOutcome = await db.transaction(async (tx): Promise<TxOutcome> => {
      // 1. Strict lock ordering: lock `spaces` FOR NO KEY UPDATE first.
      const [lockedSpace] = await tx
        .select()
        .from(schema.spaces)
        .where(eq(schema.spaces.id, initial.space.id))
        .for('no key update')
        .limit(1);
      if (!lockedSpace) {
        throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      }

      const liveMemberRole = await getMemberRole(tx, lockedSpace.id, actor.userId);
      if (!isSpaceVisibleToPrincipal(actor, lockedSpace, liveMemberRole)) {
        throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      }
      if (!canWriteSpaceWithRole(actor, lockedSpace, 'write', liveMemberRole, false)) {
        throw new DocsError('forbidden', 'You do not have permission to approve proposals in this space');
      }

      // 2. Lock `proposals` row FOR UPDATE second.
      const [lockedProposal] = await tx
        .select()
        .from(schema.proposals)
        .where(and(eq(schema.proposals.id, trimmedId), eq(schema.proposals.spaceId, lockedSpace.id)))
        .for('update')
        .limit(1);
      if (!lockedProposal) {
        throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      }

      await assertProposalPageAccess(tx, actor, lockedProposal, lockedSpace, liveMemberRole, 'edit');

      if (lockedProposal.status !== 'pending') {
        throw new DocsError(
          'version_conflict',
          `Proposal cannot be approved because its status is already "${lockedProposal.status}"`,
          { status: lockedProposal.status },
        );
      }

      const now = new Date();
      const reviewerId = await resolveExistingReviewerId(tx, actor.userId);
      const dualActorName = `${actor.name} (approved ${lockedProposal.authorName})`;
      const summaryParts = [
        `审批合并 ${lockedProposal.id}`,
        `来源 ${lockedProposal.authorName}`,
        lockedProposal.summary || undefined,
        reviewNote ? `批注: ${reviewNote}` : undefined,
      ].filter(Boolean);
      const revisionSummary = summaryParts.join(' · ').slice(0, 240);

      // 3. Lock target `documents` row(s) FOR UPDATE third and verify freshness.
      if (lockedProposal.action === 'create') {
        const stem = lockedProposal.path.replace(/\.mdx?$/i, '').toLowerCase();
        const mdPath = `${stem}.md`;
        const mdxPath = `${stem}.mdx`;

        const existingLive = await tx
          .select({ id: schema.documents.id })
          .from(schema.documents)
          .where(
            and(
              eq(schema.documents.spaceId, lockedSpace.id),
              isNull(schema.documents.deletedAt),
              sql`lower(${schema.documents.path}) IN (${mdPath}, ${mdxPath})`,
            ),
          )
          .for('update')
          .limit(1);

        if (existingLive.length > 0) {
          // Persist stale status and return normally so the transaction COMMITS!
          const staleNote =
            reviewNote ?? `A document already exists at ${lockedProposal.path}`;
          const [staleRow] = await tx
            .update(schema.proposals)
            .set({
              status: 'stale',
              reviewerId,
              reviewerName: actor.name,
              reviewNote: staleNote,
              reviewedAt: now,
            })
            .where(eq(schema.proposals.id, lockedProposal.id))
            .returning();
          return { conflict: true, proposalRow: staleRow, spaceSlug: lockedSpace.slug };
        }

        // Defense-in-depth MDX validation
        const { data: fm } = validateDocument(
          lockedProposal.proposedContent,
          formatOf(lockedProposal.path),
        );
        const description = typeof fm.description === 'string' ? fm.description : '';
        const contentHash = hashContent(lockedProposal.proposedContent);

        const [docMaxRow] = await tx
          .select({ maxVer: sql<number>`coalesce(max(${schema.documents.version}), 0)::int` })
          .from(schema.documents)
          .where(
            and(
              eq(schema.documents.spaceId, lockedSpace.id),
              sql`lower(${schema.documents.path}) IN (${mdPath}, ${mdxPath})`,
            ),
          );

        const [revMaxRow] = await tx
          .select({ maxVer: sql<number>`coalesce(max(${schema.revisions.version}), 0)::int` })
          .from(schema.revisions)
          .where(
            and(
              eq(schema.revisions.spaceId, lockedSpace.id),
              sql`lower(${schema.revisions.path}) IN (${mdPath}, ${mdxPath})`,
            ),
          );

        const maxHistoricalVersion = Math.max(docMaxRow?.maxVer ?? 0, revMaxRow?.maxVer ?? 0);
        const startVersion = maxHistoricalVersion > 0 ? maxHistoricalVersion + 1 : 1;
        const docId = newDocId();

        await tx.insert(schema.documents).values({
          id: docId,
          spaceId: lockedSpace.id,
          path: lockedProposal.path,
          title: fm.title,
          description,
          content: lockedProposal.proposedContent,
          frontmatter: fm,
          contentHash,
          version: startVersion,
          updatedByType: 'user',
          updatedById: actor.userId,
          updatedByName: dualActorName,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
        });

        await insertRevisionTx(tx, {
          spaceId: lockedSpace.id,
          documentId: docId,
          path: lockedProposal.path,
          title: fm.title,
          description,
          content: lockedProposal.proposedContent,
          frontmatter: fm,
          contentHash,
          version: startVersion,
          action: 'create',
          summary: revisionSummary,
          actor: { type: 'user', id: actor.userId, name: dualActorName },
          createdAt: now,
        });

        const access = { principal: actor, memberRole: liveMemberRole };
        await attachToDirectoryPagesTx(tx, lockedSpace, [docId], access);
        for (const childId of await findChildrenApprovedWhilePendingTx(tx, lockedProposal)) {
          try {
            await attachToDirectoryPagesTx(tx, lockedSpace, [childId], access);
          } catch (error) {
            if (!(error instanceof DocsError && error.code === 'invalid_content')) throw error;
          }
        }

        await ensureListedTx(tx, lockedSpace.id, lockedProposal.path, now);
        await bumpSpaceStatsTx(tx, lockedSpace.id, now);
        await promoteProposalAssetsTx(tx, lockedProposal.id, docId);

        const [approvedRow] = await tx
          .update(schema.proposals)
          .set({
            status: 'approved',
            documentId: docId,
            mergedVersion: startVersion,
            reviewerId,
            reviewerName: actor.name,
            reviewNote,
            reviewedAt: now,
          })
          .where(eq(schema.proposals.id, lockedProposal.id))
          .returning();

        queued = await enqueueWebhookEventsTx(tx, [
          {
            spaceId: approvedRow.spaceId,
            spaceSlug: lockedSpace.slug,
            event: 'proposal.approved',
            actor: actor.actor,
            data: {
              proposalId: approvedRow.id,
              path: approvedRow.path,
              action: approvedRow.action,
              mergedVersion: startVersion,
            },
          },
          {
            spaceId: approvedRow.spaceId,
            spaceSlug: lockedSpace.slug,
            event: 'doc.created',
            actor: actor.actor,
            data: { path: lockedProposal.path, title: fm.title, version: startVersion },
          },
        ]);

        return {
          conflict: false,
          proposalRow: approvedRow,
          spaceSlug: lockedSpace.slug,
          document: {
            id: docId,
            spaceSlug: lockedSpace.slug,
            path: lockedProposal.path,
            version: startVersion,
          },
        };
      }

      // Non-create actions: patch_section | replace | update_frontmatter
      const [liveDoc] = lockedProposal.documentId
        ? await tx
            .select()
            .from(schema.documents)
            .where(
              and(
                eq(schema.documents.id, lockedProposal.documentId),
                eq(schema.documents.spaceId, lockedSpace.id),
              ),
            )
            .for('update')
            .limit(1)
        : [];

      const pageMoved =
        liveDoc !== undefined &&
        liveDoc.deletedAt === null &&
        lockedProposal.baseVersion !== null &&
        liveDoc.version !== lockedProposal.baseVersion;
      const rebased = pageMoved && liveDoc
        ? rebasedSectionContent(lockedProposal, liveDoc, (await loadBaseContents(tx, [lockedProposal])).get(lockedProposal.id))
        : null;

      const isStale =
        !liveDoc ||
        liveDoc.deletedAt !== null ||
        lockedProposal.baseVersion === null ||
        (liveDoc.version !== lockedProposal.baseVersion && rebased === null);

      if (isStale) {
        // Persist stale status and return normally so the transaction COMMITS!
        const defaultReason =
          !liveDoc || liveDoc.deletedAt !== null
            ? 'Target document was deleted since this proposal was created'
            : lockedProposal.action === 'patch_section' && lockedProposal.baseVersion !== null
              ? `Section "${lockedProposal.targetHeading ?? ''}" changed since base version v${lockedProposal.baseVersion} (current live version is v${liveDoc.version})`
              : `Base version v${lockedProposal.baseVersion} is stale (current live version is v${liveDoc.version})`;
        const [staleRow] = await tx
          .update(schema.proposals)
          .set({
            status: 'stale',
            reviewerId,
            reviewerName: actor.name,
            reviewNote: reviewNote ?? defaultReason,
            reviewedAt: now,
          })
          .where(eq(schema.proposals.id, lockedProposal.id))
          .returning();
        return { conflict: true, proposalRow: staleRow, spaceSlug: lockedSpace.slug };
      }

      const mergedContent = rebased ?? lockedProposal.proposedContent;
      // Defense-in-depth MDX validation
      const { data: fm } = validateDocument(mergedContent, formatOf(liveDoc.path));
      const description = typeof fm.description === 'string' ? fm.description : '';
      const contentHash = hashContent(mergedContent);
      const nextVersion = liveDoc.version + 1;

      const updatedDocs = await tx
        .update(schema.documents)
        .set({
          title: fm.title,
          description,
          content: mergedContent,
          frontmatter: fm,
          contentHash,
          version: nextVersion,
          updatedByType: 'user',
          updatedById: actor.userId,
          updatedByName: dualActorName,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.documents.id, liveDoc.id),
            eq(schema.documents.version, liveDoc.version),
            isNull(schema.documents.deletedAt),
          ),
        )
        .returning({ id: schema.documents.id });

      if (updatedDocs.length === 0) {
        const [staleRow] = await tx
          .update(schema.proposals)
          .set({
            status: 'stale',
            reviewerId,
            reviewerName: actor.name,
            reviewNote: reviewNote ?? 'Document changed concurrently during approval',
            reviewedAt: now,
          })
          .where(eq(schema.proposals.id, lockedProposal.id))
          .returning();
        return { conflict: true, proposalRow: staleRow, spaceSlug: lockedSpace.slug };
      }

      await insertRevisionTx(tx, {
        spaceId: lockedSpace.id,
        documentId: liveDoc.id,
        path: liveDoc.path,
        title: fm.title,
        description,
        content: mergedContent,
        frontmatter: fm,
        contentHash,
        version: nextVersion,
        action: lockedProposal.action,
        summary:
          rebased === null
            ? revisionSummary
            : [
                summaryParts[0],
                `基于 v${lockedProposal.baseVersion} 的章节修改套用到 v${liveDoc.version}`,
                ...summaryParts.slice(1),
              ].join(' · ').slice(0, 240),
        actor: { type: 'user', id: actor.userId, name: dualActorName },
        createdAt: now,
      });

      await bumpSpaceStatsTx(tx, lockedSpace.id, now);
      await promoteProposalAssetsTx(tx, lockedProposal.id, liveDoc.id);

      const [approvedRow] = await tx
        .update(schema.proposals)
        .set({
          status: 'approved',
          mergedVersion: nextVersion,
          reviewerId,
          reviewerName: actor.name,
          reviewNote,
          reviewedAt: now,
        })
        .where(eq(schema.proposals.id, lockedProposal.id))
        .returning();

      queued = await enqueueWebhookEventsTx(tx, [
        {
          spaceId: approvedRow.spaceId,
          spaceSlug: lockedSpace.slug,
          event: 'proposal.approved',
          actor: actor.actor,
          data: {
            proposalId: approvedRow.id,
            path: approvedRow.path,
            action: approvedRow.action,
            mergedVersion: nextVersion,
          },
        },
        {
          spaceId: approvedRow.spaceId,
          spaceSlug: lockedSpace.slug,
          event: 'doc.updated',
          actor: actor.actor,
          data: { path: liveDoc.path, title: fm.title, version: nextVersion },
        },
      ]);

      return {
        conflict: false,
        proposalRow: approvedRow,
        spaceSlug: lockedSpace.slug,
        document: {
          id: liveDoc.id,
          spaceSlug: lockedSpace.slug,
          path: liveDoc.path,
          version: nextVersion,
        },
      };
    });
  } catch (error) {
    if (error instanceof DocsError) throw error;
    if (isDeadlockError(error)) {
      throw new DocsError('version_conflict', 'Concurrent approval conflict; please retry');
    }
    if (isUniqueViolation(error)) {
      // Concurrent create at the same path raced with our create approval: persist stale now.
      const now = new Date();
      const reviewerId = await resolveExistingReviewerId(db, actor.userId);
      const [staleRow] = await db
        .update(schema.proposals)
        .set({
          status: 'stale',
          reviewerId,
          reviewerName: actor.name,
          reviewNote: reviewNote ?? `A document already exists at ${initial.proposal.path}`,
          reviewedAt: now,
        })
        .where(and(eq(schema.proposals.id, trimmedId), eq(schema.proposals.status, 'pending')))
        .returning();
      if (staleRow) {
        await releaseProposalAssets(db, trimmedId, actor.name);
        const proposal = await buildProposalDetail(db, staleRow, initial.space.slug);
        await notifyProposalChange(trimmedId, { id: actor.userId, name: actor.name });
        return { conflict: true, proposal };
      }
      throw new DocsError('version_conflict', 'Concurrent modification conflict; please retry');
    }
    throw error;
  }

  const proposal = await buildProposalDetail(db, txOutcome.proposalRow, txOutcome.spaceSlug);
  await notifyProposalChange(trimmedId, { id: actor.userId, name: actor.name });
  if (txOutcome.conflict) {
    await releaseProposalAssets(db, trimmedId, actor.name);
    return { conflict: true, proposal };
  }

  void dispatchQueuedWebhookEvents(queued);
  realtimePagesChanged(initial.space.id);

  return {
    conflict: false,
    proposal,
    document: txOutcome.document,
  };
}

export async function rejectProposal(
  actor: UserPrincipal,
  proposalId: string,
  options?: { reviewNote?: string },
): Promise<ProposalDetail> {
  if (actor.kind !== 'user') {
    throw new DocsError('forbidden', 'Only signed-in human users can reject proposals');
  }
  assertNoNul(proposalId, 'Proposal ID');
  const trimmedId = proposalId.trim();
  if (!trimmedId) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
  const reviewNote = normalizeReviewNote(options?.reviewNote);

  const db = await ensureDbReady();

  const [initial] = await db
    .select({
      proposal: schema.proposals,
      space: schema.spaces,
    })
    .from(schema.proposals)
    .innerJoin(schema.spaces, eq(schema.proposals.spaceId, schema.spaces.id))
    .where(eq(schema.proposals.id, trimmedId))
    .limit(1);

  if (!initial) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }

  const preMemberRole = await getMemberRole(db, initial.space.id, actor.userId);
  if (!isSpaceVisibleToPrincipal(actor, initial.space, preMemberRole)) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
  if (!canWriteSpaceWithRole(actor, initial.space, 'write', preMemberRole, false)) {
    throw new DocsError('forbidden', 'You do not have permission to reject proposals in this space');
  }
  await assertProposalPageAccess(db, actor, initial.proposal, initial.space, preMemberRole, 'edit');

  let updatedRow: ProposalRow;
  let spaceSlug = initial.space.slug;

  let queued: QueuedWebhookEvents | undefined;
  try {
    const result = await db.transaction(async (tx) => {
      const [lockedSpace] = await tx
        .select()
        .from(schema.spaces)
        .where(eq(schema.spaces.id, initial.space.id))
        .for('no key update')
        .limit(1);
      if (!lockedSpace) {
        throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      }

      const liveMemberRole = await getMemberRole(tx, lockedSpace.id, actor.userId);
      if (!isSpaceVisibleToPrincipal(actor, lockedSpace, liveMemberRole)) {
        throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      }
      if (!canWriteSpaceWithRole(actor, lockedSpace, 'write', liveMemberRole, false)) {
        throw new DocsError('forbidden', 'You do not have permission to reject proposals in this space');
      }

      const [lockedProposal] = await tx
        .select()
        .from(schema.proposals)
        .where(and(eq(schema.proposals.id, trimmedId), eq(schema.proposals.spaceId, lockedSpace.id)))
        .for('update')
        .limit(1);
      if (!lockedProposal) {
        throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      }

      await assertProposalPageAccess(tx, actor, lockedProposal, lockedSpace, liveMemberRole, 'edit');

      if (lockedProposal.status !== 'pending' && lockedProposal.status !== 'stale') {
        throw new DocsError(
          'version_conflict',
          `Proposal cannot be rejected because its status is already "${lockedProposal.status}"`,
          { status: lockedProposal.status },
        );
      }

      const now = new Date();
      const reviewerId = await resolveExistingReviewerId(tx, actor.userId);

      const [rejected] = await tx
        .update(schema.proposals)
        .set({
          status: 'rejected',
          reviewerId,
          reviewerName: actor.name,
          reviewNote,
          reviewedAt: now,
        })
        .where(eq(schema.proposals.id, lockedProposal.id))
        .returning();

      queued = await enqueueWebhookEventsTx(tx, [{
        spaceId: rejected.spaceId,
        spaceSlug: lockedSpace.slug,
        event: 'proposal.rejected',
        actor: actor.actor,
        data: {
          proposalId: rejected.id,
          path: rejected.path,
          action: rejected.action,
          status: 'rejected',
        },
      }]);

      return { rejected, slug: lockedSpace.slug };
    });
    updatedRow = result.rejected;
    spaceSlug = result.slug;
  } catch (error) {
    if (error instanceof DocsError) throw error;
    if (isDeadlockError(error)) {
      throw new DocsError('version_conflict', 'Concurrent review conflict; please retry');
    }
    throw error;
  }

  void dispatchQueuedWebhookEvents(queued);
  await releaseProposalAssets(db, updatedRow.id, actor.name);
  await notifyProposalChange(updatedRow.id, { id: actor.userId, name: actor.name });

  return buildProposalDetail(db, updatedRow, spaceSlug);
}

export async function countPendingProposalsForSpace(
  principal: Principal,
  spaceId: string,
): Promise<number> {
  if (principal.kind === 'anonymous') return 0;

  const db = await ensureDbReady();
  const [space] = await db
    .select({
      id: schema.spaces.id,
      visibility: schema.spaces.visibility,
      allowMcpWrite: schema.spaces.allowMcpWrite,
    })
    .from(schema.spaces)
    .where(eq(schema.spaces.id, spaceId))
    .limit(1);

  if (!space) return 0;

  const memberRole = await getMemberRole(db, space.id, principal.userId);
  if (!isSpaceVisibleToPrincipal(principal, space, memberRole)) {
    return 0;
  }
  const actorRole = principal.kind === 'user' ? principal.role : principal.userRole;
  if (effectiveSpaceRole(actorRole, memberRole) === null) {
    return 0;
  }

  if (principal.kind === 'api_key') {
    if (!hasScope(principal, 'read')) return 0;
    const rows = await db
      .select()
      .from(schema.proposals)
      .where(and(eq(schema.proposals.spaceId, space.id), eq(schema.proposals.status, 'pending')));
    const readableRows = await filterProposalRowsByPageAccess(
      db,
      principal,
      rows,
      new Map([[space.id, space]]),
      new Map([[space.id, memberRole]]),
    );
    return countReviewable(db, readableRows.filter((row) => isPathAllowedInSpace(principal, space.id, row.path)));
  }

  const rows = await db
    .select()
    .from(schema.proposals)
    .where(and(eq(schema.proposals.spaceId, space.id), eq(schema.proposals.status, 'pending')));
  const readableRows = await filterProposalRowsByPageAccess(
    db,
    principal,
    rows,
    new Map([[space.id, space]]),
    new Map([[space.id, memberRole]]),
  );
  return countReviewable(db, readableRows);
}

/** Outdated proposals can no longer merge, so they do not ask anyone for a review. */
async function countReviewable(db: AppDbOrTx, rows: readonly ProposalRow[]): Promise<number> {
  return rows.length - (await findOutdatedProposals(db, rows)).size;
}
