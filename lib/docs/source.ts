import { createHash } from 'node:crypto';
import { cache } from 'react';
import { unstable_rethrow } from 'next/navigation';
import { connection } from 'next/server';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { loader, llms, type MetaData, type PageData, type StaticSource } from 'fumadocs-core/source';
import { createFromSource } from 'fumadocs-core/search/server';
import { structure } from 'fumadocs-core/mdx-plugins/remark-structure';
import type { Folder } from 'fumadocs-core/page-tree';
import { hasScope, isPathAllowedInSpace, type Principal, type SpaceRole } from '../auth/types';
import { DEFAULT_SPACE_SLUG, ensureDbReady, sanitizeDbErrorMessage, schema, type AppDbOrTx } from '../db';
import type { SpaceRow } from '../db/schema';
import { DocsError } from '../errors';
import { getSearchProvider } from '../extensions/registry';
import { queryProvider } from '../extensions/search';
import { ensureSearchIndex } from '../search/indexer';
import { queryIndex, type IndexedHit, type IndexedPage } from '../search/query';
import { hasCjk, parseSearchQuery } from '../search/tokenize';
import { registerStarterDocsBootstrap } from './bootstrap';
import { sanitizeFolderMeta } from './meta-schema';
import { parseDocsRouteSlug, spaceDocUrl } from './paths';

registerStarterDocsBootstrap();
import { rowToActor } from './revisions';
import {
  listVisibleSpaces,
  listVisibleSpaceSlugs,
  NOT_FOUND_MESSAGE,
  resolveAuthorizedSpaceWithRole,
  resolvePageRedirect,
  type DocSummary,
} from './service';
import { assertNoNul, splitFrontmatter } from './validate';
import { canReadPageChain, listPagePermissionsForSpace } from './page-permissions';

export interface DocPageData extends PageData {
  title: string;
  description?: string;
  full?: boolean;
  body: string;
  format: 'md' | 'mdx';
  summary: DocSummary;
}

type Source = StaticSource<{ pageData: DocPageData; metaData: MetaData }>;

export interface SourceMeta {
  spaceId: string;
  spaceSlug: string;
  spaceVersion: number;
  principalScopeKey: string;
}

export function principalScopeKey(
  principal: Principal,
  effectiveRole: SpaceRole | null = null,
): string {
  const prefixes = [...principal.pathPrefixes].map((p) => p.trim()).sort().join(',');
  if (principal.kind === 'anonymous') {
    return `anon|${prefixes}`;
  }
  if (principal.kind === 'user') {
    return `user:${principal.userId}:${principal.role}:${effectiveRole ?? 'none'}|${prefixes}`;
  }
  const scopes = [...principal.scopes].sort().join(',');
  const spaceIds = [...principal.spaceIds].sort().join(',');
  return `key:${principal.keyId}:${principal.userId}:${principal.userRole}:${effectiveRole ?? 'none'}:${scopes}:${spaceIds}|${prefixes}`;
}

export async function listReadableSpaces(
  principal: Principal,
  db?: AppDbOrTx,
): Promise<SpaceRow[]> {
  return listVisibleSpaces(principal, db);
}

const sourceMetaMap = new WeakMap<Loader, SourceMeta>();

export function getSourceMeta(source: Loader): SourceMeta | undefined {
  return sourceMetaMap.get(source);
}

/**
 * Builds a Fumadocs loader over DB rows for a single space, strictly scoped to `principal`.
 * `principal` is MANDATORY (no default admin fallback) to guarantee private space isolation.
 */
