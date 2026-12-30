import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { structure, type StructuredData } from 'fumadocs-core/mdx-plugins/remark-structure';
import { sanitizeDbErrorMessage } from '../db';
import { schema } from '../db/schema';
import type { AppDb } from '../db/types';
import { splitFrontmatter } from '../docs/validate';
import { contentKinds } from './facets';
import { toTsVector } from './tokenize';

/** Bump when tokenization or stored sections change, so existing rows are rebuilt. */
export const SEARCH_INDEXER_VERSION = 2;

/** A search refreshes at most this many pages itself; larger backlogs go to the background. */
export const INLINE_SYNC_LIMIT = 20;
const BATCH_SIZE = 20;

/** What an up-to-date row must have been built from, computed from the live document. */
export const sourceHashSql = (): SQL<string> =>
  sql<string>`md5(concat_ws(chr(1), ${SEARCH_INDEXER_VERSION}::text, ${schema.documents.contentHash}, ${schema.documents.title}, ${schema.documents.description}))`;

/** Marks a row a forced rebuild still has to redo. Its content is current, so search keeps using it. */
const FORCED = 'force:';

/** True for index rows that describe the live page and may answer a query. */
export const usableRowSql = (): SQL =>
  sql`${schema.documentSearchIndex.sourceHash} IN (${sourceHashSql()}, ${FORCED} || ${sourceHashSql()})`;

/**
 * Lexemes that record what a page contains. They start with a colon, which no query term can,
 * so not even a prefix query reaches them.
 */
export const kindLexeme = (kind: string) => `':kind:${kind}'`;

const staleCondition = () =>
  sql`${schema.documents.deletedAt} IS NULL AND (${schema.documentSearchIndex.documentId} IS NULL OR ${schema.documentSearchIndex.sourceHash} <> ${sourceHashSql()})`;

async function findStaleIds(db: AppDb, limit: number, spaceIds?: readonly string[]): Promise<string[]> {
  const rows = await db
    .select({ id: schema.documents.id })
    .from(schema.documents)
    .leftJoin(schema.documentSearchIndex, eq(schema.documentSearchIndex.documentId, schema.documents.id))
    .where(and(staleCondition(), spaceIds ? inArray(schema.documents.spaceId, [...spaceIds]) : undefined))
    .limit(limit);
  return rows.map((row) => row.id);
}

function sectionsOf(body: string): StructuredData {
  try {
    const { headings, contents } = structure(body);
    return { headings, contents };
  } catch {
    return { headings: [], contents: [] };
  }
}

async function indexDocuments(db: AppDb, ids: readonly string[]): Promise<{ indexed: number; failed: string[] }> {
  const rows = await db
    .select({
      id: schema.documents.id,
      spaceId: schema.documents.spaceId,
      title: schema.documents.title,
      description: schema.documents.description,
      content: schema.documents.content,
      sourceHash: sourceHashSql(),
    })
    .from(schema.documents)
    .where(inArray(schema.documents.id, [...ids]));

  let indexed = 0;
  const failed: string[] = [];
  for (const row of rows) {
    await new Promise((resolve) => setImmediate(resolve));
    try {
      const { body } = splitFrontmatter(row.content);
      const sections = sectionsOf(body);
      if (row.description && !sections.contents.some((item) => item.content === row.description)) {
        sections.contents.unshift({ heading: undefined, content: row.description });
      }
      const { vector, truncated } = toTsVector([
        { weight: 'A', text: row.title },
        { weight: 'B', text: [row.description, ...sections.headings.map((item) => item.content)].join('\n\n') },
        { weight: 'C', text: sections.contents.map((item) => item.content).join('\n\n') },
        { weight: 'C', text: body },
      ]);
      const value = {
        spaceId: row.spaceId,
        sourceHash: row.sourceHash,
        tsv: sql`${[vector, ...contentKinds(body).map(kindLexeme)].join(' ')}::tsvector`,
        sections,
        truncated,
        indexedAt: new Date(),
      };
      await db
        .insert(schema.documentSearchIndex)
        .values({ documentId: row.id, ...value })
        .onConflictDoUpdate({
          target: schema.documentSearchIndex.documentId,
          set: value,
          // A slow indexer holding older content must not replace a newer row.
          setWhere: sql`EXISTS (SELECT 1 FROM ${schema.documents}
            WHERE ${schema.documents.id} = excluded.document_id AND excluded.source_hash = ${sourceHashSql()})`,
        });
      indexed += 1;
    } catch (error) {
      failed.push(row.id);
      console.error(`[search] could not index document ${row.id}: ${sanitizeDbErrorMessage(error).slice(0, 300)}`);
    }
  }
  return { indexed, failed };
}

