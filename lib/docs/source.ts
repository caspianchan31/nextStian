import { createHash } from 'node:crypto';
import { cache } from 'react';
import { unstable_rethrow } from 'next/navigation';
import { connection } from 'next/server';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { loader, llms, type MetaData, type PageData, type StaticSource } from 'fumadocs-core/source';
import type * as PageTree from 'fumadocs-core/page-tree';
import { createFromSource } from 'fumadocs-core/search/server';
import { hasScope, isPathAllowedInSpace, type Principal, type SpaceRole } from '../auth/types';
import { DEFAULT_SPACE_SLUG, ensureDbReady, sanitizeDbErrorMessage, schema, type AppDbOrTx } from '../db';
import type { SpaceRow } from '../db/schema';
import { DocsError } from '../errors';
import { getSearchProvider } from '../extensions/registry';
import { queryProvider } from '../extensions/search';
import type { SearchProvider } from '../extensions/types';
import {
  computeFacets,
  contentKinds,
  hasFilters,
  matchesFilters,
  type FacetPage,
  type SearchFacets,
  type SearchFilters,
} from '../search/facets';
import { highlightRanges } from '../search/highlight';
import { ensureSearchIndex, resetSearchFreshness } from '../search/indexer';
import { describePages, pageBreadcrumbs, parentUrlsOf, type PageLink, type SearchScope } from '../search/pages';
import {
  citationUrl,
  FACET_WINDOW,
  findPages,
  pageHits,
  type IndexedHit,
  type IndexedPage,
  type RankedPage,
} from '../search/query';
import { parseSearchQuery } from '../search/tokenize';
import { registerStarterDocsBootstrap } from './bootstrap';
import { sanitizeFolderMeta } from './meta-schema';
import { pageIconOf } from './page-icon';
import { isWithinPrefixes, parseDocsRouteSlug, spaceDocUrl } from './paths';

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
import { assertNoNul, firstSubheading, splitFrontmatter } from './validate';
import { searchStructure } from './search-structure';
import { canReadPageChain, listPagePermissionsForSpace } from './page-permissions';
import { readDatabaseDefinition } from './database-schema';

export interface DocPageData extends PageData {
  title: string;
  description?: string;
  full?: boolean;
  /** The page has property definitions, so its child pages show as a table. */
  isDatabase?: boolean;
  body: string;
  format: 'md' | 'mdx';
  summary: DocSummary;
}

type Source = StaticSource<{ pageData: DocPageData; metaData: MetaData }>;