export async function buildSource(
  principal: Principal,
  spaceSlug: string = DEFAULT_SPACE_SLUG,
  options: { withContent?: boolean } = {},
) {
  if (!principal) {
    throw new DocsError('unauthorized', 'Principal is required to build document source');
  }

  const db = await ensureDbReady();
  const { space, memberRole, effectiveRole } = await resolveAuthorizedSpaceWithRole(
    db,
    principal,
    spaceSlug,
    'read',
  );

  const [docRows, metaRows] = await Promise.all([
    db
      .select({
        id: schema.documents.id,
        parentId: schema.documents.parentId,
        accessMode: schema.documents.accessMode,
        path: schema.documents.path,
        title: schema.documents.title,
        description: schema.documents.description,
        content: options.withContent === false ? sql<string>`''` : schema.documents.content,
        frontmatter: schema.documents.frontmatter,
        version: schema.documents.version,
        updatedByType: schema.documents.updatedByType,
        updatedById: schema.documents.updatedById,
        updatedByName: schema.documents.updatedByName,
        updatedAt: schema.documents.updatedAt,
        lastAction: schema.revisions.action,
      })
      .from(schema.documents)
      .leftJoin(
        schema.revisions,
        and(
          eq(schema.revisions.spaceId, schema.documents.spaceId),
          eq(schema.revisions.documentId, schema.documents.id),
          eq(schema.revisions.version, schema.documents.version),
        ),
      )
      .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)))
      .orderBy(asc(schema.documents.path)),
    db
      .select({
        folder: schema.folderMeta.folder,
        meta: schema.folderMeta.meta,
      })
      .from(schema.folderMeta)
      .where(eq(schema.folderMeta.spaceId, space.id))
      .orderBy(asc(schema.folderMeta.folder)),
  ]);

  const permissionMap = await listPagePermissionsForSpace(db, space.id);
  const documentsById = new Map(
    docRows.map((row) => [
      row.id,
      {
        id: row.id,
        spaceId: space.id,
        parentId: row.parentId,
        accessMode: row.accessMode,
        path: row.path,
      },
    ] as const),
  );
  const visibleDocs = docRows.filter((row) =>
    isPathAllowedInSpace(principal, space.id, row.path) &&
    canReadPageChain(
      principal,
      space,
      memberRole,
      documentsById.get(row.id)!,
      permissionMap,
      documentsById,
      row.path,
    ),
  );

  const visibleFolders = new Set<string>(['']);
  for (const doc of visibleDocs) {
    const parts = doc.path.split('/');
    for (let i = 1; i < parts.length; i++) {
      visibleFolders.add(parts.slice(0, i).join('/'));
    }
  }

  const files: Source['files'] = [];

  for (const metaRow of metaRows) {
    if (!visibleFolders.has(metaRow.folder)) continue;
    const metaPath = metaRow.folder ? `${metaRow.folder}/meta.json` : 'meta.json';
    const cleanMeta = sanitizeFolderMeta(metaRow.meta);
    files.push({
      type: 'meta',
      path: metaPath,
      data: cleanMeta as MetaData,
    });
  }

  for (const doc of visibleDocs) {
    const { yaml, body } = splitFrontmatter(doc.content);
    const full =
      typeof doc.frontmatter?.full === 'boolean'
        ? doc.frontmatter.full
        : /^full:\s*true\s*$/m.test(yaml);
    const summary: DocSummary = {
      path: doc.path,
      url: spaceDocUrl(doc.path, space.slug),
      title: doc.title,
      ...(doc.description ? { description: doc.description } : {}),
      heading: /^#{2,6}[ \t]+(.+?)[ \t]*$/m.exec(body)?.[1],
      version: doc.version,
      docId: doc.id,
      parentId: doc.parentId,
      canEdit: canReadPageChain(
        principal,
        space,
        memberRole,
        documentsById.get(doc.id)!,
        permissionMap,
        documentsById,
        doc.path,
        'edit',
      ),
      updatedAt: doc.updatedAt.toISOString(),
      lastActor: rowToActor(doc.updatedByType, doc.updatedById, doc.updatedByName),
      lastAction: doc.lastAction ?? 'create',
      spaceSlug: space.slug,
    };
    files.push({
      type: 'page',
      path: doc.path,
      data: {
        title: summary.title,
        description: summary.description,
        full,
        body,
        format: doc.path.endsWith('.md') ? 'md' : 'mdx',
        summary,
      },
    });
  }

  const built = loader({ files } satisfies Source, { baseUrl: `/docs/${space.slug}` });
  sourceMetaMap.set(built, {
    spaceId: space.id,
    spaceSlug: space.slug,
    spaceVersion: space.version,
    principalScopeKey: principalScopeKey(principal, effectiveRole),
  });
  return built;
}

