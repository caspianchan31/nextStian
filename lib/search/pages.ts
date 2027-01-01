/**
 * Page authorization for search and citations. Cost follows the pages being checked and their
 * ancestors, not the size of the space, and nothing is cached between requests: access modes,
 * grants and paths are read from the database every time and judged by the same functions that
 * guard the reader.
 */
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { loader, type MetaData, type PageData, type StaticSource } from 'fumadocs-core/source';
import type { Folder, Root } from 'fumadocs-core/page-tree';
import { isPathAllowedInSpace, type ActorType, type Principal, type SpaceRole } from '../auth/types';
import { schema } from '../db/schema';
import type { SpaceRow } from '../db/schema';
import type { AppDb } from '../db/types';
import { sanitizeFolderMeta } from '../docs/meta-schema';
import {
  canReadPage,
  canReadPageChain,
  type PagePermissionDocument,
  type PagePermissionGrant,
} from '../docs/page-permissions';
import { isWithinPrefixes } from '../docs/paths';

export interface SearchScope {
  space: SpaceRow;
  memberRole: SpaceRole | null;
  /** Space-relative folder the caller asked to search in. */
  folder?: string;
}

export interface ReadablePage extends PagePermissionDocument {
  parentId: string | null;
  path: string;
  title: string;
  version: number;
  updatedAt: Date;
  updatedByType: ActorType;
  updatedById: string | null;
  updatedByName: string;
  /** Root first. Readable too, or this page would not be. */
  ancestors: Array<{ id: string; title: string }>;
}

