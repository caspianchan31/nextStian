/**
 * Backlinks and broken links over the link index. Every answer is computed for one reader:
 * pages that reader cannot open never appear, by title or by path, and a link to such a page
 * counts as broken, the same way the reading page answers it with a 404.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Principal } from '../auth/types';
import { ensureDbReady, schema } from '../db';
import type { AppDb } from '../db/types';
import { findFolderNode } from '../client/page-tree';
import { DocsError } from '../errors';
import { describePages, readablePages } from '../search/pages';
import { ensureLinkIndex, freshLinkSourceSql } from './link-index';
import { buildNavTree } from './nav-tree';
import { DEFAULT_SPACE_SLUG, parseDocsRouteSlug, redirectSlug } from './paths';
import {
  listVisibleSpaces,
  listVisibleSpaceSlugs,
  resolveAuthorizedSpaceWithRole,
  resolvePageRedirect,
} from './service';
import { buildSource, getSourceMeta, type Loader, type Page } from './source';

/** Backlinks shown under a page. */
export const MAX_BACKLINKS = 50;
/** Broken links listed for a space. */
export const MAX_BROKEN_LINKS = 500;

export interface Backlink {
  docId: string;
  title: string;
  url: string;
  spaceSlug: string;
  spaceName: string;
  breadcrumbs: string[];
}

export interface BacklinkListing {
  /** False while the link index is still being built; the list may be missing pages. */
  complete: boolean;
  pages: Backlink[];
  /** Readable linking pages beyond `pages`. */
  more: number;
}

export type BrokenLinkReason = 'page' | 'anchor' | 'asset';

export interface BrokenLink {
  source: { docId: string; title: string; path: string; url: string; editUrl: string | null };
  line: number | null;
  href: string;
  label: string;
  reason: BrokenLinkReason;
}

export interface BrokenLinkListing {
  complete: boolean;
  /** Broken links in readable pages, including those past `items`. */
  total: number;
  items: BrokenLink[];
}

type Target = { kind: 'page'; page: Page } | { kind: 'other' };
type LoaderFor = (spaceSlug: string) => Promise<Loader | null>;

const hidden = (error: unknown) =>
  error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden');

/** Loaders of the spaces a reader can open, built once per request. */
function loaderCache(principal: Principal, known: Loader[] = []): LoaderFor {
  const loaders = new Map<string, Promise<Loader | null>>(
    known.map((loader) => [getSourceMeta(loader)!.spaceSlug, Promise.resolve(loader)]),
  );
  return (spaceSlug) => {
    let loader = loaders.get(spaceSlug);
    if (!loader) {
      loader = buildSource(principal, spaceSlug, { withContent: false }).catch((error) => {
        if (hidden(error)) return null;
        throw error;
      });
      loaders.set(spaceSlug, loader);
    }
    return loader;
  };
}

/**
 * Where a `/docs/...` route takes this reader, decided as the reading page decides it: the
 * page itself, an old address of a moved page, a folder overview, or the space's home.
 * `null` is the reading page's 404.
 */
async function resolveRoute(
  principal: Principal,
  route: string | null,
  visibleSpaces: readonly string[],
  loaderFor: LoaderFor,
): Promise<Target | null> {
  if (route === null) return null;
  let parsed: ReturnType<typeof parseDocsRouteSlug>;
  try {
    parsed = parseDocsRouteSlug(route === '' ? [] : route.split('/'), visibleSpaces);
  } catch {
    return null;
  }
  const loader = await loaderFor(parsed.spaceSlug);
  if (!loader) return null;
  const direct = loader.getPage(parsed.docSlug);
  if (direct) return { kind: 'page', page: direct };
  if (parsed.docSlug.length === 0) return { kind: 'other' };
  const moved = await resolvePageRedirect(principal, parsed.spaceSlug, parsed.docSlug);
  if (moved) {
    const page = loader.getPages().find((item) => item.data.summary.path === moved.path);
    return page ? { kind: 'page', page } : null;
  }
  if (!parsed.hasExplicitSpace) return null;
  const folder = findFolderNode(buildNavTree(loader), parsed.docSlug.join('/'));
  return folder && !folder.index && folder.path ? { kind: 'other' } : null;
}

/** Lookup keys of the addresses that reach a page: its own and the old ones of its moves. */
async function routeKeys(db: AppDb, spaceId: string, spaceSlug: string, docId: string, path: string) {
  const redirects = await db
    .select({ fromSlug: schema.documentRedirects.fromSlug })
    .from(schema.documentRedirects)
    .where(and(eq(schema.documentRedirects.spaceId, spaceId), eq(schema.documentRedirects.documentId, docId)));
  const slugs = [redirectSlug(path), ...redirects.map((row) => row.fromSlug)];
  const keys = new Set(slugs.map((slug) => (slug ? `${spaceSlug}/${slug}` : spaceSlug)));
  if (spaceSlug === DEFAULT_SPACE_SLUG) slugs.filter(Boolean).forEach((slug) => keys.add(slug));
  return [...keys];
}