export interface RebuildOptions {
  /** Re-index every page, not only missing and outdated ones. */
  force?: boolean;
  /** Stop after this many pages; running again continues where this left off. */
  maxDocuments?: number;
  spaceIds?: readonly string[];
  onProgress?: (indexed: number) => void;
}

/**
 * Brings the index up to date in batches. Progress lives in the rows themselves, so an
 * interrupted run (including a forced one) is finished by simply running it again.
 */
export async function rebuildSearchIndex(
  db: AppDb,
  options: RebuildOptions = {},
): Promise<{ indexed: number; failed: number }> {
  if (options.force) {
    const column = schema.documentSearchIndex.sourceHash;
    await db
      .update(schema.documentSearchIndex)
      .set({ sourceHash: sql`${FORCED} || ${column}` })
      .where(
        and(
          sql`NOT starts_with(${column}, ${FORCED})`,
          options.spaceIds ? inArray(schema.documentSearchIndex.spaceId, [...options.spaceIds]) : undefined,
        ),
      );
  }
  const max = options.maxDocuments ?? Number.POSITIVE_INFINITY;
  const failed = new Set<string>();
  let indexed = 0;
  while (indexed < max) {
    const candidates = await findStaleIds(db, BATCH_SIZE + failed.size, options.spaceIds);
    const batch = candidates.filter((id) => !failed.has(id)).slice(0, Math.min(BATCH_SIZE, max - indexed));
    if (batch.length === 0) break;
    const result = await indexDocuments(db, batch);
    result.failed.forEach((id) => failed.add(id));
    indexed += result.indexed;
    options.onProgress?.(indexed);
  }
  return { indexed, failed: failed.size };
}

const globalRebuild = globalThis as typeof globalThis & { __nextstianSearchRebuild?: Promise<void> };

export const isSearchRebuildRunning = () => Boolean(globalRebuild.__nextstianSearchRebuild);

/**
 * Starts one background rebuild per process. Calls made while it runs join it, except a
 * forced rebuild, which runs after the current one.
 */
export function startSearchRebuild(db: AppDb, options: Pick<RebuildOptions, 'force'> = {}): Promise<void> {
  const running = globalRebuild.__nextstianSearchRebuild;
  if (running && options.force) return running.then(() => startSearchRebuild(db, options));
  return (globalRebuild.__nextstianSearchRebuild ??= rebuildSearchIndex(db, options)
    .then(() => undefined)
    .catch((error) => {
      console.error(`[search] index rebuild stopped: ${sanitizeDbErrorMessage(error).slice(0, 300)}`);
    })
    .finally(() => {
      globalRebuild.__nextstianSearchRebuild = undefined;
    }));
}

export const waitForSearchRebuild = () => globalRebuild.__nextstianSearchRebuild ?? Promise.resolve();

/** Also bounds how long a change the markers cannot show, such as removed index rows, goes unnoticed. */
const FRESHNESS_TTL_MS = 5 * 60_000;

const globalFreshness = globalThis as typeof globalThis & {
  __nextstianSearchFresh?: Map<string, { marker: string; at: number }>;
};
const freshSpaces = (globalFreshness.__nextstianSearchFresh ??= new Map());

export const resetSearchFreshness = () => freshSpaces.clear();

/**
 * Changes whenever a page of the space is written: writes bump the space version or the page's
 * `updated_at`. Both are index lookups, unlike comparing every row with its page.
 */
