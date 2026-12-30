import { sql, type SQL } from 'drizzle-orm';
import type { StructuredData } from 'fumadocs-core/mdx-plugins/remark-structure';
import { allowedPathPrefixes, type Principal } from '../auth/types';
import { schema } from '../db/schema';
import type { AppDb } from '../db/types';
import { CONTENT_KINDS, type ContentKind, type SearchFilters } from './facets';
import { findNeedle, highlightRanges } from './highlight';
import { kindLexeme, usableRowSql } from './indexer';
import { blockedPageIds, readablePages, type ReadablePage, type SearchScope } from './pages';
import { fuseRankings, vectorCandidates } from './retrieval';
import { normalizeSearchText, type SearchTerms } from './tokenize';

/** Same per-page cap as the in-memory search: the page itself plus seven sections. */
const MAX_SECTION_HITS = 7;
const PAGE_BATCH = 20;
/**
 * Only this many top candidates are read in full for the exact-phrase boost and re-ranked by
 * path. Fixed, so the order stays the same whichever result page is requested.
 */
const RANK_WINDOW = 200;
/** Facets count at most this many of the best matches. */
export const FACET_WINDOW = 2_000;

export interface IndexedPage {
  pageId: string;
  url: string;
  title: string;
  breadcrumbs: string[] | undefined;
}

export interface IndexedHit {
  id: string;
  type: 'page' | 'heading' | 'text';
  content: string;
  url: string;
  /** Set on page hits only, like the in-memory search. */
  breadcrumbs?: string[];
  pageId: string;
  /** The revision this hit was read from. */
  version: number;
  citationUrl: string;
  /** UTF-16 offsets into `content`. */
  highlights: Array<[number, number]>;
}

export const citationUrl = (pageId: string, version: number, anchor?: string) =>
  `/cite/${encodeURIComponent(pageId)}/${version}${anchor ? `#${anchor}` : ''}`;

/** NFKC on both sides, so full-width punctuation and letters still match the phrase. */
const folded = (column: unknown) => sql`lower(normalize(${column}, NFKC))`;
const textList = (values: readonly string[]) => sql`(SELECT jsonb_array_elements_text(${JSON.stringify(values)}::jsonb))`;

function pathUnder(prefix: string): SQL {
  const path = sql`normalize(${schema.documents.path}, NFC)`;
  const value = sql`${prefix}::text`;
  return sql`(${path} IN (${value}, ${value} || '.md', ${value} || '.mdx') OR starts_with(${path}, ${value} || '/'))`;
}

/** Narrows each space to the key's path prefixes and the requested folder. */
function scopeCondition(principal: Principal, scopes: readonly SearchScope[]): SQL {
  const parts = scopes.map(({ space, folder }) => {
    const conditions = [sql`${schema.documents.spaceId} = ${space.id}`];
    const prefixes = allowedPathPrefixes(principal, space.id);
    if (prefixes) conditions.push(prefixes.length ? sql`(${sql.join(prefixes.map(pathUnder), sql` OR `)})` : sql`false`);
    if (folder) conditions.push(pathUnder(folder));
    return sql`(${sql.join(conditions, sql` AND `)})`;
  });
  return sql`(${sql.join(parts, sql` OR `)})`;
}

interface Candidate {
  id: string;
  title_hit: boolean;
  phrase_hit: boolean;
  /** Indexes of the query terms found in the page. */
  terms: number[];
  kinds: ContentKind[];
}

interface CandidateQuery {
  db: AppDb;
  principal: Principal;
  terms: SearchTerms;
  scopes: readonly SearchScope[];
  filters: SearchFilters;
  blocked: readonly string[];
}