const idList = (ids: readonly string[]) => sql`(SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;

async function grantsFor(db: AppDb, ids: readonly string[]): Promise<Map<string, PagePermissionGrant[]>> {
  const table = schema.documentPermissions;
  const grants = new Map<string, PagePermissionGrant[]>();
  if (ids.length === 0) return grants;
  const rows = await db
    .select({
      documentId: table.documentId,
      spaceId: table.spaceId,
      subjectType: table.subjectType,
      subjectId: table.subjectId,
      role: table.role,
    })
    .from(table)
    .where(sql`${table.documentId} IN ${idList(ids)}`);
  for (const { documentId, spaceId, ...grant } of rows) {
    const key = `${spaceId}/${documentId}`;
    grants.set(key, [...(grants.get(key) ?? []), grant]);
  }
  return grants;
}

/**
 * Restricted pages this principal cannot open. Their whole subtrees are hidden, so queries drop
 * them before ranking. `readablePages` still checks every page that is returned.
 */
export async function blockedPageIds(db: AppDb, principal: Principal, scopes: readonly SearchScope[]): Promise<string[]> {
  const documents = schema.documents;
  const restricted = await db
    .select({ id: documents.id, spaceId: documents.spaceId, path: documents.path, accessMode: documents.accessMode })
    .from(documents)
    .where(
      and(
        inArray(documents.spaceId, scopes.map((scope) => scope.space.id)),
        eq(documents.accessMode, 'restricted'),
        isNull(documents.deletedAt),
      ),
    );
  const grants = await grantsFor(db, restricted.map((page) => page.id));
  const bySpace = new Map(scopes.map((scope) => [scope.space.id, scope]));
  return restricted
    .filter((page) => {
      const { space, memberRole } = bySpace.get(page.spaceId)!;
      return !canReadPage(principal, space, memberRole, page, grants.get(`${page.spaceId}/${page.id}`) ?? [], page.path);
    })
    .map((page) => page.id);
}

/** Of these page IDs, the live ones in `scopes` that `principal` may read. */
export async function readablePages(
  db: AppDb,
  principal: Principal,
  scopes: readonly SearchScope[],
  ids: readonly string[],
): Promise<Map<string, ReadablePage>> {
  const readable = new Map<string, ReadablePage>();
  if (ids.length === 0) return readable;
  const documents = schema.documents;
  const chainRows = await db.execute(sql`
    WITH RECURSIVE chain(id) AS (
      SELECT jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb)
      UNION
      SELECT ${documents.parentId} FROM ${documents}
      INNER JOIN chain ON ${documents.id} = chain.id
      WHERE ${documents.parentId} IS NOT NULL AND ${documents.deletedAt} IS NULL
    )
    SELECT id FROM chain
  `);
  const chainIds = (chainRows as unknown as { rows: Array<{ id: string }> }).rows.map((row) => row.id);
  const rows = await db
    .select({
      id: documents.id,
      spaceId: documents.spaceId,
      parentId: documents.parentId,
      path: documents.path,
      accessMode: documents.accessMode,
      title: documents.title,
      version: documents.version,
      updatedAt: documents.updatedAt,
      updatedByType: documents.updatedByType,
      updatedById: documents.updatedById,
      updatedByName: documents.updatedByName,
    })
    .from(documents)
    .where(and(sql`${documents.id} IN ${idList(chainIds)}`, isNull(documents.deletedAt)));
  const grants = await grantsFor(db, chainIds);

  const contexts = new Map(
    scopes.map((scope) => [
      scope.space.id,
      { scope, pages: new Map<string, (typeof rows)[number]>(), grants: new Map<string, PagePermissionGrant[]>() },
    ]),
  );
  for (const row of rows) {
    const context = contexts.get(row.spaceId);
    if (!context) continue;
    context.pages.set(row.id, row);
    context.grants.set(row.id, grants.get(`${row.spaceId}/${row.id}`) ?? []);
  }

  const wanted = new Set(ids);
  for (const row of rows) {
    const context = contexts.get(row.spaceId);
    if (!wanted.has(row.id) || !context) continue;
    const { space, memberRole, folder } = context.scope;
    if (!isPathAllowedInSpace(principal, space.id, row.path)) continue;
    if (folder && !isWithinPrefixes(row.path, [folder])) continue;
    if (!canReadPageChain(principal, space, memberRole, row, context.grants, context.pages, row.path)) continue;
    const ancestors: ReadablePage['ancestors'] = [];
    for (let parent = context.pages.get(row.parentId ?? ''); parent; parent = context.pages.get(parent.parentId ?? '')) {
      ancestors.unshift({ id: parent.id, title: parent.title });
    }
    readable.set(row.id, { ...row, ancestors });
  }
  return readable;
}

/**
 * Folder, separator and parent page names above each page, the trail the sidebar shows. A page
 * whose parent page is in `tree` sits under that page's title instead of its folder, as in
 * `nestPageChildren`; `parentUrls` maps a page URL to its parent page's URL. Only titles of pages
 * in `tree` are used, so callers must build it from readable pages only.
 */
export function pageBreadcrumbs(tree: Root, parentUrls: ReadonlyMap<string, string> = new Map()): Map<string, string[]> {
  const trails = new Map<string, string[]>();
  const titles = new Map<string, string>();
  const named = (name: unknown): name is string => typeof name === 'string' && name.length > 0;
  const walk = (folder: Root | Folder, parents: string[]) => {
    const trail = named(folder.name) ? [...parents, folder.name] : parents;
    if ('index' in folder && folder.index && !trails.has(folder.index.url)) trails.set(folder.index.url, trail);
    let current = trail;
    for (const node of folder.children) {
      if (node.type === 'separator') current = named(node.name) ? [...trail, node.name] : trail;
      else if (node.type === 'folder') walk(node, current);
      else if (!trails.has(node.url)) {
        trails.set(node.url, current);
        if (named(node.name)) titles.set(node.url, node.name);
      }
    }
  };
  walk(tree, []);

  const out = new Map<string, string[]>();
  const resolve = (url: string, seen: ReadonlySet<string>): string[] => {
    const done = out.get(url);
    if (done) return done;
    const parent = parentUrls.get(url);
    const title = parent ? titles.get(parent) : undefined;
    const trail =
      parent && title && !seen.has(parent) ? [...resolve(parent, new Set([...seen, url])), title] : trails.get(url)!;
    out.set(url, trail);
    return trail;
  };
  for (const url of trails.keys()) resolve(url, new Set([url]));
  return out;
}

export interface PageLink {
  url: string;
  breadcrumbs: string[] | undefined;
}

/**
 * The reader's URL and breadcrumbs for some readable pages of one space. Only those pages, their
 * parent pages, the index and sibling pages that influence their names, and their folders'
 * metadata are loaded.
 */
export async function describePages(
  db: AppDb,
  principal: Principal,
  scope: SearchScope,
  pages: readonly ReadablePage[],
): Promise<Map<string, PageLink>> {
  const unscoped = { ...scope, folder: undefined };
  const parents = await readablePages(db, principal, [unscoped], [
    ...new Set(pages.flatMap((page) => page.ancestors.map((ancestor) => ancestor.id))),
  ]);
  const placed = [...pages, ...parents.values()];
  const folders = new Set<string>(['']);
  const companions = new Set<string>();
  const withExtensions = (stem: string) => [`${stem}.md`, `${stem}.mdx`];
  for (const page of placed) {
    const parts = page.path.split('/');
    for (let length = 1; length < parts.length; length += 1) folders.add(parts.slice(0, length).join('/'));
    if (parts.length > 1 && /^index\.mdx?$/.test(parts[parts.length - 1])) {
      withExtensions(parts.slice(0, -1).join('/')).forEach((path) => companions.add(path));
    }
  }
  for (const folder of folders) withExtensions(folder ? `${folder}/index` : 'index').forEach((path) => companions.add(path));

  const documents = schema.documents;
  const companionRows = await db
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.spaceId, scope.space.id),
        sql`${documents.path} IN ${idList([...companions])}`,
        isNull(documents.deletedAt),
      ),
    );
  const extra = await readablePages(db, principal, [unscoped], companionRows.map((row) => row.id));
  const metaRows = await db
    .select({ folder: schema.folderMeta.folder, meta: schema.folderMeta.meta })
    .from(schema.folderMeta)
    .where(and(eq(schema.folderMeta.spaceId, scope.space.id), sql`${schema.folderMeta.folder} IN ${idList([...folders])}`));

  const all = new Map([...extra, ...placed.map((page) => [page.id, page] as const)]);
  const files: StaticSource<{ pageData: PageData & { id: string }; metaData: MetaData }>['files'] = [
    ...metaRows.map((row) => ({
      type: 'meta' as const,
      path: row.folder ? `${row.folder}/meta.json` : 'meta.json',
      data: sanitizeFolderMeta(row.meta) as MetaData,
    })),
    ...[...all.values()]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((page) => ({
        type: 'page' as const,
        path: page.path,
        data: { id: page.id, parentId: page.parentId, title: page.title },
      })),
  ];
  const source = loader({ files }, { baseUrl: `/docs/${scope.space.slug}` });
  const breadcrumbs = pageBreadcrumbs(
    source.getPageTree(),
    parentUrlsOf(source.getPages().map((page) => ({ url: page.url, ...page.data }))),
  );
  return new Map(source.getPages().map((page) => [page.data.id, { url: page.url, breadcrumbs: breadcrumbs.get(page.url) }]));
}

/** Each page's URL mapped to its parent page's URL, for pages whose parent is among `pages`. */
export function parentUrlsOf(
  pages: ReadonlyArray<{ url: string; id?: string | null; parentId?: string | null }>,
): Map<string, string> {
  const urlById = new Map(pages.flatMap((page) => (page.id ? [[page.id, page.url] as const] : [])));
  const out = new Map<string, string>();
  for (const page of pages) {
    const parent = urlById.get(page.parentId ?? '');
    if (parent) out.set(page.url, parent);
  }
  return out;
}