async function writeMarkers(db: AppDb, spaceIds: readonly string[]): Promise<Map<string, string>> {
  const result = await db.execute(sql`
    SELECT ${schema.spaces.id} AS id, concat_ws('|', ${schema.spaces.version}, (
      SELECT max(${schema.documents.updatedAt}) FROM ${schema.documents}
      WHERE ${schema.documents.spaceId} = ${schema.spaces.id} AND ${schema.documents.deletedAt} IS NULL
    )) AS marker
    FROM ${schema.spaces}
    WHERE ${schema.spaces.id} IN (SELECT jsonb_array_elements_text(${JSON.stringify(spaceIds)}::jsonb))
  `);
  return new Map((result as unknown as { rows: Array<{ id: string; marker: string }> }).rows.map((row) => [row.id, row.marker]));
}

/**
 * True when every live page of these spaces is indexed. A small backlog (normal edits) is
 * indexed first; a large one (first boot, upgrade, import) starts a background rebuild.
 * Spaces without writes since the last complete check are not compared again. This decides
 * completeness only: a query never uses a row that does not match its live page.
 */
export async function ensureSearchIndex(db: AppDb, spaceIds: readonly string[]): Promise<boolean> {
  const markers = await writeMarkers(db, spaceIds);
  const now = Date.now();
  const changed = spaceIds.filter((id) => {
    const seen = freshSpaces.get(id);
    return !seen || seen.marker !== markers.get(id) || now - seen.at > FRESHNESS_TTL_MS;
  });
  if (changed.length === 0) return true;
  const stale = await findStaleIds(db, INLINE_SYNC_LIMIT + 1, changed);
  if (stale.length > INLINE_SYNC_LIMIT) {
    void startSearchRebuild(db);
    return false;
  }
  if (stale.length > 0 && (await indexDocuments(db, stale)).failed.length > 0) return false;
  for (const id of changed) freshSpaces.set(id, { marker: markers.get(id)!, at: now });
  return true;
}

export interface SpaceIndexHealth {
  space: string;
  total: number;
  indexed: number;
  outdated: number;
  missing: number;
  /** Indexed pages too large to be indexed completely. */
  truncated: number;
  lastIndexedAt: string | null;
}

export interface SearchIndexHealth {
  status: 'ready' | 'rebuilding' | 'incomplete';
  indexerVersion: number;
  total: number;
  indexed: number;
  spaces: SpaceIndexHealth[];
}

export async function getSearchIndexHealth(db: AppDb): Promise<SearchIndexHealth> {
  const index = schema.documentSearchIndex;
  const fresh = sql`${index.sourceHash} = ${sourceHashSql()}`;
  const rows = await db
    .select({
      space: schema.spaces.slug,
      total: sql<number>`count(*)::int`,
      indexed: sql<number>`(count(*) FILTER (WHERE ${fresh}))::int`,
      missing: sql<number>`(count(*) FILTER (WHERE ${index.documentId} IS NULL))::int`,
      truncated: sql<number>`(count(*) FILTER (WHERE ${index.truncated}))::int`,
      lastIndexedAt: sql<string | null>`max(${index.indexedAt})`,
    })
    .from(schema.documents)
    .innerJoin(schema.spaces, eq(schema.spaces.id, schema.documents.spaceId))
    .leftJoin(index, eq(index.documentId, schema.documents.id))
    .where(sql`${schema.documents.deletedAt} IS NULL`)
    .groupBy(schema.spaces.slug)
    .orderBy(schema.spaces.slug);

  const spaces = rows.map((row) => ({
    ...row,
    outdated: row.total - row.indexed - row.missing,
    lastIndexedAt: row.lastIndexedAt ? new Date(row.lastIndexedAt).toISOString() : null,
  }));
  const total = spaces.reduce((sum, row) => sum + row.total, 0);
  const indexed = spaces.reduce((sum, row) => sum + row.indexed, 0);
  const status = isSearchRebuildRunning() ? 'rebuilding' : indexed === total ? 'ready' : 'incomplete';
  return { status, indexerVersion: SEARCH_INDEXER_VERSION, total, indexed, spaces };
}