/** Matching pages in rank order. With `ids`, those pages whether or not they match the words. */
async function candidates(
  input: CandidateQuery,
  page: { limit: number; offset?: number; ids?: readonly string[]; kinds?: boolean },
): Promise<Candidate[]> {
  const { principal, terms, scopes, filters, blocked } = input;
  const index = schema.documentSearchIndex;
  const documents = schema.documents;
  const all = sql`${terms.allQuery}::tsquery`;
  const any = sql`${terms.anyQuery}::tsquery`;
  const spaceIds = scopes.map((scope) => scope.space.id);

  const conditions = [
    page.ids ? sql`${documents.id} IN ${textList(page.ids)}` : sql`${index.tsv} @@ ${any}`,
    sql`${documents.deletedAt} IS NULL`,
    usableRowSql(),
    scopeCondition(principal, scopes),
    sql`NOT EXISTS (SELECT 1 FROM blocked WHERE blocked.id = ${documents.id})`,
  ];
  if (filters.ancestor) conditions.push(sql`EXISTS (SELECT 1 FROM subtree WHERE subtree.id = ${documents.id})`);
  if (filters.author) conditions.push(sql`${documents.updatedById} = ${filters.author}`);
  if (filters.updatedAfter) {
    conditions.push(sql`${documents.updatedAt} >= ${filters.updatedAfter.toISOString()}::timestamptz`);
  }
  if (filters.updatedBefore) {
    conditions.push(sql`${documents.updatedAt} <= ${filters.updatedBefore.toISOString()}::timestamptz`);
  }
  if (filters.contentType) {
    conditions.push(sql`${index.tsv} @@ ${filters.contentType.map(kindLexeme).join(' | ')}::tsquery`);
  }

  const below = (name: SQL, roots: SQL) => sql`
    ${name}(id, space_id) AS (
      SELECT ${documents.id}, ${documents.spaceId} FROM ${documents} WHERE ${roots}
      UNION
      SELECT ${documents.id}, ${documents.spaceId} FROM ${documents}
      INNER JOIN ${name} ON ${documents.parentId} = ${name}.id AND ${documents.spaceId} = ${name}.space_id
      WHERE ${documents.deletedAt} IS NULL
    )`;
  const result = await input.db.execute(sql`
    WITH RECURSIVE ${below(sql`blocked`, sql`${documents.id} IN ${textList(blocked)}`)},
    ${below(
      sql`subtree`,
      sql`${documents.id} = ${filters.ancestor ?? ''} AND ${documents.spaceId} IN ${textList(spaceIds)} AND ${documents.deletedAt} IS NULL`,
    )},
    matched AS (
      SELECT
        ${documents.id} AS id,
        strpos(${folded(documents.title)}, ${terms.phrase}) > 0 AS title_hit,
        ${index.tsv} @@ ${all} AS all_hit,
        ts_rank(${index.tsv}, ${any}) AS rank,
        ${documents.updatedAt} AS updated_at
      FROM ${index}
      INNER JOIN ${documents} ON ${documents.id} = ${index.documentId}
      WHERE ${sql.join(conditions, sql` AND `)}
    ), ordered AS (
      SELECT *, row_number() OVER (ORDER BY title_hit DESC, all_hit DESC, rank DESC, updated_at DESC, id) AS position
      FROM matched
    ), boosted AS (
      SELECT
        ordered.id, ordered.title_hit, ordered.all_hit, ordered.position,
        CASE
          WHEN ordered.all_hit AND ordered.position <= ${RANK_WINDOW}
          THEN strpos(${folded(documents.content)}, ${terms.phrase}) > 0
          ELSE false
        END AS phrase_hit
      FROM ordered
      INNER JOIN ${documents} ON ${documents.id} = ordered.id
      ORDER BY title_hit DESC, all_hit DESC, phrase_hit DESC, position
      LIMIT ${page.limit} OFFSET ${page.offset ?? 0}
    )
    SELECT
      boosted.id AS id,
      boosted.title_hit,
      boosted.phrase_hit,
      (SELECT coalesce(jsonb_agg(term.n - 1), '[]'::jsonb)
        FROM jsonb_array_elements_text(${JSON.stringify(terms.termQueries)}::jsonb) WITH ORDINALITY AS term(q, n)
        WHERE stored.tsv @@ term.q::tsquery) AS terms,
      (SELECT coalesce(jsonb_agg(kind.name), '[]'::jsonb)
        FROM jsonb_array_elements_text(${JSON.stringify(page.kinds ? CONTENT_KINDS : [])}::jsonb) AS kind(name)
        WHERE stored.tsv @@ (''':kind:' || kind.name || '''')::tsquery) AS kinds
    FROM boosted
    INNER JOIN ${index} ON ${index.documentId} = boosted.id
    -- Unpacks each large tsvector once; every match against the stored column would unpack it again.
    CROSS JOIN LATERAL (SELECT ${index.tsv} || ''::tsvector AS tsv OFFSET 0) AS stored
    ORDER BY boosted.title_hit DESC, boosted.all_hit DESC, boosted.phrase_hit DESC, boosted.position
  `);
  return (result as unknown as { rows: Candidate[] }).rows;
}