export type Loader = Awaited<ReturnType<typeof buildSource>>;
export type Page = ReturnType<Loader['getPages']>[number];

/**
 * Request-time loader for pages and routes. `principal` is mandatory.
 * React `cache()` dedupes calls with the same arguments within one server render.
 */
export const getSource = cache(
  async (principal: Principal, spaceSlug: string = DEFAULT_SPACE_SLUG): Promise<Loader> => {
    try {
      await connection();
    } catch (error) {
      unstable_rethrow(error);
      // Allow direct invocation in unit tests outside Next.js request context
    }
    return buildSource(principal, spaceSlug);
  },
);

export function createLlms(source: () => Promise<Loader>) {
  return llms(source, {
    renderPage: async (page) => {
      const description = page.data.description ? `\n\n> ${page.data.description}` : '';
      return `# ${page.data.title} (${page.url})${description}\n\n${page.data.body.trim()}\n`;
    },
  });
}

export function createLlmsForPrincipal(principal: Principal, spaceSlug?: string) {
  let scoped: Promise<Loader> | undefined;
  const load = () => (scoped ??= buildSource(principal, spaceSlug));
  return createLlms(load);
}

/**
 * Renders `/llms.txt` or `/llms-full.txt` strictly filtered to spaces visible to `principal`.
 * Never includes private/internal spaces for anonymous callers.
 */
