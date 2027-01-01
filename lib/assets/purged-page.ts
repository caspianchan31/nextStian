import { and, eq, inArray, isNotNull, isNull, ne, notExists, or, sql } from 'drizzle-orm';
import { schema, type AppDbOrTx } from '../db';

/** Pending proposals that do not target `documentId`, including proposals for new pages. */
function otherPendingProposal(documentId: string) {
  return and(
    eq(schema.proposals.status, 'pending'),
    or(isNull(schema.proposals.documentId), ne(schema.proposals.documentId, documentId)),
  );
}

/** Whether a pending proposal for another page links the asset of the outer row. */
function linkedToOtherPendingProposal(tx: AppDbOrTx, documentId: string) {
  return tx
    .select({ one: sql`1` })
    .from(schema.proposalAssets)
    .innerJoin(schema.proposals, eq(schema.proposals.id, schema.proposalAssets.proposalId))
    .where(and(sql`${schema.proposalAssets.assetId} = ${schema.assets.id}`, otherPendingProposal(documentId)));
}

/**
 * Conditions that hold when nothing besides the page `documentId` uses the asset of the outer row:
 * no page in any space mentions it, deleted pages included, and no pending proposal for another
 * page mentions or links it.
 */
function unusedElsewhere(tx: AppDbOrTx, documentId: string) {
  return [
    notExists(
      tx
        .select({ one: sql`1` })
        .from(schema.documents)
        .where(and(ne(schema.documents.id, documentId), sql`strpos(${schema.documents.content}, ${schema.assets.id}) > 0`)),
    ),
    notExists(
      tx
        .select({ one: sql`1` })
        .from(schema.proposals)
        .where(and(otherPendingProposal(documentId), sql`strpos(${schema.proposals.proposedContent}, ${schema.assets.id}) > 0`)),
    ),
    notExists(linkedToOtherPendingProposal(tx, documentId)),
  ];
}

/**
 * Settles the assets of a page that is being deleted permanently. Call in the purge transaction,
 * with the space locked and before the page row is removed.
 *
 * The page's assets, and the unreviewed images only its pending proposals used, are marked with
 * `pagePurgedAt`, so only space owners and admins can see or manage them afterwards. Those no
 * other page or pending proposal uses go to the asset trash and are removed after the usual
 * trash window. Unused upload links for the page are dropped.
 */
export async function settlePurgedPageAssetsTx(
  tx: AppDbOrTx,
  input: { spaceId: string; documentId: string; actorName: string; now: Date },
): Promise<{ trashed: number; kept: number }> {
  const { spaceId, documentId, actorName, now } = input;
  const ofPage = and(eq(schema.assets.spaceId, spaceId), eq(schema.assets.documentId, documentId));

  await tx
    .delete(schema.assetUploadTokens)
    .where(and(eq(schema.assetUploadTokens.spaceId, spaceId), eq(schema.assetUploadTokens.documentId, documentId)));

  const trashed = await tx
    .update(schema.assets)
    .set({ pagePurgedAt: now, deletedAt: now, deletedByName: actorName })
    .where(and(ofPage, isNull(schema.assets.deletedAt), ...unusedElsewhere(tx, documentId)))
    .returning({ id: schema.assets.id });
  const kept = await tx
    .update(schema.assets)
    .set({ pagePurgedAt: now })
    .where(and(ofPage, isNull(schema.assets.pagePurgedAt), isNull(schema.assets.deletedAt)))
    .returning({ id: schema.assets.id });
  await tx
    .update(schema.assets)
    .set({ pagePurgedAt: now })
    .where(and(ofPage, isNull(schema.assets.pagePurgedAt)));

  const onlyForPage = await tx
    .select({ id: schema.assets.id, deletedAt: schema.assets.deletedAt })
    .from(schema.assets)
    .where(
      and(
        eq(schema.assets.spaceId, spaceId),
        isNotNull(schema.assets.pendingOwner),
        isNull(schema.assets.pagePurgedAt),
        inArray(
          schema.assets.id,
          tx
            .select({ id: schema.proposalAssets.assetId })
            .from(schema.proposalAssets)
            .innerJoin(schema.proposals, eq(schema.proposals.id, schema.proposalAssets.proposalId))
            .where(and(eq(schema.proposals.documentId, documentId), eq(schema.proposals.status, 'pending'))),
        ),
        notExists(linkedToOtherPendingProposal(tx, documentId)),
      ),
    );
  const live = onlyForPage.filter((row) => !row.deletedAt).map((row) => row.id);
  const inTrash = onlyForPage.filter((row) => row.deletedAt).map((row) => row.id);
  if (live.length > 0) {
    await tx
      .update(schema.assets)
      .set({ pagePurgedAt: now, deletedAt: now, deletedByName: actorName })
      .where(inArray(schema.assets.id, live));
  }
  if (inTrash.length > 0) {
    await tx.update(schema.assets).set({ pagePurgedAt: now }).where(inArray(schema.assets.id, inTrash));
  }
  await tx
    .delete(schema.proposalAssets)
    .where(
      inArray(
        schema.proposalAssets.proposalId,
        tx.select({ id: schema.proposals.id }).from(schema.proposals).where(eq(schema.proposals.documentId, documentId)),
      ),
    );

  return { trashed: trashed.length + live.length, kept: kept.length };
}