/**
 * Path-aware order: after title phrases, pages whose words, path and parent titles together cover
 * the query come first, then exact phrases, then the number of terms the location names. This
 * tells pages with the same title apart. Ties keep the database order.
 */
function rankByPath(rows: readonly Candidate[], pages: ReadonlyMap<string, ReadablePage>, terms: SearchTerms) {
  return rows
    .map((row, position) => {
      const page = pages.get(row.id)!;
      const location = normalizeSearchText(
        [...page.ancestors.map((item) => item.title), page.path.replace(/\.mdx?$/, '')].join(' / '),
      );
      const named = terms.needles.map((needle) => findNeedle(location, needle) !== -1);
      const matched = new Set(row.terms);
      const covered = named.every((inPath, index) => inPath || matched.has(index));
      return { row, position, key: [+row.title_hit, +covered, +row.phrase_hit, named.filter(Boolean).length] };
    })
    .sort((a, b) => {
      const difference = a.key.findIndex((value, index) => value !== b.key[index]);
      return difference === -1 ? a.position - b.position : b.key[difference] - a.key[difference];
    })
    .map((entry) => entry.row);
}

export interface RankedPage extends ReadablePage {
  kinds: ContentKind[];
}

export interface FoundPages {
  /** Readable matches, best first, at least `limit` of them when there are that many. */
  pages: RankedPage[];
  /** Set when facets were requested: every counted match, and whether that is all of them. */
  counted?: { pages: RankedPage[]; complete: boolean };
}

export async function findPages(
  db: AppDb,
  principal: Principal,
  terms: SearchTerms,
  scopes: readonly SearchScope[],
  options: { limit: number; filters?: SearchFilters; facets?: boolean },
): Promise<FoundPages> {
  if (scopes.length === 0) return { pages: [] };
  const input: CandidateQuery = {
    db,
    principal,
    terms,
    scopes,
    filters: options.filters ?? {},
    blocked: await blockedPageIds(db, principal, scopes),
  };
  const kinds = options.facets;
  const window = options.facets ? FACET_WINDOW : RANK_WINDOW;
  const readable = new Map<string, ReadablePage>();
  const check = async (rows: readonly Candidate[]) => {
    for (const [id, page] of await readablePages(db, principal, scopes, rows.map((row) => row.id))) readable.set(id, page);
    return rows.filter((row) => readable.has(row.id));
  };

  const first = await candidates(input, { limit: window, kinds });
  const visible = await check(first);
  let ranked = rankByPath(visible.slice(0, RANK_WINDOW), readable, terms);

  const suggested = await vectorCandidates(terms.phrase, scopes.map((scope) => scope.space.id));
  if (suggested.length) {
    const extra = await check(await candidates(input, { limit: suggested.length, ids: suggested, kinds }));
    const rows = new Map([...extra, ...ranked].map((row) => [row.id, row]));
    const order = suggested.filter((id) => rows.has(id));
    ranked = fuseRankings(ranked.map((row) => row.id), order).map((id) => rows.get(id)!);
  }

  const taken = new Set(ranked.map((row) => row.id));
  const append = (rows: readonly Candidate[]) => {
    for (const row of rows) {
      if (taken.has(row.id)) continue;
      taken.add(row.id);
      ranked.push(row);
    }
  };
  append(visible.slice(RANK_WINDOW));
  let offset = first.length;
  let exhausted = first.length < window;
  while (ranked.length < options.limit && !exhausted) {
    // Fetch the whole shortfall at once: every pass ranks all matches again.
    const size = Math.max(window, options.limit - ranked.length);
    const rows = await candidates(input, { limit: size, offset, kinds });
    offset += rows.length;
    exhausted = rows.length < size;
    append(await check(rows));
  }

  const withKinds = (row: Candidate): RankedPage => ({ ...readable.get(row.id)!, kinds: row.kinds });
  return {
    pages: ranked.slice(0, options.limit).map(withKinds),
    ...(options.facets ? { counted: { pages: visible.map(withKinds), complete: first.length < window } } : {}),
  };
}

