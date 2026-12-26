import { cache } from 'react';
import { unstable_rethrow } from 'next/navigation';
import { connection } from 'next/server';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { loader, llms, type MetaData, type PageData, type StaticSource } from 'fumadocs-core/source';
import { createFromSource } from 'fumadocs-core/search/server';
import { structure } from 'fumadocs-core/mdx-plugins/remark-structure';
import { hasScope, type Principal } from '../auth/types';
import { DEFAULT_SPACE_SLUG, ensureDbReady, schema } from '../db';
import { DocsError } from '../errors';
import { registerStarterDocsBootstrap } from './bootstrap';
import { sanitizeFolderMeta } from './meta-schema';
import { isWithinSpacePrefixes, parseDocsRouteSlug, spaceDocUrl } from './paths';

registerStarterDocsBootstrap();
import { rowToActor } from './revisions';
import {
  listVisibleSpaces,
  listVisibleSpaceSlugs,
  NOT_FOUND_MESSAGE,
  resolveAuthorizedSpace,
  type DocSummary,
} from './service';
import { splitFrontmatter } from './validate';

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
  spaceSlug: string;
  spaceVersion: number;
  principalScopeKey: string;
}

export function principalScopeKey(principal: Principal): string {
  const prefixes = [...principal.pathPrefixes].map((p) => p.trim()).sort().join(',');
  if (principal.kind === 'anonymous') {
    return `anon|${prefixes}`;
  }
  if (principal.kind === 'user') {
    return `user:${principal.role}|${prefixes}`;
  }
  const scopes = [...principal.scopes].sort().join(',');
  return `key:${principal.userRole}:${scopes}|${prefixes}`;
}

const sourceMetaMap = new WeakMap<Loader, SourceMeta>();

export function getSourceMeta(source: Loader): SourceMeta | undefined {
  return sourceMetaMap.get(source);
}

function canonicalSlugKey(docPath: string): string {
  const segments = docPath
    .replace(/\.mdx?$/i, '')
    .split('/')
    .filter((segment) => segment !== '' && !/^\(.+\)$/.test(segment));
  if (segments.length > 0 && segments[segments.length - 1].toLowerCase() === 'index') {
    segments.pop();
  }
  return segments.map((segment) => segment.toLowerCase()).join('/');
}

/**
 * Builds a Fumadocs loader over DB rows for a single space, strictly scoped to `principal`.
 * `principal` is MANDATORY (no default admin fallback) to guarantee private space isolation.
 */
export async function buildSource(
  principal: Principal,
  spaceSlug: string = DEFAULT_SPACE_SLUG,
) {
  if (!principal) {
    throw new DocsError('unauthorized', 'Principal is required to build document source');
  }

  const db = await ensureDbReady();
  const space = await resolveAuthorizedSpace(db, principal, spaceSlug, 'read');
  const visibleSpaces = await listVisibleSpaceSlugs(principal, db);

  const [docRows, metaRows] = await Promise.all([
    db
      .select({
        id: schema.documents.id,
        path: schema.documents.path,
        title: schema.documents.title,
        description: schema.documents.description,
        content: schema.documents.content,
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

  const seenSlugs = new Map<string, string>();
  const visibleDocs: typeof docRows = [];
  for (const row of docRows) {
    if (!isWithinSpacePrefixes(space.slug, row.path, principal.pathPrefixes, visibleSpaces)) {
      continue;
    }
    const slugKey = canonicalSlugKey(row.path);
    const existingPath = seenSlugs.get(slugKey);
    if (existingPath !== undefined) {
      console.warn(
        `[docs/source] Skipping duplicate slug "${slugKey || '(root)'}" in space "${space.slug}": "${row.path}" conflicts with "${existingPath}"`,
      );
      continue;
    }
    seenSlugs.set(slugKey, row.path);
    visibleDocs.push(row);
  }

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
    spaceSlug: space.slug,
    spaceVersion: space.version,
    principalScopeKey: principalScopeKey(principal),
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
    const response = await createLlmsForPrincipal(principal, spaceSlug).serve(pathname);
    return (
      response ??
      new Response('', { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
    );
  }

  if (!hasScope(principal, 'read')) {
    throw new DocsError('forbidden', 'This key lacks the "read" scope', { requiredScope: 'read' });
  }

  const visibleSpaces = await listVisibleSpaces(principal);
  if (visibleSpaces.length === 0) {
    return new Response('', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  if (visibleSpaces.length === 1) {
    const response = await createLlmsForPrincipal(principal, visibleSpaces[0].slug).serve(pathname);
    return (
      response ??
      new Response('', { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
    );
  }

  const sections: string[] = [];
  for (const space of visibleSpaces) {
    const response = await createLlmsForPrincipal(principal, space.slug).serve(pathname);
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
  const response = await createLlmsForPrincipal(principal, spaceSlug).serve(canonicalMdPath);
  if (!response) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
  return response;
}

type SearchApi = ReturnType<typeof createFromSource>;

const globalSearch = globalThis as typeof globalThis & { __nextstianSearch?: Map<string, SearchApi> };
const searchCache = (globalSearch.__nextstianSearch ??= new Map<string, SearchApi>());

export function clearSearchCacheForTests() {
  searchCache.clear();
}

/**
 * Returns a multilingual zbsearch server strictly isolated per `(spaceSlug, spaceVersion, principalScopeKey)`.
 * Never builds a global index over invisible documents.
 */
export function searchServer(source: Loader): SearchApi {
  const meta = sourceMetaMap.get(source);
  const cacheKey = meta
    ? `${meta.spaceSlug}@v${meta.spaceVersion}|${meta.principalScopeKey}`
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
    if (searchCache.size > 32) {
      const oldest = searchCache.keys().next().value;
      if (oldest !== undefined) searchCache.delete(oldest);
    }
  }
  return server;
}
