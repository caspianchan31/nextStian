import { sql } from 'drizzle-orm';
import type { StructuredData } from 'fumadocs-core/mdx-plugins/remark-structure';
import { schema } from '../db/schema';
import type { AppDb } from '../db/types';
import { sourceHashSql } from './indexer';
import { normalizeSearchText, type SearchTerms } from './tokenize';

/** Same per-page cap as the in-memory search: the page itself plus seven sections. */
const MAX_SECTION_HITS = 7;
const PAGE_BATCH = 20;
/**
 * Only this many top candidates have their full text read for the exact-phrase boost. Fixed, so
 * the order stays the same whichever result page is requested.
 */
const PHRASE_WINDOW = 200;

export interface IndexedPage {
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
}

/** NFKC on both sides, so full-width punctuation and letters still match the phrase. */
const folded = (column: unknown) => sql`lower(normalize(${column}, NFKC))`;

/** `pages` is the permission filter: only these document IDs can ever be returned. */
async function rankPages(db: AppDb, terms: SearchTerms, pages: ReadonlyMap<string, IndexedPage>, limit: number) {
  const index = schema.documentSearchIndex;
  const documents = schema.documents;
  const all = sql`${terms.allQuery}::tsquery`;
  const any = sql`${terms.anyQuery}::tsquery`;
  const result = await db.execute(sql`
    WITH matched AS (
      SELECT
        ${documents.id} AS id,
        strpos(${folded(documents.title)}, ${terms.phrase}) > 0 AS title_hit,
        ${index.tsv} @@ ${all} AS all_hit,
        ts_rank(${index.tsv}, ${any}) AS rank,
        ${documents.updatedAt} AS updated_at
      FROM ${index}
      INNER JOIN ${documents} ON ${documents.id} = ${index.documentId}
      WHERE ${index.tsv} @@ ${any}
        AND ${documents.deletedAt} IS NULL
        AND ${index.sourceHash} = ${sourceHashSql()}
        AND ${documents.id} IN (SELECT jsonb_array_elements_text(${JSON.stringify([...pages.keys()])}::jsonb))
    ), ordered AS (
      SELECT *, row_number() OVER (ORDER BY title_hit DESC, all_hit DESC, rank DESC, updated_at DESC, id) AS position
      FROM matched
    )
    SELECT ordered.id AS id
    FROM ordered
    INNER JOIN ${documents} ON ${documents.id} = ordered.id
    ORDER BY
      ordered.title_hit DESC,
      ordered.all_hit DESC,
      CASE
        WHEN ordered.all_hit AND ordered.position <= ${PHRASE_WINDOW}
        THEN strpos(${folded(documents.content)}, ${terms.phrase}) > 0
        ELSE false
      END DESC,
      ordered.position
    LIMIT ${limit}
  `);
  return (result as unknown as { rows: Array<{ id: string }> }).rows.map((row) => row.id);
}

function sectionHits(page: IndexedPage, sections: StructuredData, terms: SearchTerms, onePerUrl: boolean): IndexedHit[] {
  const candidates = [
    ...sections.headings.map((item) => ({ type: 'heading' as const, anchor: item.id, content: item.content })),
    ...sections.contents.map((item) => ({ type: 'text' as const, anchor: item.heading, content: item.content })),
  ];
  const scored = candidates.flatMap((candidate) => {
    const text = normalizeSearchText(candidate.content);
    const matched = terms.needles.filter((needle) => text.includes(needle)).length;
    const score = text.includes(terms.phrase) ? terms.needles.length + 1 : matched;
    return score > 0 ? [{ ...candidate, score }] : [];
  });
  scored.sort((a, b) => b.score - a.score);

  const seen = new Set([page.url]);
  const hits: IndexedHit[] = [];
  for (const candidate of scored) {
    const url = candidate.anchor ? `${page.url}#${candidate.anchor}` : page.url;
    if (onePerUrl && seen.has(url)) continue;
    seen.add(url);
    hits.push({ id: `${page.url}#${hits.length}`, type: candidate.type, content: candidate.content, url });
    if (hits.length >= MAX_SECTION_HITS) break;
  }
  return hits;
}

/**
 * Ranked pages, each followed by its matching headings and paragraphs, capped at `limit` items.
 * `onePerUrl` keeps one item per link, which is what the web results list shows.
 */
export async function queryIndex(
  db: AppDb,
  terms: SearchTerms,
  pages: ReadonlyMap<string, IndexedPage>,
  limit: number,
  onePerUrl = true,
): Promise<IndexedHit[]> {
  if (pages.size === 0) return [];
  const ids = await rankPages(db, terms, pages, limit);
  const hits: IndexedHit[] = [];
  for (let start = 0; start < ids.length && hits.length < limit; start += PAGE_BATCH) {
    const batch = ids.slice(start, start + PAGE_BATCH);
    const rows = await db.execute(sql`
      SELECT ${schema.documentSearchIndex.documentId} AS id, ${schema.documentSearchIndex.sections} AS sections
      FROM ${schema.documentSearchIndex}
      WHERE ${schema.documentSearchIndex.documentId} IN (SELECT jsonb_array_elements_text(${JSON.stringify(batch)}::jsonb))
    `);
    const sections = new Map(
      (rows as unknown as { rows: Array<{ id: string; sections: StructuredData }> }).rows.map((row) => [row.id, row.sections]),
    );
    for (const id of batch) {
      const page = pages.get(id);
      const stored = sections.get(id);
      if (!page || !stored) continue;
      hits.push({ id: page.url, type: 'page', content: page.title, url: page.url, breadcrumbs: page.breadcrumbs });
      hits.push(...sectionHits(page, stored, terms, onePerUrl));
      if (hits.length >= limit) break;
    }
  }
  return hits.slice(0, limit);
}
