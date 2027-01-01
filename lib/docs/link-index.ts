/**
 * The internal links of every page, read with the same Markdown/MDX parser that validates pages
 * and kept up to date the way the search index is: a row remembers what it was built from, and
 * reads refresh only the pages that changed. Rows record links as written. Whether a target
 * exists, and whether a reader may see it, is decided when someone asks.
 */
import { unified } from 'unified';
import { VFile } from 'vfile';
import { remarkHeading } from 'fumadocs-core/mdx-plugins/remark-heading';
import type { TOCItemType } from 'fumadocs-core/toc';
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { sanitizeDbErrorMessage } from '../db';
import { schema } from '../db/schema';
import type { AppDb } from '../db/types';
import { writeMarkers } from '../search/indexer';
import { READ_PARSE_BUDGET_MS, withParseBudget } from './parse-budget';
import { spaceDocUrl } from './paths';
import { isSafeUrl, parseBody, splitFrontmatter, type MdNode } from './validate';

/** Bump when extraction changes, so existing rows are rebuilt. */
export const LINK_INDEXER_VERSION = 2;
/** Links kept per page. A page with more is marked truncated. */
export const MAX_LINKS_PER_PAGE = 1000;
const MAX_HREF_LENGTH = 2048;
const MAX_LABEL_LENGTH = 200;
const INLINE_SYNC_LIMIT = 20;
const BATCH_SIZE = 20;
const INSERT_CHUNK = 200;

/** Any origin that cannot be real: a link that keeps it after resolving is internal. */
const BASE_ORIGIN = 'https://nextstian.invalid';

export interface ExtractedLink {
  kind: 'page' | 'asset';
  href: string;
  label: string;
  line: number | null;
  targetRoute: string | null;
  targetKey: string | null;
  anchor: string | null;
  assetSpace: string | null;
  assetId: string | null;
}

export interface ExtractedPage {
  links: ExtractedLink[];
  anchors: string[];
  truncated: boolean;
}

const decode = (value: string): string | null => {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
};

const plainText = (node: MdNode): string => node.value ?? (node.children ?? []).map(plainText).join('');

/**
 * What an address in a page points at, resolved like a browser showing the page would.
 * External addresses and internal ones that are not pages or attachments give `null`.
 */
export function classifyHref(
  href: string,
  pageUrl: string,
): Omit<ExtractedLink, 'href' | 'label' | 'line'> | null {
  if (!href || href.length > MAX_HREF_LENGTH || !isSafeUrl(href)) return null;
  let url: URL;
  try {
    url = new URL(href, `${BASE_ORIGIN}${pageUrl}`);
  } catch {
    return null;
  }
  if (url.origin !== BASE_ORIGIN) return null;
  const anchor = url.hash.length > 1 ? decode(url.hash.slice(1)) : null;
  const pathname = url.pathname.replace(/\/+$/, '');
  const none = { targetRoute: null, targetKey: null, anchor: null, assetSpace: null, assetId: null };

  if (pathname === '/docs' || pathname.startsWith('/docs/')) {
    /* `/docs/<page>.md` serves the same page as Markdown. */
    const route = pathname.slice('/docs/'.length).replace(/\.md$/, '');
    const segments = route === '' ? [] : route.split('/').map(decode);
    const valid = segments.every((segment) => segment !== null && segment !== '');
    return {
      ...none,
      kind: 'page',
      targetRoute: valid ? route : null,
      targetKey: valid ? segments.join('/').normalize('NFC').toLowerCase() : null,
      anchor,
    };
  }

  const parts = pathname.split('/');
  if (parts.length === 6 && parts[1] === 'api' && parts[2] === 'spaces' && parts[4] === 'assets') {
    const space = decode(parts[3]);
    const id = decode(parts[5]);
    if (!space || !id || id === 'trash') return null;
    return { ...none, kind: 'asset', assetSpace: space.toLowerCase(), assetId: id };
  }
  return null;
}

function attribute(node: MdNode, name: string): string | undefined {
  const found = node.attributes?.find((item) => item.type === 'mdxJsxAttribute' && item.name === name);
  return typeof found?.value === 'string' ? found.value : undefined;
}

