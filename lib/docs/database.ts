import { randomBytes } from 'node:crypto';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import type { Principal } from '../auth/types';
import { ensureDbReady, schema, type AppDbOrTx } from '../db';
import type { SpaceRow } from '../db/schema';
import { DocsError } from '../errors';
import { PROPERTY_EDIT_SUMMARY } from './autosave';
import {
  applyView,
  compareOrderKeys,
  MAX_DATABASE_ROWS,
  MAX_DATABASE_VIEWS,
  parseDatabaseDefinition,
  parseViewConfig,
  propertyValueError,
  PROPERTY_KEY_PATTERN,
  readDatabaseDefinition,
  readViewConfig,
  ViewNameSchema,
  VIEW_TYPES,
  type DatabaseDefinition,
  type DatabaseProperty,
  type QueryRow,
  type ViewConfig,
  type ViewType,
} from './database-schema';
import { canReadPageChain, listPagePermissionsForSpace, type PagePermissionDocument } from './page-permissions';
import { spaceDocUrl } from './paths';
import {
  NOT_FOUND_MESSAGE,
  resolveAuthorizedSpaceWithRole,
  updateFrontmatter,
  type DocWriteResult,
} from './service';
import { assertNoNul } from './validate';

export interface DatabaseViewInfo {
  id: string;
  name: string;
  type: ViewType;
  config: ViewConfig;
  position: number;
  version: number;
  updatedAt: string;
}

export interface DatabaseRowInfo {
  docId: string;
  path: string;
  url: string;
  title: string;
  version: number;
  updatedAt: string;
  canEdit: boolean;
  /** Values that fit the current definition. */
  properties: Record<string, unknown>;
  /** Stored values the current definition no longer accepts, shown as they are. */
  invalid: Record<string, unknown>;
}

export interface DatabaseResult {
  database: {
    docId: string;
    path: string;
    url: string;
    title: string;
    version: number;
    canEdit: boolean;
    properties: DatabaseProperty[];
  };
  views: DatabaseViewInfo[];
  /** The saved view applied, or `null` for the default view. */
  viewId: string | null;
  /** The configuration actually applied. */
  config: ViewConfig;
  rows: DatabaseRowInfo[];
  /** Readable rows that pass the filters. Rows the reader cannot see are never counted. */
  total: number;
  truncated: boolean;
  limit: number;
}

type PageNode = PagePermissionDocument & { path: string };

interface OpenedPage {
  space: SpaceRow;
  page: PageNode & { title: string; version: number; frontmatter: Record<string, unknown> };
  structure: Map<string, PageNode>;
  allows: (document: PagePermissionDocument, action: 'read' | 'edit') => boolean;
}

function badRequest(error: unknown): DocsError {
  return new DocsError('bad_request', error instanceof Error ? error.message : String(error));
}

/**
 * Loads a page the principal can read, with the page tree needed to judge its rows. Hidden and
 * missing pages, and pages of another space, get the same 404.
 */
async function openPage(db: AppDbOrTx, principal: Principal, spaceSlug: string, documentId: string): Promise<OpenedPage> {
  assertNoNul(spaceSlug, 'Space');
  assertNoNul(documentId, 'Page ID');
  const { space, memberRole } = await resolveAuthorizedSpaceWithRole(db, principal, spaceSlug, 'read');
  const [rows, grants] = await Promise.all([
    db
      .select({
        id: schema.documents.id,
        spaceId: schema.documents.spaceId,
        parentId: schema.documents.parentId,
        accessMode: schema.documents.accessMode,
        path: schema.documents.path,
      })
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt))),
    listPagePermissionsForSpace(db, space.id),
  ]);
  const structure = new Map<string, PageNode>(rows.map((row) => [row.id, row]));
  const allows = (document: PagePermissionDocument, action: 'read' | 'edit') =>
    canReadPageChain(principal, space, memberRole, document, grants, structure, document.path, action);
  const target = structure.get(documentId);
  if (!target || !allows(target, 'read')) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  const [detail] = await db
    .select({
      title: schema.documents.title,
      version: schema.documents.version,
      frontmatter: schema.documents.frontmatter,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.id, documentId), eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)))
    .limit(1);
  if (!detail) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  return { space, page: { ...target, ...detail }, structure, allows };
}

