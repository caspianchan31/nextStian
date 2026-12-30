import { and, eq, inArray } from 'drizzle-orm';
import { schema, type AppTx } from '../db';
import { redirectSlug } from './paths';

/** A page now lives at this path, so an older redirect from the same URL no longer applies. */
export async function releaseRedirectsTx(tx: AppTx, spaceId: string, docPaths: readonly string[]) {
  if (docPaths.length === 0) return;
  await tx
    .delete(schema.documentRedirects)
    .where(
      and(
        eq(schema.documentRedirects.spaceId, spaceId),
        inArray(schema.documentRedirects.fromSlug, docPaths.map(redirectSlug)),
      ),
    );
}

/** Points the old URL of every relocated page at that page. */
export async function recordRedirectsTx(
  tx: AppTx,
  spaceId: string,
  moves: ReadonlyArray<{ documentId: string; from: string; to: string }>,
  now: Date,
) {
  await releaseRedirectsTx(tx, spaceId, moves.map((move) => move.to));
  const occupied = new Set(moves.map((move) => redirectSlug(move.to)));
  for (const move of moves) {
    const fromSlug = redirectSlug(move.from);
    if (occupied.has(fromSlug)) continue;
    await tx
      .insert(schema.documentRedirects)
      .values({ spaceId, fromSlug, documentId: move.documentId, createdAt: now })
      .onConflictDoUpdate({
        target: [schema.documentRedirects.spaceId, schema.documentRedirects.fromSlug],
        set: { documentId: move.documentId, createdAt: now },
      });
  }
}