/** Pages the reader can open that link to `docId`, a page of `source`. */
export async function listBacklinks(principal: Principal, source: Loader, docId: string): Promise<BacklinkListing> {
  const meta = getSourceMeta(source);
  const page = source.getPages().find((item) => item.data.summary.docId === docId);
  if (!meta || !page) return { complete: true, pages: [], more: 0 };

  const db = await ensureDbReady();
  const spaces = await listVisibleSpaces(principal, db);
  const complete = await ensureLinkIndex(db, spaces.map((space) => space.id));
  const keys = await routeKeys(db, meta.spaceId, meta.spaceSlug, docId, page.data.summary.path);

  const rows = await db
    .selectDistinct({
      sourceId: schema.documentLinks.sourceDocumentId,
      spaceSlug: schema.spaces.slug,
      route: schema.documentLinks.targetRoute,
    })
    .from(schema.documentLinks)
    .innerJoin(schema.documentLinkSources, eq(schema.documentLinkSources.documentId, schema.documentLinks.sourceDocumentId))
    .innerJoin(schema.documents, eq(schema.documents.id, schema.documentLinkSources.documentId))
    .innerJoin(schema.spaces, eq(schema.spaces.id, schema.documents.spaceId))
    .where(
      and(
        eq(schema.documentLinks.kind, 'page'),
        inArray(schema.documentLinks.targetKey, keys),
        inArray(schema.documents.spaceId, spaces.map((space) => space.id)),
        isNull(schema.documents.deletedAt),
        freshLinkSourceSql(),
        sql`${schema.documents.id} <> ${docId}`,
      ),
    );

  const visibleSlugs = await listVisibleSpaceSlugs(principal, db);
  const onlyThisSpace: LoaderFor = async (slug) => (slug === meta.spaceSlug ? source : null);
  const reaches = new Map<string, boolean>();
  const linking = new Map<string, Set<string>>();
  for (const row of rows) {
    const route = row.route ?? '';
    if (!reaches.has(route)) {
      const target = await resolveRoute(principal, row.route, visibleSlugs, onlyThisSpace);
      reaches.set(route, target?.kind === 'page' && target.page.data.summary.docId === docId);
    }
    if (!reaches.get(route)) continue;
    linking.set(row.spaceSlug, (linking.get(row.spaceSlug) ?? new Set()).add(row.sourceId));
  }

  const found: Backlink[] = [];
  for (const [spaceSlug, ids] of linking) {
    let scope;
    try {
      const resolved = await resolveAuthorizedSpaceWithRole(db, principal, spaceSlug, 'read');
      scope = { space: resolved.space, memberRole: resolved.memberRole };
    } catch (error) {
      if (hidden(error)) continue;
      throw error;
    }
    const readable = [...(await readablePages(db, principal, [scope], [...ids])).values()];
    if (readable.length === 0) continue;
    const described = await describePages(db, principal, scope, readable);
    for (const item of readable) {
      const link = described.get(item.id);
      if (!link) continue;
      found.push({
        docId: item.id,
        title: item.title,
        url: link.url,
        spaceSlug,
        spaceName: scope.space.name,
        breadcrumbs: link.breadcrumbs ?? [],
      });
    }
  }
  found.sort(
    (a, b) =>
      Number(b.spaceSlug === meta.spaceSlug) - Number(a.spaceSlug === meta.spaceSlug) ||
      a.spaceSlug.localeCompare(b.spaceSlug) ||
      a.title.localeCompare(b.title) ||
      a.url.localeCompare(b.url),
  );
  return { complete, pages: found.slice(0, MAX_BACKLINKS), more: Math.max(0, found.length - MAX_BACKLINKS) };
}