function requireDefinition(page: OpenedPage['page']): DatabaseDefinition {
  const definition = readDatabaseDefinition(page.frontmatter);
  if (!definition) throw new DocsError('bad_request', 'This page is not a database');
  return definition;
}

/** View changes are not reviewed, so propose-only keys may not make them. */
function assertCanEditDatabase(principal: Principal, opened: OpenedPage): void {
  if (principal.kind === 'api_key' && principal.writeMode === 'propose') {
    throw new DocsError('forbidden', 'Propose-only API keys cannot change database views');
  }
  if (!opened.allows(opened.page, 'edit')) {
    throw new DocsError('forbidden', 'Changing this database needs edit access to its page');
  }
}

function toViewInfo(row: typeof schema.databaseViews.$inferSelect): DatabaseViewInfo {
  return {
    id: row.id,
    name: row.name,
    type: (VIEW_TYPES as readonly string[]).includes(row.type) ? (row.type as ViewType) : 'table',
    config: readViewConfig(row.config),
    position: row.position,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function listViews(db: AppDbOrTx, spaceId: string, documentId: string): Promise<DatabaseViewInfo[]> {
  const rows = await db
    .select()
    .from(schema.databaseViews)
    .where(and(eq(schema.databaseViews.spaceId, spaceId), eq(schema.databaseViews.documentId, documentId)))
    .orderBy(asc(schema.databaseViews.position), asc(schema.databaseViews.createdAt), asc(schema.databaseViews.id));
  return rows.map(toViewInfo);
}

function splitValues(definition: DatabaseDefinition, raw: unknown) {
  const stored = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const properties: Record<string, unknown> = {};
  const invalid: Record<string, unknown> = {};
  for (const property of definition.properties) {
    const value = stored[property.key];
    if (value === undefined || value === null) continue;
    if (propertyValueError(property, value)) invalid[property.key] = value;
    else properties[property.key] = value;
  }
  return { properties, invalid };
}

/**
 * A database page with its readable rows, filtered and sorted by a saved view or by `config`.
 * Rows are dropped for the reader before filtering, sorting and counting.
 */
export async function getDatabase(
  principal: Principal,
  spaceSlug: string,
  documentId: string,
  options: { viewId?: string; config?: unknown } = {},
): Promise<DatabaseResult> {
  const db = await ensureDbReady();
  const opened = await openPage(db, principal, spaceSlug, documentId);
  const { space, page } = opened;
  const definition = requireDefinition(page);
  const views = await listViews(db, space.id, page.id);

  if (options.viewId !== undefined) assertNoNul(options.viewId, 'View ID');
  const view = options.viewId ? views.find((item) => item.id === options.viewId) : views[0];
  if (options.viewId && !view) throw new DocsError('not_found', 'View not found');
  let config: ViewConfig = view?.config ?? {};
  if (options.config !== undefined) {
    try {
      config = parseViewConfig(options.config);
    } catch (error) {
      throw badRequest(error);
    }
  }

  const visible = new Set(
    [...opened.structure.values()]
      .filter((row) => row.parentId === page.id && opened.allows(row, 'read'))
      .map((row) => row.id),
  );
  const details =
    visible.size === 0
      ? []
      : await db
          .select({
            id: schema.documents.id,
            path: schema.documents.path,
            title: schema.documents.title,
            version: schema.documents.version,
            frontmatter: schema.documents.frontmatter,
            updatedAt: schema.documents.updatedAt,
          })
          .from(schema.documents)
          .where(
            and(
              eq(schema.documents.spaceId, space.id),
              eq(schema.documents.parentId, page.id),
              isNull(schema.documents.deletedAt),
            ),
          );

  const rows: Array<DatabaseRowInfo & QueryRow> = details
    .filter((row) => visible.has(row.id))
    .map((row) => {
      const { properties, invalid } = splitValues(definition, row.frontmatter?.properties);
      return {
        id: row.id,
        docId: row.id,
        path: row.path,
        url: spaceDocUrl(row.path, space.slug),
        title: row.title,
        version: row.version,
        updatedAt: row.updatedAt.toISOString(),
        canEdit: opened.allows(opened.structure.get(row.id)!, 'edit'),
        properties,
        invalid,
      };
    });

  const ordered = applyView(definition, rows, config);
  if (view?.type === 'board' && !config.sort?.length && ordered.length > 0) {
    const positions = await readPositions(db, space.id, view.id);
    ordered.sort((left, right) => {
      const a = positions.get(left.id);
      const b = positions.get(right.id);
      if (a === undefined || b === undefined) return a === b ? 0 : a === undefined ? 1 : -1;
      return compareOrderKeys(a, b);
    });
  }
  return {
    database: {
      docId: page.id,
      path: page.path,
      url: spaceDocUrl(page.path, space.slug),
      title: page.title,
      version: page.version,
      canEdit: opened.allows(page, 'edit'),
      properties: definition.properties,
    },
    views,
    viewId: view?.id ?? null,
    config,
    rows: ordered.slice(0, MAX_DATABASE_ROWS).map(({ id: _id, ...row }) => row),
    total: ordered.length,
    truncated: ordered.length > MAX_DATABASE_ROWS,
    limit: MAX_DATABASE_ROWS,
  };
}

function requireVersion(value: unknown): number {
  if (!Number.isSafeInteger(value)) throw new DocsError('bad_request', 'Pass the integer "expectedVersion" you read');
  return value as number;
}

/**
 * Sets a page's property definitions, which also turns a page into a database. Stored in the
 * page's frontmatter, so it gets a revision and the usual version check.
 */
export async function updateDatabaseDefinition(
  principal: Principal,
  spaceSlug: string,
  documentId: string,
  input: { properties: unknown; expectedVersion: unknown },
): Promise<DocWriteResult> {
  const expectedVersion = requireVersion(input.expectedVersion);
  let definition: DatabaseDefinition;
  try {
    definition = parseDatabaseDefinition({ properties: input.properties });
  } catch (error) {
    throw badRequest(error);
  }
  const db = await ensureDbReady();
  const { space, page } = await openPage(db, principal, spaceSlug, documentId);
  return updateFrontmatter(principal, {
    path: page.path,
    space: space.slug,
    set: { database: definition },
    expectedVersion,
    summary: '更新数据库属性',
  });
}

/**
 * Changes some property values of a row, and optionally its title. `null` clears a value.
 * Consecutive edits by the same person are folded into one revision.
 */
export async function updatePageProperties(
  principal: Principal,
  spaceSlug: string,
  documentId: string,
  input: { set?: unknown; title?: unknown; expectedVersion: unknown },
): Promise<DocWriteResult> {
  const expectedVersion = requireVersion(input.expectedVersion);
  const set = input.set ?? {};
  if (typeof set !== 'object' || set === null || Array.isArray(set)) {
    throw new DocsError('bad_request', '"set" must be an object of property values');
  }
  if (input.title !== undefined && (typeof input.title !== 'string' || !input.title.trim())) {
    throw new DocsError('bad_request', '"title" must be a non-empty string');
  }
  const changes = Object.entries(set as Record<string, unknown>);
  if (changes.length === 0 && input.title === undefined) {
    throw new DocsError('bad_request', 'Nothing to change');
  }

  const db = await ensureDbReady();
  const { space, page, structure } = await openPage(db, principal, spaceSlug, documentId);
  const parentId = structure.get(page.id)?.parentId;
  const [parent] = parentId
    ? await db
        .select({ frontmatter: schema.documents.frontmatter })
        .from(schema.documents)
        .where(and(eq(schema.documents.id, parentId), eq(schema.documents.spaceId, space.id)))
        .limit(1)
    : [];
  const definition = readDatabaseDefinition(parent?.frontmatter);
  if (!definition) throw new DocsError('bad_request', 'This page is not a row of a database');
  if (page.version !== expectedVersion) {
    throw new DocsError(
      'version_conflict',
      `Version conflict: expected v${expectedVersion}, current is v${page.version}. Read the row again before writing.`,
      { expectedVersion, currentVersion: page.version },
    );
  }

  const byKey = new Map(definition.properties.map((property) => [property.key, property]));
  const current = page.frontmatter?.properties;
  const merged: Record<string, unknown> =
    current && typeof current === 'object' && !Array.isArray(current) ? { ...(current as Record<string, unknown>) } : {};
  for (const [key, value] of changes) {
    if (!PROPERTY_KEY_PATTERN.test(key) || !byKey.has(key)) {
      throw new DocsError('invalid_content', `Property "${key}" is not a property of this database`);
    }
    if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) {
      delete merged[key];
      continue;
    }
    const problem = propertyValueError(byKey.get(key)!, value);
    if (problem) throw new DocsError('invalid_content', `Property ${problem}`);
    merged[key] = value;
  }

  const frontmatter: Record<string, unknown> = {};
  if (changes.length > 0) frontmatter.properties = Object.keys(merged).length > 0 ? merged : null;
  if (typeof input.title === 'string') frontmatter.title = input.title.trim();
  return updateFrontmatter(principal, {
    path: page.path,
    space: space.slug,
    set: frontmatter,
    expectedVersion,
    summary: PROPERTY_EDIT_SUMMARY,
    coalesce: principal.kind === 'user',
  });
}

function parseViewInput(input: { name?: unknown; type?: unknown; config?: unknown }, creating: boolean) {
  const out: { name?: string; type?: ViewType; config?: ViewConfig } = {};
  if (input.name !== undefined || creating) {
    const name = ViewNameSchema.safeParse(input.name);
    if (!name.success) throw new DocsError('bad_request', '"name" must be 1 to 60 characters without control characters');
    out.name = name.data;
  }
  if (input.type !== undefined || creating) {
    const type = input.type ?? 'table';
    if (!(VIEW_TYPES as readonly unknown[]).includes(type)) {
      throw new DocsError('bad_request', `"type" must be one of: ${VIEW_TYPES.join(', ')}`);
    }
    out.type = type as ViewType;
  }
  if (input.config !== undefined || creating) {
    try {
      out.config = parseViewConfig(input.config);
    } catch (error) {
      throw badRequest(error);
    }
  }
  return out;
}

export async function createDatabaseView(
  principal: Principal,
  spaceSlug: string,
  documentId: string,
  input: { name?: unknown; type?: unknown; config?: unknown },
): Promise<DatabaseViewInfo> {
  const values = parseViewInput(input, true);
  const db = await ensureDbReady();
  const opened = await openPage(db, principal, spaceSlug, documentId);
  requireDefinition(opened.page);
  assertCanEditDatabase(principal, opened);
  const { space, page } = opened;
  const [stats] = await db
    .select({
      count: sql<number>`count(*)::int`,
      last: sql<number>`coalesce(max(${schema.databaseViews.position}), -1)::int`,
    })
    .from(schema.databaseViews)
    .where(and(eq(schema.databaseViews.spaceId, space.id), eq(schema.databaseViews.documentId, page.id)));
  if ((stats?.count ?? 0) >= MAX_DATABASE_VIEWS) {
    throw new DocsError('bad_request', `A database may have at most ${MAX_DATABASE_VIEWS} views`);
  }
  const now = new Date();
  const [created] = await db
    .insert(schema.databaseViews)
    .values({
      id: `dbv_${randomBytes(8).toString('hex')}`,
      spaceId: space.id,
      documentId: page.id,
      name: values.name!,
      type: values.type!,
      config: values.config as Record<string, unknown>,
      position: (stats?.last ?? -1) + 1,
      createdBy: principal.kind === 'user' ? principal.userId : null,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  return toViewInfo(created);
}

async function openView(principal: Principal, spaceSlug: string, documentId: string, viewId: string) {
  assertNoNul(viewId, 'View ID');
  const db = await ensureDbReady();
  const opened = await openPage(db, principal, spaceSlug, documentId);
  const [view] = await db
    .select()
    .from(schema.databaseViews)
    .where(
      and(
        eq(schema.databaseViews.id, viewId),
        eq(schema.databaseViews.spaceId, opened.space.id),
        eq(schema.databaseViews.documentId, opened.page.id),
      ),
    )
    .limit(1);
  if (!view) throw new DocsError('not_found', 'View not found');
  assertCanEditDatabase(principal, opened);
  return { db, view, opened };
}

export async function updateDatabaseView(
  principal: Principal,
  spaceSlug: string,
  documentId: string,
  viewId: string,
  input: { name?: unknown; config?: unknown; expectedVersion: unknown },
): Promise<DatabaseViewInfo> {
  const expectedVersion = requireVersion(input.expectedVersion);
  const values = parseViewInput({ name: input.name, config: input.config }, false);
  const { db, view } = await openView(principal, spaceSlug, documentId, viewId);
  const [updated] = await db
    .update(schema.databaseViews)
    .set({
      ...(values.name !== undefined ? { name: values.name } : {}),
      ...(values.config !== undefined ? { config: values.config as Record<string, unknown> } : {}),
      version: view.version + 1,
      updatedAt: new Date(),
    })
    .where(and(eq(schema.databaseViews.id, view.id), eq(schema.databaseViews.version, expectedVersion)))
    .returning();
  if (!updated) {
    throw new DocsError('version_conflict', `View changed since you read it (now v${view.version})`, {
      expectedVersion,
      currentVersion: view.version,
    });
  }
  return toViewInfo(updated);
}

export async function deleteDatabaseView(
  principal: Principal,
  spaceSlug: string,
  documentId: string,
  viewId: string,
): Promise<{ deleted: true; id: string }> {
  const { db, view } = await openView(principal, spaceSlug, documentId, viewId);
  await db.delete(schema.databaseViews).where(eq(schema.databaseViews.id, view.id));
  return { deleted: true, id: view.id };
}

/** Order keys of a view. Callers look up only rows the reader can see. */
async function readPositions(db: AppDbOrTx, spaceId: string, viewId: string): Promise<Map<string, string>> {
  const rows = await db
    .select({ documentId: schema.databaseViewPositions.documentId, position: schema.databaseViewPositions.position })
    .from(schema.databaseViewPositions)
    .where(and(eq(schema.databaseViewPositions.spaceId, spaceId), eq(schema.databaseViewPositions.viewId, viewId)));
  return new Map(rows.map((row) => [row.documentId, row.position]));
}

/**
 * Saves where a card sits in a board view. `order` is the column as the mover sees it after the
 * move, `docId` is the moved card. Only the moved card gets a new key when its neighbors already
 * have keys in that order; otherwise the listed cards get fresh keys. Changing the card's value
 * is a separate row write with its own permission and version check.
 */
export async function moveDatabaseRow(
  principal: Principal,
  spaceSlug: string,
  documentId: string,
  viewId: string,
  input: { docId: unknown; order: unknown },
): Promise<{ moved: string; updated: number }> {
  const order = input.order;
  if (
    !Array.isArray(order) ||
    order.length === 0 ||
    order.length > MAX_DATABASE_ROWS ||
    !order.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 200)
  ) {
    throw new DocsError('bad_request', `"order" must be a list of 1 to ${MAX_DATABASE_ROWS} row IDs`);
  }
  const ids = order as string[];
  if (new Set(ids).size !== ids.length) throw new DocsError('bad_request', '"order" must not repeat a row');
  if (typeof input.docId !== 'string' || !ids.includes(input.docId)) {
    throw new DocsError('bad_request', '"docId" must be one of the rows in "order"');
  }
  const moved = input.docId;
  for (const id of ids) assertNoNul(id, 'Row ID');

  const { db, view, opened } = await openView(principal, spaceSlug, documentId, viewId);
  if (view.type !== 'board') throw new DocsError('bad_request', 'Only board views keep a manual order');
  for (const id of ids) {
    const row = opened.structure.get(id);
    if (!row || row.parentId !== opened.page.id || !opened.allows(row, 'read')) {
      throw new DocsError('not_found', 'Row not found');
    }
  }

  const positions = await readPositions(db, opened.space.id, view.id);
  const others = ids.filter((id) => id !== moved).map((id) => positions.get(id));
  const keep = others.every(
    (key, index) => key !== undefined && (index === 0 || compareOrderKeys(others[index - 1]!, key) < 0),
  );
  const at = ids.indexOf(moved);
  const keys = new Map<string, string>();
  if (keep) {
    const before = at > 0 ? positions.get(ids[at - 1]!)! : null;
    const after = at < ids.length - 1 ? positions.get(ids[at + 1]!)! : null;
    keys.set(moved, generateKeyBetween(before, after));
  } else {
    generateNKeysBetween(null, null, ids.length).forEach((key, index) => keys.set(ids[index]!, key));
  }

  const now = new Date();
  await db
    .insert(schema.databaseViewPositions)
    .values(
      [...keys].map(([id, position]) => ({
        viewId: view.id,
        spaceId: opened.space.id,
        documentId: id,
        position,
        updatedAt: now,
      })),
    )
    .onConflictDoUpdate({
      target: [schema.databaseViewPositions.viewId, schema.databaseViewPositions.documentId],
      set: { position: sql`excluded.position`, updatedAt: now },
    });
  return { moved, updated: keys.size };
}
