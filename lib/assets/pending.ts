import { and, eq, inArray, isNotNull, isNull, lte, notExists, sql, type SQL } from 'drizzle-orm';
import { sanitizeErrorForLog } from '../auth/guard';
import type { ApiKeyPrincipal, Principal, SpaceRole, SpaceVisibility, UserPrincipal } from '../auth/types';
import { schema, type AppDbOrTx } from '../db';
import { referencedAssetIds } from '../docs/bundle-assets';
import { canReadPageChain, listPagePermissionsForSpace, type PagePermissionDocument } from '../docs/page-permissions';
import { AssetStatusError, isVideoMimeType, maxVideoBytes, payloadTooLargeError } from './magic';

/** Largest image a proposal-mode key or OAuth grant may upload before review. */
export const PENDING_ASSET_MAX_BYTES = 5 * 1024 * 1024;
/** Unreviewed images one proposal-mode key or OAuth grant may hold at a time. */
export const PENDING_ASSET_MAX_COUNT = 20;
/** Total size of the unreviewed images one proposal-mode key or OAuth grant may hold. */
export const PENDING_ASSET_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
/** Unreviewed videos one proposal-mode key or OAuth grant may hold at a time. Counted apart from images. */
export const PENDING_VIDEO_MAX_COUNT = 3;
/** Total size of the unreviewed videos one proposal-mode key or OAuth grant may hold. */
export const PENDING_VIDEO_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
/** Hours an unreviewed image may stay unused by any pending proposal before it is deleted. */
export const PENDING_ASSET_UNUSED_HOURS = 24;

/** Largest unreviewed file of this type: 5 MiB for images, the normal video limit for videos. */
export function pendingMaxBytesFor(mimeType: string): number {
  return isVideoMimeType(mimeType) ? Math.min(maxVideoBytes(), PENDING_VIDEO_MAX_TOTAL_BYTES) : PENDING_ASSET_MAX_BYTES;
}

/** Largest unreviewed file of any type, the size an upload link for a proposal-mode key allows. */
export function pendingMaxUploadBytes(): number {
  return Math.max(PENDING_ASSET_MAX_BYTES, pendingMaxBytesFor('video/mp4'));
}

const HOUR_MS = 60 * 60 * 1000;

/** Stable uploader identity of an API key or OAuth grant, the same across OAuth token refreshes. */
export function submitterIdOf(principal: ApiKeyPrincipal): string {
  return principal.grantFamilyId ? `oauth:${principal.grantFamilyId}` : `key:${principal.keyId}`;
}

/** The owner to store on a new upload, or null when the upload is a normal asset right away. */
export function pendingOwnerFor(principal: Principal): string | null {
  return principal.kind === 'api_key' && principal.writeMode === 'propose' ? submitterIdOf(principal) : null;
}

/**
 * Whether a person with write access to the space may see a pending asset: while no pending
 * proposal uses it, yes; after that only when they could approve one of those proposals.
 */
export async function canReviewPendingAsset(
  db: AppDbOrTx,
  principal: UserPrincipal,
  space: { id: string; visibility: SpaceVisibility; allowMcpWrite: boolean },
  memberRole: SpaceRole | null,
  assetId: string,
): Promise<boolean> {
  const proposals = await db
    .select({ documentId: schema.proposals.documentId, path: schema.proposals.path })
    .from(schema.proposalAssets)
    .innerJoin(schema.proposals, eq(schema.proposals.id, schema.proposalAssets.proposalId))
    .where(and(eq(schema.proposalAssets.assetId, assetId), eq(schema.proposals.status, 'pending')));
  if (proposals.length === 0 || proposals.some((row) => !row.documentId)) return true;
  // Same check as approving a proposal: soft-deleted pages stay in the chain.
  const documents = await db
    .select({
      id: schema.documents.id,
      spaceId: schema.documents.spaceId,
      parentId: schema.documents.parentId,
      path: schema.documents.path,
      accessMode: schema.documents.accessMode,
    })
    .from(schema.documents)
    .where(eq(schema.documents.spaceId, space.id));
  const documentsById = new Map<string, PagePermissionDocument>(documents.map((row) => [row.id, row]));
  const grants = await listPagePermissionsForSpace(db, space.id);
  return proposals.some((row) => {
    const document = documentsById.get(row.documentId!);
    return !document || canReadPageChain(principal, space, memberRole, document, grants, documentsById, row.path, 'edit');
  });
}