/** Heading ids as the reader renders them, plus accordions that can be opened by address. */
function anchorsOf(tree: MdNode): string[] {
  const file = new VFile();
  unified()
    .use(remarkHeading)
    .runSync(tree as never, file);
  const anchors = new Set(((file.data.toc ?? []) as TOCItemType[]).map((item) => item.url.replace(/^#/, '')));
  const visit = (node: MdNode) => {
    if ((node.type === 'mdxJsxFlowElement' || node.type === 'mdxJsxTextElement') && node.name === 'Accordion') {
      const id = attribute(node, 'id');
      if (id) anchors.add(id);
    }
    node.children?.forEach(visit);
  };
  visit(tree);
  return [...anchors];
}

/** The internal links of a stored page and the anchors it offers. Throws when the page cannot be parsed. */
export function extractPageLinks(content: string, path: string, spaceSlug: string): ExtractedPage {
  const { body } = splitFrontmatter(content);
  const lineOffset = content.slice(0, content.length - body.length).split('\n').length - 1;
  const format = path.endsWith('.md') ? 'md' : 'mdx';
  const tree = withParseBudget(READ_PARSE_BUDGET_MS, () => parseBody(body, format), `links\n${body}`);
  const pageUrl = spaceDocUrl(path, spaceSlug);
  const links: ExtractedLink[] = [];
  let truncated = false;

  const add = (node: MdNode, href: string | undefined, label: string) => {
    if (href === undefined) return;
    const target = classifyHref(href, pageUrl);
    if (!target) return;
    if (links.length >= MAX_LINKS_PER_PAGE) {
      truncated = true;
      return;
    }
    links.push({
      ...target,
      href,
      label: label.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_LENGTH),
      line: node.position ? node.position.start.line + lineOffset : null,
    });
  };

  const visit = (node: MdNode) => {
    switch (node.type) {
      case 'link':
        add(node, node.url, plainText(node));
        break;
      case 'image':
        add(node, node.url, (node as { alt?: string | null }).alt ?? '');
        break;
      case 'definition':
        add(node, node.url, (node as { label?: string | null }).label ?? '');
        break;
      case 'mdxJsxFlowElement':
      case 'mdxJsxTextElement':
        if (node.name === 'Card') add(node, attribute(node, 'href'), attribute(node, 'title') ?? '');
        if (node.name === 'Video') add(node, attribute(node, 'src'), attribute(node, 'title') ?? '');
        break;
    }
    node.children?.forEach(visit);
  };
  visit(tree);

  return { links, anchors: anchorsOf(tree), truncated };
}

/** What an up-to-date row must have been built from. Relative links depend on where the page lives. */
export const linkSourceHashSql = (): SQL<string> =>
  sql<string>`md5(concat_ws(chr(1), ${LINK_INDEXER_VERSION}::text, ${schema.documents.contentHash}, ${schema.documents.path}))`;

/** True for index rows that describe the live page. */
export const freshLinkSourceSql = (): SQL => sql`${schema.documentLinkSources.sourceHash} = ${linkSourceHashSql()}`;

async function findStaleIds(db: AppDb, limit: number, spaceIds?: readonly string[]): Promise<string[]> {
  const rows = await db
    .select({ id: schema.documents.id })
    .from(schema.documents)
    .leftJoin(schema.documentLinkSources, eq(schema.documentLinkSources.documentId, schema.documents.id))
    .where(
      and(
        sql`${schema.documents.deletedAt} IS NULL AND (${schema.documentLinkSources.documentId} IS NULL OR ${schema.documentLinkSources.sourceHash} <> ${linkSourceHashSql()})`,
        spaceIds ? inArray(schema.documents.spaceId, [...spaceIds]) : undefined,
      ),
    )
    .limit(limit);
  return rows.map((row) => row.id);
}

async function indexDocuments(db: AppDb, ids: readonly string[]): Promise<{ indexed: number; failed: string[] }> {
  const rows = await db
    .select({
      id: schema.documents.id,
      spaceId: schema.documents.spaceId,
      spaceSlug: schema.spaces.slug,
      path: schema.documents.path,
      content: schema.documents.content,
      sourceHash: linkSourceHashSql(),
    })
    .from(schema.documents)
    .innerJoin(schema.spaces, eq(schema.spaces.id, schema.documents.spaceId))
    .where(inArray(schema.documents.id, [...ids]));

  let indexed = 0;
  const failed: string[] = [];
  for (const row of rows) {
    await new Promise((resolve) => setImmediate(resolve));
    let extracted: ExtractedPage;
    try {
      extracted = extractPageLinks(row.content, row.path, row.spaceSlug);
    } catch {
      /* A page the reader cannot parse shows no links either. Kept, so it is not parsed again. */
      extracted = { links: [], anchors: [], truncated: false };
    }
    try {
      await db.transaction(async (tx) => {
        const value = {
          spaceId: row.spaceId,
          sourceHash: row.sourceHash,
          anchors: extracted.anchors,
          truncated: extracted.truncated,
          indexedAt: new Date(),
        };
        const kept = await tx
          .insert(schema.documentLinkSources)
          .values({ documentId: row.id, ...value })
          .onConflictDoUpdate({
            target: schema.documentLinkSources.documentId,
            set: value,
            // A slow indexer holding older content must not replace a newer row.
            setWhere: sql`EXISTS (SELECT 1 FROM ${schema.documents}
              WHERE ${schema.documents.id} = excluded.document_id AND excluded.source_hash = ${linkSourceHashSql()})`,
          })
          .returning({ id: schema.documentLinkSources.documentId });
        if (kept.length === 0) return;
        await tx.delete(schema.documentLinks).where(eq(schema.documentLinks.sourceDocumentId, row.id));
        const values = extracted.links.map((link, position) => ({ sourceDocumentId: row.id, position, ...link }));
        for (let start = 0; start < values.length; start += INSERT_CHUNK) {
          await tx.insert(schema.documentLinks).values(values.slice(start, start + INSERT_CHUNK));
        }
      });
      indexed += 1;
    } catch (error) {
      failed.push(row.id);
      console.error(`[links] could not index document ${row.id}: ${sanitizeDbErrorMessage(error).slice(0, 300)}`);
    }
  }
  return { indexed, failed };
}

/** Brings the link index up to date in batches. Running it again continues where it stopped. */
export async function rebuildLinkIndex(
  db: AppDb,
  options: { spaceIds?: readonly string[]; maxDocuments?: number } = {},
): Promise<{ indexed: number; failed: number }> {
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
  }
  return { indexed, failed: failed.size };
}

const globalRebuild = globalThis as typeof globalThis & { __nextstianLinkRebuild?: Promise<void> };

/** Starts one background rebuild per process; calls made while it runs join it. */
export function startLinkRebuild(db: AppDb): Promise<void> {
  return (globalRebuild.__nextstianLinkRebuild ??= rebuildLinkIndex(db)
    .then(() => undefined)
    .catch((error) => {
      console.error(`[links] index rebuild stopped: ${sanitizeDbErrorMessage(error).slice(0, 300)}`);
    })
    .finally(() => {
      globalRebuild.__nextstianLinkRebuild = undefined;
    }));
}

export const waitForLinkRebuild = () => globalRebuild.__nextstianLinkRebuild ?? Promise.resolve();

const FRESHNESS_TTL_MS = 5 * 60_000;
const globalFreshness = globalThis as typeof globalThis & {
  __nextstianLinksFresh?: Map<string, { marker: string; at: number }>;
};
const freshSpaces = (globalFreshness.__nextstianLinksFresh ??= new Map());

export const resetLinkFreshness = () => freshSpaces.clear();

/**
 * True when every live page of these spaces has current links. A few changed pages are read
 * right away; a large backlog (first start, upgrade, import) goes to a background rebuild.
 * Spaces without writes since their last complete check are not compared again.
 */
export async function ensureLinkIndex(db: AppDb, spaceIds: readonly string[]): Promise<boolean> {
  if (spaceIds.length === 0) return true;
  const markers = await writeMarkers(db, spaceIds);
  const now = Date.now();
  const changed = spaceIds.filter((id) => {
    const seen = freshSpaces.get(id);
    return !seen || seen.marker !== markers.get(id) || now - seen.at > FRESHNESS_TTL_MS;
  });
  if (changed.length === 0) return true;
  const stale = await findStaleIds(db, INLINE_SYNC_LIMIT + 1, changed);
  if (stale.length > INLINE_SYNC_LIMIT) {
    void startLinkRebuild(db);
    return false;
  }
  if (stale.length > 0 && (await indexDocuments(db, stale)).failed.length > 0) return false;
  for (const id of changed) freshSpaces.set(id, { marker: markers.get(id)!, at: now });
  return true;
}
