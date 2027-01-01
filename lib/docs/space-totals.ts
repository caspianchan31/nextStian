import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { isPathAllowedInSpace, type Principal } from '../auth/types';
import { schema, type AppDbOrTx } from '../db';
import { contentSignature } from './signature';

export interface VisiblePage {
  docId: string;
  path: string;
  version: number;
  title: string;
  updatedAt: string;
}

/** Space totals worked out from the pages one reader can see. */
export interface VisibleSpaceTotals {
  docCount: number;
  /** Changes whenever a visible page is added, edited, retitled or removed. */
  version: number;
  revisions: number;
  /** MCP calls are only counted per space, so a reader who cannot see every page gets none. */
  calls: number;
  signature: string;
  /** The latest visible page change, or null when no page is visible. */
  updatedAt: string | null;
}

/** Spaces that hold at least one live restricted page. Pages outside them follow the space role. */
export async function spacesWithRestrictedPages(db: AppDbOrTx, spaceIds: readonly string[]): Promise<Set<string>> {
  if (spaceIds.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ spaceId: schema.documents.spaceId })
    .from(schema.documents)
    .where(
      and(
        inArray(schema.documents.spaceId, [...spaceIds]),
        eq(schema.documents.accessMode, 'restricted'),
        isNull(schema.documents.deletedAt),
      ),
    );
  return new Set(rows.map((row) => row.spaceId));
}

/**
 * Returns null when the reader can see every live page, so the space-wide totals apply unchanged.
 * Otherwise returns totals over the visible pages only.
 */
export async function visibleSpaceTotals(
  db: AppDbOrTx,
  principal: Principal,
  spaceId: string,
  loadVisible: () => Promise<readonly VisiblePage[]>,
  hasRestrictedPages?: boolean,
): Promise<VisibleSpaceTotals | null> {
  const wholeSpace = isPathAllowedInSpace(principal, spaceId, '');
  if (wholeSpace) {
    const restricted = hasRestrictedPages ?? (await spacesWithRestrictedPages(db, [spaceId])).has(spaceId);
    if (!restricted) return null;
  }
  const visible = await loadVisible();
  const visibleIds = new Set(visible.map((page) => page.docId));

  if (wholeSpace) {
    // Read after the visible pages, so a page created in between counts as unseen.
    const live = await db
      .select({ id: schema.documents.id })
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, spaceId), isNull(schema.documents.deletedAt)));
    if (live.every((row) => visibleIds.has(row.id))) return null;
  }

  const revisionRows = await db
    .select({ documentId: schema.revisions.documentId, count: sql<number>`count(*)::int` })
    .from(schema.revisions)
    .where(eq(schema.revisions.spaceId, spaceId))
    .groupBy(schema.revisions.documentId);
  const revisions = revisionRows.reduce(
    (total, row) => (visibleIds.has(row.documentId) ? total + Number(row.count) : total),
    0,
  );

  return {
    docCount: visible.length,
    version: visible.reduce((total, page) => total + page.version, 0),
    revisions,
    calls: 0,
    signature: contentSignature([...visible]),
    updatedAt: visible.reduce<string | null>(
      (latest, page) => (latest === null || Date.parse(page.updatedAt) > Date.parse(latest) ? page.updatedAt : latest),
      null,
    ),
  };
}
