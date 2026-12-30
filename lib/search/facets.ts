import { assertNoNul } from '../auth/guard';
import { DocsError } from '../errors';

export const CONTENT_KINDS = ['openapi', 'mermaid', 'math', 'code', 'text'] as const;
export type ContentKind = (typeof CONTENT_KINDS)[number];

const UPDATED_BUCKETS = [
  { value: '7d', days: 7 },
  { value: '30d', days: 30 },
  { value: '365d', days: 365 },
] as const;
const MAX_VALUES = 20;
const MAX_ID_LENGTH = 200;

export interface SearchFilters {
  /** A page ID: results are limited to that page and everything below it. */
  ancestor?: string;
  /** ID of whoever made the latest change. Signed-in callers and API keys only. */
  author?: string;
  updatedAfter?: Date;
  updatedBefore?: Date;
  /** Pages containing any of these. */
  contentType?: ContentKind[];
}

export const hasFilters = (filters: SearchFilters | undefined): boolean =>
  Boolean(filters && Object.values(filters).some((value) => value !== undefined));

/** What a page contains, judged from its Markdown. `text` means none of the other kinds. */
export function contentKinds(body: string): ContentKind[] {
  const found = new Set<ContentKind>();
  let fence = '';
  for (const line of body.split(/\r?\n/)) {
    const match = /^[ \t]*(`{3,}|~{3,})[ \t]*([\w-]*)/.exec(line);
    if (fence) {
      if (match && line.trim() === match[1] && match[1][0] === fence[0] && match[1].length >= fence.length) fence = '';
      continue;
    }
    if (match) {
      fence = match[1];
      const language = match[2].toLowerCase();
      found.add(language === 'openapi' || language === 'mermaid' || language === 'math' ? language : 'code');
      continue;
    }
    const prose = line.replace(/`[^`]*`/g, '');
    if (/<OpenAPI\b/.test(prose)) found.add('openapi');
    if (/<Mermaid\b/.test(prose)) found.add('mermaid');
    if (/^[ \t]*\$\$/.test(prose)) found.add('math');
  }
  return found.size ? CONTENT_KINDS.filter((kind) => found.has(kind)) : ['text'];
}

export function parseSearchFilters(params: URLSearchParams): SearchFilters {
  const text = (name: string) => {
    const value = params.get(name)?.trim();
    if (!value) return undefined;
    assertNoNul(value, name);
    if (value.length > MAX_ID_LENGTH) throw new DocsError('bad_request', `"${name}" is too long`);
    return value;
  };
  const date = (name: string) => {
    const value = text(name);
    if (value === undefined) return undefined;
    const parsed = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/.test(value) ? new Date(value) : null;
    // PostgreSQL has no year 0, and an offset can push a date past year 9999.
    if (!parsed || Number.isNaN(parsed.getTime()) || parsed.getUTCFullYear() < 1 || parsed.getUTCFullYear() > 9999) {
      throw new DocsError('bad_request', `"${name}" must be an ISO 8601 date`);
    }
    return parsed;
  };
  const kinds = text('contentType')?.split(',').filter(Boolean);
  if (kinds?.some((kind) => !(CONTENT_KINDS as readonly string[]).includes(kind))) {
    throw new DocsError('bad_request', `"contentType" must be one of ${CONTENT_KINDS.join(', ')}`);
  }
  const filters: SearchFilters = {
    ancestor: text('ancestor'),
    author: text('author'),
    updatedAfter: date('updatedAfter'),
    updatedBefore: date('updatedBefore'),
    contentType: kinds?.length ? (kinds as ContentKind[]) : undefined,
  };
  return Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== undefined));
}

/** A readable page that matched the query, as the facets see it. */
export interface FacetPage {
  id: string;
  title: string;
  spaceSlug: string;
  spaceName: string;
  /** Root first. */
  ancestors: ReadonlyArray<{ id: string; title: string }>;
  authorId: string | null;
  authorName: string;
  updatedAt: Date;
  kinds: readonly ContentKind[];
}

export function matchesFilters(page: FacetPage, filters: SearchFilters): boolean {
  const { ancestor, author, updatedAfter, updatedBefore, contentType } = filters;
  return (
    (ancestor === undefined || page.id === ancestor || page.ancestors.some((item) => item.id === ancestor)) &&
    (author === undefined || page.authorId === author) &&
    (updatedAfter === undefined || page.updatedAt >= updatedAfter) &&
    (updatedBefore === undefined || page.updatedAt <= updatedBefore) &&
    (contentType === undefined || contentType.some((kind) => page.kinds.includes(kind)))
  );
}

export interface FacetValue {
  value: string;
  label: string;
  count: number;
  /** Space slug, on `ancestor` values. */
  space?: string;
}

export interface SearchFacets {
  space: FacetValue[];
  ancestor: FacetValue[];
  /** Absent for anonymous callers, who are not shown who wrote a page. */
  author?: FacetValue[];
  /** Cumulative: a page changed this week also counts for the longer periods. */
  updated: Array<{ value: '7d' | '30d' | '365d'; count: number }>;
  contentType: Array<{ value: ContentKind; count: number }>;
  /** False when the query matched more pages than are counted. */
  complete: boolean;
}

function tally(entries: Iterable<Omit<FacetValue, 'count'>>): FacetValue[] {
  const counts = new Map<string, FacetValue>();
  for (const entry of entries) {
    const current = counts.get(entry.value);
    if (current) current.count += 1;
    else counts.set(entry.value, { ...entry, count: 1 });
  }
  return [...counts.values()]
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label) || a.value.localeCompare(b.value))
    .slice(0, MAX_VALUES);
}

/** Counts pages. Pass only pages the caller may read. */
export function computeFacets(
  pages: readonly FacetPage[],
  options: { includeAuthor: boolean; complete: boolean; now?: Date },
): SearchFacets {
  const now = (options.now ?? new Date()).getTime();
  const parents = new Set(pages.flatMap((page) => page.ancestors.map((item) => item.id)));
  return {
    space: tally(pages.map((page) => ({ value: page.spaceSlug, label: page.spaceName }))),
    ancestor: tally(
      pages.flatMap((page) =>
        [...page.ancestors, ...(parents.has(page.id) ? [page] : [])].map((item) => ({
          value: item.id,
          label: item.title,
          space: page.spaceSlug,
        })),
      ),
    ),
    ...(options.includeAuthor
      ? {
          author: tally(
            pages.flatMap((page) => (page.authorId ? [{ value: page.authorId, label: page.authorName }] : [])),
          ),
        }
      : {}),
    updated: UPDATED_BUCKETS.map(({ value, days }) => ({
      value,
      count: pages.filter((page) => now - page.updatedAt.getTime() <= days * 86_400_000).length,
    })).filter((bucket) => bucket.count > 0),
    contentType: CONTENT_KINDS.map((value) => ({
      value,
      count: pages.filter((page) => page.kinds.includes(value)).length,
    })).filter((bucket) => bucket.count > 0),
    complete: options.complete,
  };
}