/** Links in the readable pages of a space that lead this reader nowhere. */
export async function listBrokenLinks(principal: Principal, spaceSlug: string): Promise<BrokenLinkListing> {
  const source = await buildSource(principal, spaceSlug, { withContent: false });
  const meta = getSourceMeta(source)!;
  const db = await ensureDbReady();
  let complete = await ensureLinkIndex(db, [meta.spaceId]);

  const pages = new Map(source.getPages().map((page) => [page.data.summary.docId, page]));
  const rows = (
    await db
      .select({
        sourceId: schema.documentLinks.sourceDocumentId,
        kind: schema.documentLinks.kind,
        href: schema.documentLinks.href,
        label: schema.documentLinks.label,
        line: schema.documentLinks.line,
        route: schema.documentLinks.targetRoute,
        anchor: schema.documentLinks.anchor,
        assetSpace: schema.documentLinks.assetSpace,
        assetId: schema.documentLinks.assetId,
      })
      .from(schema.documentLinks)
      .innerJoin(schema.documentLinkSources, eq(schema.documentLinkSources.documentId, schema.documentLinks.sourceDocumentId))
      .innerJoin(schema.documents, eq(schema.documents.id, schema.documentLinkSources.documentId))
      .where(
        and(
          eq(schema.documents.spaceId, meta.spaceId),
          isNull(schema.documents.deletedAt),
          freshLinkSourceSql(),
        ),
      )
      .orderBy(schema.documents.path, schema.documentLinks.position)
  ).filter((row) => pages.has(row.sourceId));

  const visibleSlugs = await listVisibleSpaceSlugs(principal, db);
  const loaderFor = loaderCache(principal, [source]);
  const routes = new Map<string, Target | null>();
  const resolve = async (route: string | null) => {
    const key = route ?? '\0';
    if (!routes.has(key)) routes.set(key, await resolveRoute(principal, route, visibleSlugs, loaderFor));
    return routes.get(key)!;
  };

  /* Anchors are only checked on pages whose own links and headings are indexed. */
  const anchorTargets = new Map<string, Page>();
  for (const row of rows) {
    if (row.kind !== 'page' || !row.anchor) continue;
    const target = await resolve(row.route);
    if (target?.kind === 'page') anchorTargets.set(target.page.data.summary.docId, target.page);
  }
  const targetSpaces = [...new Set([...anchorTargets.values()].map((page) => page.data.summary.spaceSlug))];
  const targetSpaceIds = (await Promise.all(targetSpaces.map(loaderFor)))
    .map((loader) => (loader ? getSourceMeta(loader)!.spaceId : null))
    .filter((id): id is string => id !== null && id !== meta.spaceId);
  if (!(await ensureLinkIndex(db, targetSpaceIds))) complete = false;
  const anchors = new Map<string, Set<string>>();
  if (anchorTargets.size > 0) {
    const anchorRows = await db
      .select({ id: schema.documentLinkSources.documentId, anchors: schema.documentLinkSources.anchors })
      .from(schema.documentLinkSources)
      .innerJoin(schema.documents, eq(schema.documents.id, schema.documentLinkSources.documentId))
      .where(and(inArray(schema.documentLinkSources.documentId, [...anchorTargets.keys()]), freshLinkSourceSql()));
    for (const row of anchorRows) anchors.set(row.id, new Set(row.anchors));
  }

  const assets = new Map<string, boolean>();
  const assetReadable = async (space: string, assetId: string) => {
    const key = `${space}\0${assetId}`;
    if (!assets.has(key)) {
      const loader = await loaderFor(space);
      let ok = false;
      if (loader && assetId.length <= 128) {
        const [asset] = await db
          .select({ documentId: schema.assets.documentId })
          .from(schema.assets)
          .where(
            and(
              eq(schema.assets.spaceId, getSourceMeta(loader)!.spaceId),
              eq(schema.assets.id, assetId),
              isNull(schema.assets.deletedAt),
              isNull(schema.assets.pendingOwner),
              isNull(schema.assets.pagePurgedAt),
            ),
          )
          .limit(1);
        /* An attachment of a page is readable with that page, like the attachment route decides. */
        ok = Boolean(asset) && (!asset.documentId || loader.getPages().some((page) => page.data.summary.docId === asset.documentId));
      }
      assets.set(key, ok);
    }
    return assets.get(key)!;
  };

  const items: BrokenLink[] = [];
  let total = 0;
  for (const row of rows) {
    let reason: BrokenLinkReason | null = null;
    if (row.kind === 'asset') {
      if (!row.assetSpace || !row.assetId || !(await assetReadable(row.assetSpace, row.assetId))) reason = 'asset';
    } else {
      const target = await resolve(row.route);
      if (!target) reason = 'page';
      else if (row.anchor && target.kind === 'page') {
        const known = anchors.get(target.page.data.summary.docId);
        if (known && !known.has(row.anchor)) reason = 'anchor';
      }
    }
    if (!reason) continue;
    total += 1;
    if (items.length >= MAX_BROKEN_LINKS) continue;
    const page = pages.get(row.sourceId)!;
    const { summary } = page.data;
    items.push({
      source: {
        docId: summary.docId,
        title: summary.title,
        path: summary.path,
        url: page.url,
        editUrl: principal.kind === 'user' && summary.canEdit ? `/edit${page.url.replace(/^\/docs/, '')}` : null,
      },
      line: row.line,
      href: row.href,
      label: row.label,
      reason,
    });
  }
  return { complete, total, items };
}
