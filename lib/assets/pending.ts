import { and, eq, inArray, isNotNull, isNull, lte, notExists, sql } from 'drizzle-orm';
import { sanitizeErrorForLog } from '../auth/guard';
import type { ApiKeyPrincipal, Principal } from '../auth/types';
import { schema, type AppDbOrTx } from '../db';
import { referencedAssetIds } from '../docs/bundle-assets';
import { AssetStatusError, payloadTooLargeError } from './magic';

/** Largest image a proposal-mode key or OAuth grant may upload before review. */
export const PENDING_ASSET_MAX_BYTES = 5 * 1024 * 1024;
/** Unreviewed images one proposal-mode key or OAuth grant may hold at a time. */
export const PENDING_ASSET_MAX_COUNT = 20;
/** Total size of the unreviewed images one proposal-mode key or OAuth grant may hold. */
export const PENDING_ASSET_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
/** Hours an unreviewed image may stay unused by any pending proposal before it is deleted. */
export const PENDING_ASSET_UNUSED_HOURS = 24;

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
 * Rejects an upload that would take the owner over the unreviewed-image limits. Call inside the
 * transaction that inserts the asset; the lock keeps parallel uploads from passing together.
 */
export async function assertPendingQuotaTx(tx: AppDbOrTx, owner: string, addBytes: number): Promise<void> {
  if (addBytes > PENDING_ASSET_MAX_BYTES) {
    throw payloadTooLargeError(PENDING_ASSET_MAX_BYTES);
  }
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`pending-assets:${owner}`}))`);
  const [usage] = await tx
    .select({
      count: sql<number>`count(*)::int`,
      bytes: sql<number>`coalesce(sum(${schema.assets.sizeBytes}), 0)::bigint`,
    })
    .from(schema.assets)
    .where(and(eq(schema.assets.pendingOwner, owner), isNull(schema.assets.deletedAt)));
  const count = Number(usage?.count ?? 0);
  const bytes = Number(usage?.bytes ?? 0);
  if (count + 1 > PENDING_ASSET_MAX_COUNT || bytes + addBytes > PENDING_ASSET_MAX_TOTAL_BYTES) {
    throw new AssetStatusError(
      413,
      'pending_quota_exceeded',
      'bad_request',
      `Too many images are waiting for review (at most ${PENDING_ASSET_MAX_COUNT} images and ${Math.floor(PENDING_ASSET_MAX_TOTAL_BYTES / (1024 * 1024))} MiB). Reuse uploaded images or wait for proposals to be reviewed.`,
      { pendingCount: count, pendingBytes: bytes, maxCount: PENDING_ASSET_MAX_COUNT, maxTotalBytes: PENDING_ASSET_MAX_TOTAL_BYTES },
    );
  }
}

/** Links the submitter's own unreviewed images that a new proposal's content uses. */
export async function linkProposalAssetsTx(
  tx: AppDbOrTx,
  input: { proposalId: string; spaceId: string; spaceSlug: string; principal: ApiKeyPrincipal; content: string },
): Promise<void> {
  const ids = [...new Set(referencedAssetIds(input.content, input.spaceSlug))].filter((id) => id.length <= 128);
  if (ids.length === 0) return;
  const owned = await tx
    .select({ id: schema.assets.id })
    .from(schema.assets)
    .where(
      and(
        eq(schema.assets.spaceId, input.spaceId),
        inArray(schema.assets.id, ids),
        eq(schema.assets.pendingOwner, submitterIdOf(input.principal)),
        isNull(schema.assets.deletedAt),
      ),
    );
  if (owned.length === 0) return;
  await tx
    .insert(schema.proposalAssets)
    .values(owned.map((row) => ({ proposalId: input.proposalId, assetId: row.id })))
    .onConflictDoNothing();
}

/** Turns the images of an approved proposal into normal attachments of the page it wrote. */
export async function promoteProposalAssetsTx(tx: AppDbOrTx, proposalId: string, documentId: string): Promise<void> {
  await tx
    .update(schema.assets)
    .set({ pendingOwner: null, documentId })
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
  await db
    .update(schema.assets)
    .set({ deletedAt: sql`NOW()`, deletedByName: actorName })
    .where(
      and(
        isNotNull(schema.assets.pendingOwner),
        isNull(schema.assets.deletedAt),
        inArray(
          schema.assets.id,
          db.select({ id: schema.proposalAssets.assetId }).from(schema.proposalAssets).where(eq(schema.proposalAssets.proposalId, proposalId)),
        ),
        notExists(usedByPendingProposal(proposalId)),
      ),
    );
}

/**
 * Moves to the trash the unreviewed images that no pending proposal uses and that are older than
 * {@link PENDING_ASSET_UNUSED_HOURS} hours: never submitted, or left behind by rejected proposals.
 */
export async function expireUnusedPendingAssets(db: AppDbOrTx, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - PENDING_ASSET_UNUSED_HOURS * HOUR_MS);
  const rows = await db
    .update(schema.assets)
    .set({ deletedAt: now, deletedByName: 'system' })
    .where(
      and(
        isNotNull(schema.assets.pendingOwner),
        isNull(schema.assets.deletedAt),
        lte(schema.assets.createdAt, cutoff),
        notExists(usedByPendingProposal()),
      ),
    )
    .returning({ id: schema.assets.id });
  return rows.length;
}