export interface SourceMeta {
  spaceId: string;
  spaceSlug: string;
  spaceName: string;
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

const PAGE_EXTENSIONS = ['.mdx', '.md'] as const;

/**
 * The `pages` of `folder` as Fumadocs must read them to show the saved order.
 * Fumadocs reads an entry `x` as the directory `x/` before the page `x.mdx`. A page with
 * subpages is both, with a directory that has no home page, so the page is listed at that spot
 * and the directory right after it. The space home page always comes first in the root folder.
 */
export function resolveMetaPages(
  pages: readonly string[],
  folder: string,
  docPaths: ReadonlySet<string>,
  directories: ReadonlySet<string>,
): string[] {
  const prefix = folder ? `${folder}/` : '';
  const pageFile = (name: string) =>
    PAGE_EXTENSIONS.map((ext) => `${name}${ext}`).find((file) => docPaths.has(`${prefix}${file}`));
  const result: string[] = [];
  for (const entry of pages) {
    const file = pageFile(entry);
    const withSubpages = file && directories.has(`${prefix}${entry}`) && !pageFile(`${entry}/index`);
    result.push(...(withSubpages ? [file, entry] : [entry]));
  }
  const home = folder ? undefined : pageFile('index');
  if (!home || result.includes('!index')) return result;
  return [home, ...result.filter((entry) => entry !== 'index' && entry !== home)];
}

/**
 * Keeps the directory `x/` of a page `x.mdx` with subpages right after that page, so every reader
 * of the Fumadocs tree (sidebar nesting, `/llms.txt`, breadcrumbs) sees the subpages in one place.
 */
export function keepSubpagesNextToPage(children: PageTree.Node[]): PageTree.Node[] {
  const result = [...children];
  for (const node of children) {
    if (node.type !== 'folder' || node.index || !node.$ref?.folder) continue;
    const folder = node.$ref.folder;
    const page = result.find(
      (item) => item.type === 'page' && PAGE_EXTENSIONS.some((ext) => item.$ref === `${folder}${ext}`),
    );
    if (!page) continue;
    result.splice(result.indexOf(node), 1);
    result.splice(result.indexOf(page) + 1, 0, node);
  }
  return result;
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
  const visiblePaths = new Set(visibleDocs.map((doc) => doc.path));

  const files: Source['files'] = [];

  for (const metaRow of metaRows) {
    if (!visibleFolders.has(metaRow.folder)) continue;
    const metaPath = metaRow.folder ? `${metaRow.folder}/meta.json` : 'meta.json';
    const cleanMeta = sanitizeFolderMeta(metaRow.meta);
    if (Array.isArray(cleanMeta.pages)) {
      cleanMeta.pages = resolveMetaPages(cleanMeta.pages, metaRow.folder, visiblePaths, visibleFolders);
    }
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
    const allows = (action: 'edit' | 'manage') =>
      canReadPageChain(
        principal,
        space,
        memberRole,
        documentsById.get(doc.id)!,
        permissionMap,
        documentsById,
        doc.path,
        action,
      );
    const summary: DocSummary = {
      path: doc.path,
      url: spaceDocUrl(doc.path, space.slug),
      title: doc.title,
      ...(doc.description ? { description: doc.description } : {}),
      heading: firstSubheading(body),
      version: doc.version,
      docId: doc.id,
      parentId: doc.parentId,
      canEdit: allows('edit'),
      canManage: allows('manage'),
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
        icon: pageIconOf(doc.frontmatter?.icon),
        full,
        isDatabase: readDatabaseDefinition(doc.frontmatter) !== null,
        body,
        format: doc.path.endsWith('.md') ? 'md' : 'mdx',
        summary,
      },
    });
  }

  const built = loader({ files } satisfies Source, {
    baseUrl: `/docs/${space.slug}`,
    pageTree: {
      transformers: [
        {
          folder(node) {
            node.children = keepSubpagesNextToPage(node.children);
            return node;
          },
        },
      ],
    },
  });
  sourceMetaMap.set(built, {
    spaceId: space.id,
    spaceSlug: space.slug,
    spaceName: space.name,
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

/** Breadcrumbs of a source's pages, with child pages under their parent page's title as in the sidebar. */
function sourceBreadcrumbs(source: Loader): Map<string, string[]> {
  const parents = parentUrlsOf(
    source.getPages().map((page) => ({ url: page.url, id: page.data.summary.docId, parentId: page.data.summary.parentId })),
  );
  return pageBreadcrumbs(source.getPageTree(), parents);
}

export function clearSearchCacheForTests() {
  searchCache.clear();
  resetSearchFreshness();
}

/**
 * Returns a multilingual zbsearch server strictly isolated per `(space.id, space.version, principalScopeKey)`.
 * Never builds a global index over invisible documents.
 */
export function searchServer(source: Loader): SearchApi {
  const meta = sourceMetaMap.get(source);
  const visiblePages = () =>
    createHash('sha256')
      .update(
        source
          .getPages()
          .map((page) => `${page.data.summary.docId}@${page.data.summary.version}^${page.data.summary.parentId ?? ''}`)
          .join('|'),
      )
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
    const breadcrumbs = sourceBreadcrumbs(source);
    server = createFromSource(source, {
      buildIndex: (page) => ({
        id: page.url,
        url: page.url,
        title: page.data.title,
        description: page.data.description,
        breadcrumbs: breadcrumbs.get(page.url),
        structuredData: searchStructure(page.data.body),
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
  filters?: SearchFilters;
  /** Also count the matches per facet. */
  facets?: boolean;
}

export type SearchHitItem = SearchResultItem & Pick<IndexedHit, 'pageId' | 'version' | 'citationUrl' | 'highlights'>;

interface SearchOutcome {
  hits: SearchHitItem[];
  facets?: SearchFacets;
}

const DEFAULT_INDEX_LIMIT = 60;
/** The in-memory engine filters after searching, so filtered searches ask it for this many. */
const MEMORY_FILTER_LIMIT = 5_000;

/**
 * Whether `searchIndexedPages` should be tried: an installed search provider or the database
 * index. `NEXTSTIAN_SEARCH_ENGINE=memory` turns the index off.
 */
export function usesSearchIndex(query: string, tag?: string[]): boolean {
  if (tag?.length) return false;
  return process.env.NEXTSTIAN_SEARCH_ENGINE !== 'memory' || (Boolean(getSearchProvider()) && query.trim() !== '');
}

const indexLimit = (limit: number | undefined, spaces: number) =>
  limit !== undefined && limit > 0 ? limit : DEFAULT_INDEX_LIMIT * spaces;

export interface IndexedSearch extends SearchOutcome {
  /** The pages behind the hits, keyed by URL. */
  pages: Map<string, { spaceSlug: string; path: string; url: string; version: number }>;
  spaceIds: string[];
}

function facetPage(page: RankedPage, space: SpaceRow): FacetPage {
  return {
    id: page.id,
    title: page.title,
    spaceSlug: space.slug,
    spaceName: space.name,
    ancestors: page.ancestors,
    authorId: page.updatedById,
    authorName: page.updatedByName,
    updatedAt: page.updatedAt,
    kinds: page.kinds,
  };
}

/**
 * Offers the installed provider the readable pages that pass the folder and filters. Facets count
 * the pages it returns. Resolves to `null` when it declines or fails.
 */
async function searchWithProvider(
  provider: SearchProvider,
  principal: Principal,
  query: string,
  targets: ReadonlyArray<{ slug: string; folder?: string }>,
  { limit, filters = {}, facets }: Pick<SearchReadableOptions, 'limit' | 'filters' | 'facets'>,
): Promise<IndexedSearch | null> {
  const readable = new Map<string, IndexedPage>();
  const described = new Map<string, FacetPage>();
  const pages: IndexedSearch['pages'] = new Map();
  const spaceIds: string[] = [];
  for (const target of targets) {
    const source = await buildSource(principal, target.slug, {
      withContent: Boolean(facets || filters.contentType),
    });
    spaceIds.push(getSourceMeta(source)!.spaceId);
    const breadcrumbs = sourceBreadcrumbs(source);
    const facetPages = sourceFacetPages(source);
    for (const page of source.getPages()) {
      const { summary, title } = page.data;
      const facet = facetPages.get(page.url)!;
      if (target.folder && !isWithinPrefixes(summary.path, [target.folder])) continue;
      if (!matchesFilters(facet, filters)) continue;
      readable.set(facet.id, { pageId: facet.id, url: page.url, title, breadcrumbs: breadcrumbs.get(page.url) });
      described.set(facet.id, facet);
      pages.set(page.url, { spaceSlug: summary.spaceSlug, path: summary.path, url: page.url, version: summary.version });
    }
  }

  const max = indexLimit(limit, targets.length);
  const asked = facets ? Math.max(max, FACET_WINDOW) : max;
  const hits = await queryProvider(provider, query, readable, pages, asked);
  if (!hits) return null;
  return {
    hits: hits.slice(0, max),
    pages,
    spaceIds,
    ...(facets
      ? {
          facets: computeFacets(
            hits.map((hit) => described.get(hit.pageId)!),
            { includeAuthor: principal.kind !== 'anonymous', complete: hits.length < asked },
          ),
        }
      : {}),
  };
}

/**
 * Searches with the installed search provider, then the database index. Every returned or counted
 * page has passed the same permission check as the reader. Resolves to `null` when neither can
 * answer completely, so the caller falls back to the in-memory search.
 */
export async function searchIndexedPages(
  principal: Principal,
  query: string,
  targets: ReadonlyArray<{ slug: string; folder?: string }>,
  options: Pick<SearchReadableOptions, 'limit' | 'filters' | 'facets'> & { onePerUrl?: boolean } = {},
): Promise<IndexedSearch | null> {
  const provider = query.trim() ? getSearchProvider() : undefined;
  if (provider) {
    const found = await searchWithProvider(provider, principal, query, targets, options);
    if (found) return found;
  }
  if (process.env.NEXTSTIAN_SEARCH_ENGINE === 'memory') return null;
  const terms = parseSearchQuery(query);
  if (!terms) return null;

  const db = await ensureDbReady();
  const scopes: SearchScope[] = [];
  for (const target of targets) {
    const { space, memberRole } = await resolveAuthorizedSpaceWithRole(db, principal, target.slug, 'read');
    scopes.push({ space, memberRole, folder: target.folder || undefined });
  }
  const spaceIds = scopes.map((scope) => scope.space.id);
  const max = indexLimit(options.limit, targets.length);

  try {
    if (!(await ensureSearchIndex(db, spaceIds))) return null;
    const { filters, facets, onePerUrl } = options;
    const found = await findPages(db, principal, terms, scopes, { limit: max, filters, facets });

    const links = new Map<string, PageLink>();
    for (const scope of scopes) {
      const own = found.pages.filter((page) => page.spaceId === scope.space.id);
      if (own.length === 0) continue;
      for (const [id, link] of await describePages(db, principal, scope, own)) links.set(id, link);
    }
    const spaces = new Map(scopes.map((scope) => [scope.space.id, scope.space]));
    const pages: IndexedSearch['pages'] = new Map();
    const ordered = found.pages.flatMap((page) => {
      const link = links.get(page.id);
      if (!link) return [];
      const { slug } = spaces.get(page.spaceId)!;
      pages.set(link.url, { spaceSlug: slug, path: page.path, url: link.url, version: page.version });
      return [{ pageId: page.id, title: page.title, ...link }];
    });

    return {
      hits: await pageHits(db, terms, ordered, max, onePerUrl),
      pages,
      spaceIds,
      ...(found.counted
        ? {
            facets: computeFacets(
              found.counted.pages.map((page) => facetPage(page, spaces.get(page.spaceId)!)),
              { includeAuthor: principal.kind !== 'anonymous', complete: found.counted.complete },
            ),
          }
        : {}),
    };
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
  facets?: SearchFacets;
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

/** The readable pages of one source, described the way the facets and filters need them. */
function sourceFacetPages(source: Loader): Map<string, FacetPage & { version: number }> {
  const { spaceSlug, spaceName } = getSourceMeta(source)!;
  const pages = source.getPages();
  const byId = new Map(pages.map((page) => [page.data.summary.docId!, page.data.summary]));
  return new Map(
    pages.map((page) => {
      const { summary } = page.data;
      const ancestors: Array<{ id: string; title: string }> = [];
      for (let parent = byId.get(summary.parentId ?? ''); parent; parent = byId.get(parent.parentId ?? '')) {
        ancestors.unshift({ id: parent.docId!, title: parent.title });
      }
      return [
        page.url,
        {
          id: summary.docId!,
          title: summary.title,
          version: summary.version,
          spaceSlug,
          spaceName,
          ancestors,
          authorId: summary.lastActor.id,
          authorName: summary.lastActor.name,
          updatedAt: new Date(summary.updatedAt),
          kinds: contentKinds(page.data.body),
        },
      ];
    }),
  );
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

/** The per-space in-memory search, with the same filters, facets and citations as the index. */
async function searchInMemory(
  principal: Principal,
  query: string,
  slugs: readonly string[],
  options: SearchReadableOptions,
): Promise<SearchOutcome> {
  const { filters = {}, facets } = options;
  const filtering = hasFilters(filters) || facets;
  const searchOpts = {
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
    ...(options.tag !== undefined ? { tag: options.tag } : {}),
    ...(options.locale !== undefined ? { locale: options.locale } : {}),
    ...(filtering ? { limit: MEMORY_FILTER_LIMIT } : {}),
  };
  const needles = parseSearchQuery(query)?.needles ?? [];
  const counted = new Map<string, FacetPage>();
  const bySpace: SearchHitItem[][] = [];
  for (const slug of slugs) {
    const source = await buildSource(principal, slug);
    if (!query.trim()) continue;
    const pages = sourceFacetPages(source);
    const results = await searchWithCjkRecall(searchServer(source), query, searchOpts);
    bySpace.push(
      results.flatMap((hit) => {
        const [base, anchor] = hit.url.split('#');
        const page = pages.get(base);
        if (!page || !matchesFilters(page, filters)) return [];
        counted.set(page.id, page);
        return [
          {
            ...hit,
            pageId: page.id,
            version: page.version,
            citationUrl: citationUrl(page.id, page.version, anchor),
            highlights: highlightRanges(hit.content, needles),
          },
        ];
      }),
    );
  }
  const merged = bySpace.length === 1 ? bySpace[0] : interleaveByPage(bySpace);
  const limit = options.limit !== undefined && options.limit > 0 ? options.limit : undefined;
  return {
    hits: limit ? merged.slice(0, limit) : merged,
    ...(facets
      ? { facets: computeFacets([...counted.values()], { includeAuthor: principal.kind !== 'anonymous', complete: true }) }
      : {}),
  };
}

/**
 * Searches either a single authorized space (throwing uniform 404 when invisible/missing)
 * or searches across all spaces readable by `principal`. Queries are answered by the
 * PostgreSQL index; while it is incomplete, or for tag filters, by the per-space in-memory
 * search.
 * Every result carries its space-qualified URL (`/docs/<space>/<slug>`).
 */
async function runSearch(
  principal: Principal,
  query: string,
  spaceSlug?: string,
  options: SearchReadableOptions = {},
): Promise<SearchOutcome> {
  assertNoNul(query, 'Search query');
  assertNoNul(spaceSlug, 'Space');
  if (options.filters?.author !== undefined && principal.kind === 'anonymous') {
    throw new DocsError('forbidden', 'Filtering by author requires signing in');
  }

  const trimmedSpace = spaceSlug?.trim();
  let slugs: string[];
  if (trimmedSpace) {
    slugs = [trimmedSpace];
  } else {
    if (!hasScope(principal, 'read')) {
      throw new DocsError('forbidden', 'This key lacks the "read" scope', { requiredScope: 'read' });
    }
    slugs = (await listReadableSpaces(principal)).map((space) => space.slug);
    if (!query.trim() || slugs.length === 0) return { hits: [] };
  }

  if (usesSearchIndex(query, options.tag)) {
    const indexed = await searchIndexedPages(principal, query, slugs.map((slug) => ({ slug })), options);
    if (indexed) return indexed;
  }
  return searchInMemory(principal, query, slugs, options);
}

export async function searchReadableSpaces(
  principal: Principal,
  query: string,
  spaceSlug?: string,
  options: SearchReadableOptions = {},
): Promise<SearchHitItem[]> {
  return (await runSearch(principal, query, spaceSlug, options)).hits;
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
  const { hits, facets } = await runSearch(principal, query, spaceSlug, {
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
    ...(facets ? { facets } : {}),
  };
}