export async function serveLlmsText(
  principal: Principal,
  kind: 'index' | 'full',
  spaceSlug?: string,
): Promise<Response> {
  const pathname = kind === 'index' ? '/llms.txt' : '/llms-full.txt';

  if (spaceSlug) {
    const source = await buildSource(principal, spaceSlug);
    const response = await createLlms(() => Promise.resolve(source)).serve(pathname);
    return (
      response ??
      new Response('', { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
    );
  }

  if (!hasScope(principal, 'read')) {
    throw new DocsError('forbidden', 'This key lacks the "read" scope', { requiredScope: 'read' });
  }

  const readableSpaces = await listReadableSpaces(principal);
  if (readableSpaces.length === 0) {
    return new Response('', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  if (readableSpaces.length === 1) {
    const source = await buildSource(principal, readableSpaces[0].slug);
    const response = await createLlms(() => Promise.resolve(source)).serve(pathname);
    return (
      response ??
      new Response('', { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
    );
  }

  const sections: string[] = [];
  for (const space of readableSpaces) {
    const source = await buildSource(principal, space.slug);
    const response = await createLlms(() => Promise.resolve(source)).serve(pathname);
    if (!response) continue;
    const text = (await response.text()).trim();
    if (text) sections.push(text);
  }

  return new Response(sections.join('\n\n'), {
    status: 200,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

/**
 * Serves a single Markdown document via `/llms.mdx/[...path]`, supporting both
 * canonical `/docs/<space>/<slug>.md` and legacy `/docs.md` / `/docs/<slug>.md` paths.
 */
export async function serveLlmsMarkdown(
  principal: Principal,
  rawPathSegments: readonly string[],
): Promise<Response> {
  if (!rawPathSegments || rawPathSegments.length === 0) {
    return new Response('Not found', { status: 404 });
  }

  const parts = [...rawPathSegments];
  let slugParts: string[];

  if (parts.length === 1 && parts[0].toLowerCase() === 'docs.md') {
    slugParts = [];
  } else {
    if (parts[0] === 'docs') parts.shift();
    if (parts.length === 0) return new Response('Not found', { status: 404 });
    const last = parts[parts.length - 1];
    if (!last.toLowerCase().endsWith('.md')) {
      return new Response('Not found', { status: 404 });
    }
    const stripped = last.slice(0, -3);
    if (stripped === '') {
      parts.pop();
    } else {
      parts[parts.length - 1] = stripped;
    }
    slugParts = parts;
  }

  const visibleSpaces = await listVisibleSpaceSlugs(principal);
  const { spaceSlug, docSlug } = parseDocsRouteSlug(slugParts, visibleSpaces);
  const canonicalMdPath = `${['/docs', spaceSlug, ...docSlug].join('/')}.md`;
  const source = await buildSource(principal, spaceSlug);
  const response = await createLlms(() => Promise.resolve(source)).serve(canonicalMdPath);
  if (!response) {
    const moved = await resolvePageRedirect(principal, spaceSlug, docSlug);
    if (moved) {
      return new Response(null, { status: 307, headers: { Location: `${moved.url}.md` } });
    }
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
  return response;
}

type SearchApi = ReturnType<typeof createFromSource>;
export type SearchResultItem = Awaited<ReturnType<SearchApi['search']>>[number];

const globalSearch = globalThis as typeof globalThis & { __nextstianSearch?: Map<string, SearchApi> };
const searchCache = (globalSearch.__nextstianSearch ??= new Map<string, SearchApi>());

export function clearSearchCacheForTests() {
  searchCache.clear();
}

/**
 * Returns a multilingual zbsearch server strictly isolated per `(space.id, space.version, principalScopeKey)`.
 * Never builds a global index over invisible documents.
 */
export function searchServer(source: Loader): SearchApi {
  const meta = sourceMetaMap.get(source);
  const visiblePages = () =>
    createHash('sha256')
      .update(source.getPages().map((page) => `${page.data.summary.docId}@${page.data.summary.version}`).join('|'))
      .digest('base64url');
  const cacheKey = meta
    ? `${meta.spaceId}@v${meta.spaceVersion}|${meta.principalScopeKey}|${visiblePages()}`
    : source
        .getPages()
        .map((page) => `${page.data.summary.spaceSlug}/${page.data.summary.path}@${page.data.summary.docId}@${page.data.summary.version}`)
        .sort()
        .join('|');

  let server = searchCache.get(cacheKey);
  if (!server) {
    server = createFromSource(source, {
      buildIndex: (page) => ({
        id: page.url,
        url: page.url,
        title: page.data.title,
        description: page.data.description,
        structuredData: structure(page.data.body),
      }),
    });
    searchCache.set(cacheKey, server);
    if (searchCache.size > 64) {
      const oldest = searchCache.keys().next().value;
      if (oldest !== undefined) searchCache.delete(oldest);
    }
  }
  return server;
}

export interface SearchReadableOptions {
  limit?: number;
  tag?: string[];
  locale?: string;
}

const DEFAULT_INDEX_LIMIT = 60;

/** `NEXTSTIAN_SEARCH_ENGINE=memory` turns the database index off. */
function usesDatabaseIndex(query: string): boolean {
  return process.env.NEXTSTIAN_SEARCH_ENGINE !== 'memory' && hasCjk(query);
}

/** Whether `searchIndexedPages` should be tried: an installed search provider or the database index. */
export function usesSearchIndex(query: string, tag?: string[]): boolean {
  if (tag?.length) return false;
  return (Boolean(getSearchProvider()) && query.trim() !== '') || usesDatabaseIndex(query);
}

/** Folder and separator names above each page, matching what the in-memory search returns. */
function pageBreadcrumbs(source: Loader): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const named = (name: unknown): name is string => typeof name === 'string' && name.length > 0;
  const walk = (folder: ReturnType<Loader['getPageTree']> | Folder, parents: string[]) => {
    const trail = named(folder.name) ? [...parents, folder.name] : parents;
    if ('index' in folder && folder.index && !out.has(folder.index.url)) out.set(folder.index.url, trail);
    let current = trail;
    for (const node of folder.children) {
      if (node.type === 'separator') current = named(node.name) ? [...trail, node.name] : trail;
      else if (node.type === 'folder') walk(node, current);
      else if (!out.has(node.url)) out.set(node.url, current);
    }
  };
  walk(source.getPageTree(), []);
  return out;
}

export interface IndexedSearch {
  hits: IndexedHit[];
  /** Readable pages of the searched spaces, keyed by URL. */
  pages: Map<string, DocSummary>;
  spaceIds: string[];
}

/**
 * Searches with the installed search provider, then the database index. Pages come from the same
 * permission-filtered source as the reader, and only their IDs can be returned. Resolves to `null`
 * when neither can answer completely, so the caller falls back to the in-memory search.
 */
export async function searchIndexedPages(
  principal: Principal,
  query: string,
  targets: ReadonlyArray<{ slug: string; includes?: (path: string) => boolean }>,
  limit?: number,
  onePerUrl?: boolean,
): Promise<IndexedSearch | null> {
  const provider = getSearchProvider();
  const terms = provider && !usesDatabaseIndex(query) ? null : parseSearchQuery(query);
  if (!provider && !terms) return null;

  const readable = new Map<string, IndexedPage>();
  const pages = new Map<string, DocSummary>();
  const spaceIds: string[] = [];
  for (const target of targets) {
    const source = await buildSource(principal, target.slug, { withContent: false });
    spaceIds.push(getSourceMeta(source)!.spaceId);
    const breadcrumbs = pageBreadcrumbs(source);
    for (const page of source.getPages()) {
      const { summary, title } = page.data;
      if (target.includes && !target.includes(summary.path)) continue;
      readable.set(summary.docId!, { url: page.url, title, breadcrumbs: breadcrumbs.get(page.url) });
      pages.set(page.url, summary);
    }
  }

  const max = limit !== undefined && limit > 0 ? limit : DEFAULT_INDEX_LIMIT * targets.length;
  if (provider) {
    const hits = await queryProvider(provider, query, readable, pages, max);
    if (hits) return { hits, pages, spaceIds };
  }
  if (!terms) return null;

  try {
    const db = await ensureDbReady();
    if (!(await ensureSearchIndex(db, spaceIds))) return null;
    return { hits: await queryIndex(db, terms, readable, max, onePerUrl), pages, spaceIds };
  } catch (error) {
    console.error(`[search] index query failed: ${sanitizeDbErrorMessage(error).slice(0, 300)}`);
    return null;
  }
}

export interface SearchReadablePageOptions extends SearchReadableOptions {
  page?: number;
  pageSize?: number;
}

export interface SearchReadablePage {
  query: string;
  results: SearchResultItem[];
  page: number;
  pageSize: number;
  /** Exact when hasMore is false, otherwise the number of inspected hits. */
  total: number;
  hasMore: boolean;
  totalIsExact: boolean;
}

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/**
 * Expands CJK queries with overlapping Unicode bigrams. Fumadocs' default
 * tokenizer is excellent for Latin text, but a long Chinese/Japanese/Korean
 * phrase can be treated as one token. Keeping the original query first
 * preserves ranking, while the bigrams provide a portable fallback that works
 * with both PGlite and PostgreSQL without requiring an extension.
 */
export function expandCjkSearchQueries(query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed || !CJK_SCRIPT_RE.test(trimmed)) return trimmed ? [trimmed] : [];

  const codePoints = [...trimmed];
  const queries = [trimmed];
  for (let index = 0; index + 1 < codePoints.length && queries.length < 33; index += 1) {
    const first = codePoints[index];
    const second = codePoints[index + 1];
    if (CJK_SCRIPT_RE.test(first) && CJK_SCRIPT_RE.test(second)) {
      queries.push(`${first}${second}`);
    }
  }
  return [...new Set(queries)];
}

async function searchWithCjkRecall(
  server: SearchApi,
  query: string,
  options: SearchReadableOptions,
): Promise<SearchResultItem[]> {
  const queries = expandCjkSearchQueries(query);
  if (queries.length === 0) return [];

  const perQueryLimit = options.limit === undefined ? undefined : Math.max(options.limit, 20);
  const searchOpts = {
    ...options,
    ...(perQueryLimit === undefined ? {} : { limit: perQueryLimit }),
  };
  const merged: SearchResultItem[] = [];
  const seen = new Set<string>();
  for (const candidate of queries) {
    const hits = await server.search(candidate, searchOpts);
    for (const hit of hits) {
      const key = hit.url ?? hit.id;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(hit);
    }
  }
  return options.limit !== undefined && options.limit > 0
    ? merged.slice(0, options.limit)
    : merged;
}

/**
 * Searches either a single authorized space (throwing uniform 404 when invisible/missing)
 * or searches across all spaces readable by `principal`. CJK queries are ranked by the
 * PostgreSQL index; everything else, and CJK while the index is incomplete, uses the
 * per-space in-memory search.
 * Every result carries its space-qualified URL (`/docs/<space>/<slug>`).
 */
export async function searchReadableSpaces(
  principal: Principal,
  query: string,
  spaceSlug?: string,
  options: SearchReadableOptions = {},
): Promise<SearchResultItem[]> {
  assertNoNul(query, 'Search query');
  assertNoNul(spaceSlug, 'Space');

  const trimmedSpace = spaceSlug?.trim();
  const searchOpts = {
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.tag !== undefined ? { tag: options.tag } : {}),
    ...(options.locale !== undefined ? { locale: options.locale } : {}),
  };

  if (trimmedSpace) {
    if (usesSearchIndex(query, options.tag)) {
      const indexed = await searchIndexedPages(principal, query, [{ slug: trimmedSpace }], options.limit);
      if (indexed) return indexed.hits;
    }
    const source = await buildSource(principal, trimmedSpace);
    if (!query.trim()) return [];
    return searchWithCjkRecall(searchServer(source), query, searchOpts);
  }

  if (!hasScope(principal, 'read')) {
    throw new DocsError('forbidden', 'This key lacks the "read" scope', { requiredScope: 'read' });
  }

  const readableSpaces = await listReadableSpaces(principal);
  if (!query.trim() || readableSpaces.length === 0) {
    return [];
  }

  if (usesSearchIndex(query, options.tag)) {
    const targets = readableSpaces.map((space) => ({ slug: space.slug }));
    const indexed = await searchIndexedPages(principal, query, targets, options.limit);
    if (indexed) return indexed.hits;
  }

  const bySpace: SearchResultItem[][] = [];
  for (const space of readableSpaces) {
    const source = await buildSource(principal, space.slug);
    bySpace.push(await searchWithCjkRecall(searchServer(source), query, searchOpts));
  }
  const merged = interleaveByPage(bySpace);

  if (options.limit !== undefined && options.limit > 0) {
    return merged.slice(0, options.limit);
  }
  return merged;
}

/** Takes one page (with its heading and text hits) from each space in turn, so no space is cut off by the limit. */
export function interleaveByPage<T extends { type: string }>(lists: readonly T[][]): T[] {
  const queues = lists.map((hits) => {
    const pages: T[][] = [];
    for (const hit of hits) {
      if (hit.type === 'page' || pages.length === 0) pages.push([hit]);
      else pages[pages.length - 1].push(hit);
    }
    return pages;
  });
  const rounds = Math.max(0, ...queues.map((pages) => pages.length));
  return Array.from({ length: rounds }, (_, index) => queues.flatMap((pages) => pages[index] ?? [])).flat();
}

/** Paged Notion-style search over the same ACL-filtered index as the legacy array API. */
export async function searchReadableSpacesPaged(
  principal: Principal,
  query: string,
  spaceSlug?: string,
  options: SearchReadablePageOptions = {},
): Promise<SearchReadablePage> {
  const rawPage = options.page ?? 1;
  const rawPageSize = options.pageSize ?? 20;
  const page = Number.isInteger(rawPage) && rawPage > 0 ? Math.min(rawPage, 10_000) : 1;
  const pageSize = Number.isInteger(rawPageSize) && rawPageSize > 0 ? Math.min(rawPageSize, 50) : 20;
  const start = (page - 1) * pageSize;
  const inspectionLimit = Math.min(5_000, start + pageSize + 1);
  const hits = await searchReadableSpaces(principal, query, spaceSlug, {
    ...options,
    limit: inspectionLimit,
  });
  const results = hits.slice(start, start + pageSize);
  const hasMore = hits.length > start + pageSize;
  return {
    query: query.trim(),
    results,
    page,
    pageSize,
    total: hits.length,
    hasMore,
    totalIsExact: !hasMore && hits.length < inspectionLimit,
  };
}