/**
 * Rejects an upload that would take the owner over the unreviewed limits for its type (images and
 * videos are counted apart). Call inside the transaction that inserts the asset; the lock keeps
 * parallel uploads from passing together. `inFlight` adds uploads still streaming in, for checks
 * made before a file is stored.
 */
export async function assertPendingQuotaTx(
  tx: AppDbOrTx,
  owner: string,
  addBytes: number,
  mimeType: string = 'image/png',
  inFlight: { count: number; bytes: number } = { count: 0, bytes: 0 },
): Promise<void> {
  const video = isVideoMimeType(mimeType);
  const maxBytes = pendingMaxBytesFor(mimeType);
  if (addBytes > maxBytes) {
    throw payloadTooLargeError(maxBytes);
  }
  await lockPendingOwnerTx(tx, owner);
  const [usage] = await tx
    .select({
      count: sql<number>`count(*)::int`,
      bytes: sql<number>`coalesce(sum(${schema.assets.sizeBytes}), 0)::bigint`,
    })
    .from(schema.assets)
    .where(
      and(
        eq(schema.assets.pendingOwner, owner),
        isNull(schema.assets.deletedAt),
        video ? sql`${schema.assets.mimeType} like 'video/%'` : sql`${schema.assets.mimeType} not like 'video/%'`,
      ),
    );
  const count = Number(usage?.count ?? 0) + inFlight.count;
  const bytes = Number(usage?.bytes ?? 0) + inFlight.bytes;
  const maxCount = video ? PENDING_VIDEO_MAX_COUNT : PENDING_ASSET_MAX_COUNT;
  const maxTotalBytes = video ? PENDING_VIDEO_MAX_TOTAL_BYTES : PENDING_ASSET_MAX_TOTAL_BYTES;
  const noun = video ? 'videos' : 'images';
  if (count + 1 > maxCount || bytes + addBytes > maxTotalBytes) {
    throw new AssetStatusError(
      413,
      'pending_quota_exceeded',
      'bad_request',
      `Too many ${noun} are waiting for review (at most ${maxCount} ${noun} and ${Math.floor(maxTotalBytes / (1024 * 1024))} MiB). Reuse uploaded ${noun} or wait for proposals to be reviewed.`,
      { pendingCount: count, pendingBytes: bytes, maxCount, maxTotalBytes },
    );
  }
}

/**
 * Serializes uploads, proposal links and cleanup of one uploader's pending images until the
 * transaction ends, so cleanup never trashes an image a proposal is linking at the same time.
 */