function sectionHits(
  page: IndexedPage,
  version: number,
  sections: StructuredData,
  terms: SearchTerms,
  onePerUrl: boolean,
): IndexedHit[] {
  const candidateSections = [
    ...sections.headings.map((item) => ({ type: 'heading' as const, anchor: item.id, content: item.content })),
    ...sections.contents.map((item) => ({ type: 'text' as const, anchor: item.heading, content: item.content })),
  ];
  const scored = candidateSections.flatMap((candidate) => {
    const text = normalizeSearchText(candidate.content);
    const matched = terms.needles.filter((needle) => text.includes(needle)).length;
    const score = text.includes(terms.phrase) ? terms.needles.length + 1 : matched;
    return score > 0 ? [{ ...candidate, score }] : [];
  });
  scored.sort((a, b) => b.score - a.score);

  // The page item already covers this link, unless its title does not show why the page matched.
  const seen = new Set(highlightRanges(page.title, terms.needles).length ? [page.url] : []);
  const hits: IndexedHit[] = [];
  for (const candidate of scored) {
    const url = candidate.anchor ? `${page.url}#${candidate.anchor}` : page.url;
    if (onePerUrl && seen.has(url)) continue;
    seen.add(url);
    hits.push({
      id: `${page.url}#${hits.length}`,
      type: candidate.type,
      content: candidate.content,
      url,
      pageId: page.pageId,
      version,
      citationUrl: citationUrl(page.pageId, version, candidate.anchor),
      highlights: highlightRanges(candidate.content, terms.needles),
    });
    if (hits.length >= MAX_SECTION_HITS) break;
  }
  return hits;
}

/**
 * Each page followed by its matching headings and paragraphs, capped at `limit` items. Text and
 * version are read together, so a citation names the revision its snippet came from.
 * `onePerUrl` keeps one item per link, which is what the web results list shows. The one repeat
 * is a page's intro text, listed when its title does not contain any query term.
 */
export async function pageHits(
  db: AppDb,
  terms: SearchTerms,
  pages: readonly IndexedPage[],
  limit: number,
  onePerUrl = true,
): Promise<IndexedHit[]> {
  const hits: IndexedHit[] = [];
  for (let start = 0; start < pages.length && hits.length < limit; start += PAGE_BATCH) {
    const batch = pages.slice(start, start + PAGE_BATCH);
    const result = await db.execute(sql`
      SELECT ${schema.documentSearchIndex.documentId} AS id, ${schema.documentSearchIndex.sections} AS sections,
        ${schema.documents.version} AS version
      FROM ${schema.documentSearchIndex}
      INNER JOIN ${schema.documents} ON ${schema.documents.id} = ${schema.documentSearchIndex.documentId}
      WHERE ${schema.documentSearchIndex.documentId} IN ${textList(batch.map((page) => page.pageId))}
        AND ${schema.documents.deletedAt} IS NULL AND ${usableRowSql()}
    `);
    const rows = new Map(
      (result as unknown as { rows: Array<{ id: string; sections: StructuredData; version: number }> }).rows.map(
        (row) => [row.id, row],
      ),
    );
    for (const page of batch) {
      const stored = rows.get(page.pageId);
      if (!stored) continue;
      hits.push({
        id: page.url,
        type: 'page',
        content: page.title,
        url: page.url,
        breadcrumbs: page.breadcrumbs,
        pageId: page.pageId,
        version: stored.version,
        citationUrl: citationUrl(page.pageId, stored.version),
        highlights: highlightRanges(page.title, terms.needles),
      });
      hits.push(...sectionHits(page, stored.version, stored.sections, terms, onePerUrl));
      if (hits.length >= limit) break;
    }
  }
  return hits.slice(0, limit);
}