async function lockPendingOwnerTx(tx: AppDbOrTx, owner: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`pending-assets:${owner}`}))`);
}

/**
 * Trashes the pending images matching `where`, one uploader at a time under its lock. `where`
 * is evaluated again after the lock is taken, so links committed meanwhile are seen.
 */
async function trashPendingAssets(
  db: AppDbOrTx,
  where: SQL | undefined,
  deletedAt: Date | SQL,
  actorName: string,
): Promise<number> {
  const owners = await db.selectDistinct({ owner: schema.assets.pendingOwner }).from(schema.assets).where(where);
  let trashed = 0;
  for (const { owner } of owners) {
    if (!owner) continue;
    trashed += await db.transaction(async (tx) => {
      await lockPendingOwnerTx(tx, owner);
      const rows = await tx
        .update(schema.assets)
        .set({ deletedAt, deletedByName: actorName })
        .where(and(eq(schema.assets.pendingOwner, owner), where))
        .returning({ id: schema.assets.id });
      return rows.length;
    });
  }
  return trashed;
}

/** Links the submitter's own unreviewed images that a new proposal's content uses. */
export async function linkProposalAssetsTx(
  tx: AppDbOrTx,
  input: { proposalId: string; spaceId: string; spaceSlug: string; principal: ApiKeyPrincipal; content: string },
): Promise<void> {
  const ids = [...new Set(referencedAssetIds(input.content, input.spaceSlug))].filter((id) => id.length <= 128);
  if (ids.length === 0) return;
  const owner = submitterIdOf(input.principal);
  await lockPendingOwnerTx(tx, owner);
  const owned = await tx
    .select({ id: schema.assets.id })
    .from(schema.assets)
    .where(
      and(
        eq(schema.assets.spaceId, input.spaceId),
        inArray(schema.assets.id, ids),
        eq(schema.assets.pendingOwner, owner),
        isNull(schema.assets.deletedAt),
      ),
    );
  if (owned.length === 0) return;
  await tx
    .insert(schema.proposalAssets)
    .values(owned.map((row) => ({ proposalId: input.proposalId, assetId: row.id })))
    .onConflictDoNothing();
}

/**
 * Turns the images of an approved proposal into normal attachments of the page it wrote. The
 * approved page's access rules then apply, even to an image first uploaded for a page that was
 * deleted permanently later.
 */
export async function promoteProposalAssetsTx(tx: AppDbOrTx, proposalId: string, documentId: string): Promise<void> {
  await tx
    .update(schema.assets)
    .set({ pendingOwner: null, documentId, pagePurgedAt: null })
    .where(
      and(
        isNotNull(schema.assets.pendingOwner),
        isNull(schema.assets.deletedAt),
        inArray(
          schema.assets.id,
          tx.select({ id: schema.proposalAssets.assetId }).from(schema.proposalAssets).where(eq(schema.proposalAssets.proposalId, proposalId)),
        ),
      ),
    );
}

/**
 * A proposal-mode key or grant wrote a page directly through its allowlist: the submitter's own
 * unreviewed files that the new content uses become normal attachments of that page, like an
 * approved proposal. Call inside the write transaction.
 */
export async function promoteOwnPendingAssetsTx(
  tx: AppDbOrTx,
  input: { spaceId: string; spaceSlug: string; principal: ApiKeyPrincipal; content: string; documentId: string },
): Promise<void> {
  const ids = [...new Set(referencedAssetIds(input.content, input.spaceSlug))].filter((id) => id.length <= 128);
  if (ids.length === 0) return;
  const owner = submitterIdOf(input.principal);
  await lockPendingOwnerTx(tx, owner);
  await tx
    .update(schema.assets)
    .set({ pendingOwner: null, documentId: input.documentId, pagePurgedAt: null })
    .where(
      and(
        eq(schema.assets.spaceId, input.spaceId),
        inArray(schema.assets.id, ids),
        eq(schema.assets.pendingOwner, owner),
        isNull(schema.assets.deletedAt),
      ),
    );
}

/** Whether a pending proposal, other than `exceptProposalId`, uses the asset of the outer row. */
function usedByPendingProposal(exceptProposalId?: string) {
  const except = exceptProposalId ? sql` and ${schema.proposals.id} <> ${exceptProposalId}` : sql``;
  return sql`(select 1 from ${schema.proposalAssets} inner join ${schema.proposals} on ${schema.proposals.id} = ${schema.proposalAssets.proposalId} where ${schema.proposalAssets.assetId} = ${schema.assets.id} and ${schema.proposals.status} = 'pending'${except})`;
}

/**
 * Moves the unreviewed images of a rejected or stale proposal to the trash, unless another pending
 * proposal still uses them. Does nothing for proposals in any other status.
 */
export async function releaseProposalAssets(db: AppDbOrTx, proposalId: string, actorName: string): Promise<void> {
  try {
    await trashProposalAssets(db, proposalId, actorName);
  } catch (error) {
    // The review itself is saved; the sweeper trashes images left unused later.
    console.error('[assets] pending_release_failed', sanitizeErrorForLog(error));
  }
}

async function trashProposalAssets(db: AppDbOrTx, proposalId: string, actorName: string): Promise<void> {
  const [proposal] = await db
    .select({ status: schema.proposals.status })
    .from(schema.proposals)
    .where(eq(schema.proposals.id, proposalId))
    .limit(1);
  if (!proposal || (proposal.status !== 'rejected' && proposal.status !== 'stale')) return;
  const where = and(
    isNotNull(schema.assets.pendingOwner),
    isNull(schema.assets.deletedAt),
    inArray(
      schema.assets.id,
      db.select({ id: schema.proposalAssets.assetId }).from(schema.proposalAssets).where(eq(schema.proposalAssets.proposalId, proposalId)),
    ),
    notExists(usedByPendingProposal(proposalId)),
  );
  await trashPendingAssets(db, where, sql`NOW()`, actorName);
}

/**
 * Moves to the trash the unreviewed images that no pending proposal uses and that are older than
 * {@link PENDING_ASSET_UNUSED_HOURS} hours: never submitted, or left behind by rejected proposals.
 */
export async function expireUnusedPendingAssets(db: AppDbOrTx, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - PENDING_ASSET_UNUSED_HOURS * HOUR_MS);
  const where = and(
    isNotNull(schema.assets.pendingOwner),
    isNull(schema.assets.deletedAt),
    lte(schema.assets.createdAt, cutoff),
    notExists(usedByPendingProposal()),
  );
  return trashPendingAssets(db, where, now, 'system');
}
