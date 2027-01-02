import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { parseDocument, stringify } from 'yaml';
import {
  canAccessFolderInSpace,
  canReadSpaceWithRole,
  canWriteSpaceWithRole,
  effectiveSpaceRole,
  hasScope,
  intersectSpaceKeyScopes,
  isPathAllowedInSpace,
  isValidSpaceRole,
  type ActorInfo,
  type ApiKeyPrincipal,
  type Principal,
  type Scope,
  type SpaceRole,
  type SpaceVisibility,
  type UserPrincipal,
} from '../auth/types';
import {
  DEFAULT_SPACE_ID,
  DEFAULT_SPACE_SLUG,
  ensureDbReady,
  schema,
  type AppDbOrTx,
  type AppTx,
} from '../db';
import type { DocumentRow, FolderMetaRow, SpaceRow } from '../db/schema';
import { DocsError } from '../errors';
import { createProposal } from '../proposals/service';
import { linkProposalAssetsTx, promoteOwnPendingAssetsTx } from '../assets/pending';
import { notifyProposalChange } from '../collab/events';
import {
  dispatchQueuedWebhookEvents,
  enqueueWebhookEventsTx,
  type QueuedWebhookEvents,
  type SpaceWebhookEventPayload,
} from '../webhooks/dispatcher';
import { registerStarterDocsBootstrap } from './bootstrap';
import { sanitizeFolderMeta, validateFolderMeta } from './meta-schema';
import {
  hasRepeatedSpacePrefix,
  normalizeDocPath,
  normalizeSpaceSlug,
  redirectSlug,
  resolveSpaceDocTarget,
  resolveSpaceFolderTarget,
  slugifyTitle,
  spaceDocUrl,
  toSegments,
} from './paths';
import { recordRedirectsTx, releaseRedirectsTx } from './redirects';
import { flushRealtimePages, realtimePagesChanged, withRealtimeWrite } from '../realtime/hooks';

registerStarterDocsBootstrap();
import {
  hashContent,
  insertRevisionTx,
  newDocId,
  rowToActor,
  rowToRevision,
  rowToRevisionMeta,
  type Revision,
  type RevisionMeta,
} from './revisions';
import { findSection, listSections, patchSectionBody, type PatchMode } from './sections';
import { contentSignature } from './signature';
import { visibleSpaceTotals } from './space-totals';
import { assertNoNul, firstSubheading, splitFrontmatter, validateDocument } from './validate';
import {
  assertPageAccess,
  canReadPage,
  canReadPageChain,
  listPagePermissionsForSpace,
} from './page-permissions';
import { findWiderAccessReasonsTx } from './move-access';
import {
  AUTOSAVE_SUMMARY,
  autosaveWebhookDueAt,
  findAutosaveRunTx,
  mergeAutosaveRevisionTx,
} from './autosave';
import { assertRowPropertiesTx } from './database-rows';
import { attachToDirectoryPagesTx } from './directory-pages';
import { directWriteAllowedTx, type DirectWriteTarget } from './direct-write';

export const NOT_FOUND_MESSAGE = 'Document or space not found';

const formatOf = (docPath: string): 'md' | 'mdx' => (docPath.endsWith('.md') ? 'md' : 'mdx');

/** Version notes are read by people in the history list, so they say what happened in plain words. */
function sectionSummary(title: string, mode: PatchMode | undefined): string {
  if (mode === 'append') return `在「${title}」末尾追加内容`;
  if (mode === 'prepend') return `在「${title}」开头插入内容`;
  return `改写「${title}」一节`;
}

const PROPERTY_NAMES: Record<string, string> = { title: '标题', description: '描述', icon: '图标' };

function propertiesSummary(keys: readonly string[]): string {
  return `修改页面属性：${keys.map((key) => PROPERTY_NAMES[key] ?? key).join('、')}`;
}

/** A document path without its `.md` / `.mdx` extension. */
function pageStem(docPath: string): string {
  return docPath.replace(/\.mdx?$/i, '');
}

function isIndexPage(docPath: string): boolean {
  return path.posix.basename(pageStem(docPath)).toLowerCase() === 'index';
}

/** The directory represented by a page, treating `dir/index.mdx` as `dir`. */
function pageDirectory(docPath: string): string {
  const stem = docPath.replace(/\.mdx?$/i, '');
  return path.posix.basename(stem).toLowerCase() === 'index' ? path.posix.dirname(stem).replace(/^\.\/?$/, '') : stem;
}

function targetParentDirectory(docPath: string): string {
  const stem = docPath.replace(/\.mdx?$/i, '');
  return path.posix.dirname(stem).replace(/^\.\/?$/, '');
}

const firstHeadingOf = (source: string): string | undefined => firstSubheading(splitFrontmatter(source).body);

function getPgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth++) {
    const err = current as { code?: unknown; cause?: unknown };
    if (typeof err.code === 'string' && err.code.length > 0) return err.code;
    current = err.cause;
  }
  return undefined;
}

function isUniqueViolation(error: unknown): boolean {
  return getPgErrorCode(error) === '23505';
}

function isDeadlockError(error: unknown): boolean {
  return getPgErrorCode(error) === '40P01';
}

/**
 * Enforces cross-table lock ordering (`spaces` FOR NO KEY UPDATE -> child tables) so document
 * mutations never deadlock on lock upgrades when `bumpSpaceStatsTx` updates `spaces.version`,
 * and remain strictly ordered against `deleteSpace` (FOR UPDATE) and `updateSpace` (FOR NO KEY UPDATE).
 */
export async function lockSpaceForWriteTx(tx: AppTx, spaceId: string): Promise<void> {
  const [row] = await tx
    .select({ id: schema.spaces.id })
    .from(schema.spaces)
    .where(eq(schema.spaces.id, spaceId))
    .for('no key update')
    .limit(1);
  if (!row) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
}

async function runWriteTx<T>(
  db: AppDbOrTx,
  spaceId: string,
  fn: (tx: AppTx) => Promise<T>,
): Promise<T> {
  let result: T;
  try {
    result = await db.transaction(async (tx) => {
      await lockSpaceForWriteTx(tx, spaceId);
      return fn(tx);
    });
  } catch (error) {
    if (error instanceof DocsError) throw error;
    if (isDeadlockError(error)) {
      throw new DocsError('version_conflict', 'Concurrent modification conflict; please retry');
    }
    throw error;
  }
  realtimePagesChanged(spaceId);
  return result;
}

/** A page a write is aimed at, as the caller named it. */
interface RoomTarget {
  path: string;
  space?: string;
}

/**
 * Which of the pages with a live realtime room a write lands on, so those rooms save first. Only
 * called while some page has a room. `wholeSpace` takes every room in the targets' spaces, for
 * writes that can also rewrite other pages (moves, batches, imports). Nothing here authorizes:
 * saving a room early is harmless, and the write itself checks access as before.
 */
async function roomPagesAt(
  principal: Principal,
  live: readonly string[],
  targets: readonly RoomTarget[],
  wholeSpace = false,
): Promise<string[]> {
  const db = await ensureDbReady();
  const visible = await listVisibleSpaceSlugs(principal, db);
  const wanted = new Map<string, Set<string>>();
  for (const target of targets) {
    try {
      const parsed = resolveSpaceDocTarget(target.path, visible, target.space);
      const paths = wanted.get(parsed.spaceSlug) ?? new Set<string>();
      paths.add(parsed.path.toLowerCase());
      wanted.set(parsed.spaceSlug, paths);
    } catch {
      /* A path the write will refuse anyway. */
    }
  }
  if (wanted.size === 0) return [];
  const rows = await db
    .select({ id: schema.documents.id, path: schema.documents.path, space: schema.spaces.slug })
    .from(schema.documents)
    .innerJoin(schema.spaces, eq(schema.spaces.id, schema.documents.spaceId))
    .where(and(inArray(schema.documents.id, [...live]), isNull(schema.documents.deletedAt)));
  return rows
    .filter((row) => {
      const paths = wanted.get(row.space);
      return paths !== undefined && (wholeSpace || paths.has(row.path.toLowerCase()));
    })
    .map((row) => row.id);
}

export interface SpaceCallbackOptions {
  onAuthorizedSpace?: (spaceId: string) => void;
}

export interface WriteOptions extends SpaceCallbackOptions {
  viaMcp?: boolean;
}

/** How a realtime room save is attributed. Passed only by lib/realtime/rooms.ts. */
export interface RoomSaveOptions {
  /** User IDs who changed the content since the room last saved. */
  participants: string[];
  /** The version the room's current generation saved last; its revision is folded into this save. */
  runVersion?: number;
}

export interface ReplaceOptions extends WriteOptions {
  room?: RoomSaveOptions;
}

/**
 * Fetches the live `space_members.role` for `(spaceId, userId)`, or `null` if not an explicit member.
 */
export async function getMemberRole(
  db: AppDbOrTx,
  spaceId: string,
  userId: string,
): Promise<SpaceRole | null> {
  const [row] = await db
    .select({ role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(and(eq(schema.spaceMembers.spaceId, spaceId), eq(schema.spaceMembers.userId, userId)))
    .limit(1);
  return row && isValidSpaceRole(row.role) ? row.role : null;
}

/**
 * Fetches all live `space_members` roles for `userId` in a single query.
 */
export async function getMemberRolesForUser(
  db: AppDbOrTx,
  userId: string,
): Promise<Map<string, SpaceRole>> {
  const rows = await db
    .select({ spaceId: schema.spaceMembers.spaceId, role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(eq(schema.spaceMembers.userId, userId));
  const map = new Map<string, SpaceRole>();
  for (const row of rows) {
    if (isValidSpaceRole(row.role)) {
      map.set(row.spaceId, row.role);
    }
  }
  return map;
}

/**
 * Fetches the live `space_members.role` for `principal` in `spaceId`.
 * For API keys, this checks the key creator's live membership role.
 */
export async function getPrincipalMemberRole(
  db: AppDbOrTx,
  principal: Principal,
  spaceId: string,
): Promise<SpaceRole | null> {
  if (principal.kind === 'anonymous') return null;
  return getMemberRole(db, spaceId, principal.userId);
}

/**
 * Checks whether a space is visible to `principal` (independent of fine-grained write scopes).
 * Returning `false` MUST yield uniform 404 (`not_found`) so private or out-of-scope spaces never leak.
 */
export function isSpaceVisibleToPrincipal(
  principal: Principal,
  space: { id: string; visibility: SpaceVisibility },
  memberRole: SpaceRole | null,
): boolean {
  if (principal.kind === 'anonymous') {
    return space.visibility === 'public';
  }
  if (principal.kind === 'user') {
    if (space.visibility === 'public' || space.visibility === 'internal') return true;
    return effectiveSpaceRole(principal.role, memberRole) !== null;
  }
  // api_key: space must be explicitly in spaceIds AND creator must have visibility access
  if (!principal.spaceIds.includes(space.id)) return false;
  if (space.visibility === 'public' || space.visibility === 'internal') return true;
  return effectiveSpaceRole(principal.userRole, memberRole) !== null;
}

export async function listKnownSpaceSlugs(db?: AppDbOrTx): Promise<string[]> {
  const activeDb = db ?? (await ensureDbReady());
  const rows = await activeDb
    .select({ slug: schema.spaces.slug })
    .from(schema.spaces)
    .orderBy(asc(schema.spaces.slug));
  const slugs = rows.map((row) => row.slug);
  if (!slugs.includes(DEFAULT_SPACE_SLUG)) slugs.unshift(DEFAULT_SPACE_SLUG);
  return slugs;
}

export async function listVisibleSpaceSlugs(
  principal: Principal,
  db?: AppDbOrTx,
): Promise<string[]> {
  const activeDb = db ?? (await ensureDbReady());
  const [rows, memberRoles] = await Promise.all([
    activeDb
      .select({
        id: schema.spaces.id,
        slug: schema.spaces.slug,
        visibility: schema.spaces.visibility,
      })
      .from(schema.spaces)
      .orderBy(asc(schema.spaces.slug)),
    principal.kind === 'anonymous'
      ? Promise.resolve(new Map<string, SpaceRole>())
      : getMemberRolesForUser(activeDb, principal.userId),
  ]);
  return rows
    .filter((row) => isSpaceVisibleToPrincipal(principal, row, memberRoles.get(row.id) ?? null))
    .map((row) => row.slug);
}

export async function listVisibleSpaces(principal: Principal, db?: AppDbOrTx): Promise<SpaceRow[]> {
  const activeDb = db ?? (await ensureDbReady());
  const [rows, memberRoles] = await Promise.all([
    activeDb.select().from(schema.spaces).orderBy(asc(schema.spaces.slug)),
    principal.kind === 'anonymous'
      ? Promise.resolve(new Map<string, SpaceRole>())
      : getMemberRolesForUser(activeDb, principal.userId),
  ]);
  const visible = rows.filter((space) =>
    canReadSpaceWithRole(principal, space, memberRoles.get(space.id) ?? null),
  );
  visible.sort((a, b) => {
    if (a.slug === DEFAULT_SPACE_SLUG) return -1;
    if (b.slug === DEFAULT_SPACE_SLUG) return 1;
    return a.slug.localeCompare(b.slug);
  });
  return visible;
}

export interface AuthorizedSpaceResult {
  space: SpaceRow;
  memberRole: SpaceRole | null;
  effectiveRole: SpaceRole | null;
}

export async function resolveAuthorizedSpaceWithRole(
  db: AppDbOrTx,
  principal: Principal,
  spaceSlug: string,
  scope: Scope,
  options?: WriteOptions,
): Promise<AuthorizedSpaceResult> {
  const slug = normalizeSpaceSlug(spaceSlug);
  const [space] = await db
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.slug, slug))
    .limit(1);
  if (!space) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
  const memberRole = await getPrincipalMemberRole(db, principal, space.id);
  if (!isSpaceVisibleToPrincipal(principal, space, memberRole)) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }

  const viaMcp = options?.viaMcp === true;
  if (scope === 'read') {
    if (!canReadSpaceWithRole(principal, space, memberRole)) {
      throw new DocsError('forbidden', 'This key lacks the "read" scope', { requiredScope: 'read' });
    }
  } else if (!canWriteSpaceWithRole(principal, space, scope, memberRole, viaMcp)) {
    if (
      !space.allowMcpWrite &&
      principal.kind === 'api_key' &&
      intersectSpaceKeyScopes(principal, { ...space, allowMcpWrite: true }, memberRole, false).includes(scope)
    ) {
      throw new DocsError('forbidden', 'API key write operations are disabled for this space', {
        requiredScope: scope,
        allowMcpWrite: false,
      });
    }
    if (viaMcp && !space.allowMcpWrite && canWriteSpaceWithRole(principal, space, scope, memberRole, false)) {
      throw new DocsError('forbidden', 'MCP write operations are disabled for this space', {
        requiredScope: scope,
        allowMcpWrite: false,
      });
    }
    throw new DocsError('forbidden', `This principal lacks the "${scope}" scope`, { requiredScope: scope });
  }

  const effectiveRole =
    principal.kind === 'anonymous'
      ? null
      : effectiveSpaceRole(
          principal.kind === 'user' ? principal.role : principal.userRole,
          memberRole,
        );

  return { space, memberRole, effectiveRole };
}

export async function resolveAuthorizedSpace(
  db: AppDbOrTx,
  principal: Principal,
  spaceSlug: string,
  scope: Scope,
  options?: WriteOptions,
): Promise<SpaceRow> {
  const { space } = await resolveAuthorizedSpaceWithRole(db, principal, spaceSlug, scope, options);
  return space;
}

function assertWithinSpacePrefixes(
  space: { id: string; slug: string },
  actualPath: string,
  principal: Principal,
) {
  if (!isPathAllowedInSpace(principal, space.id, actualPath)) {
    throw new DocsError(
      'forbidden',
      `Path is outside the allowed prefixes of this key: ${space.slug}/${actualPath}`,
    );
  }
}

async function isExistingTopLevelFolderInSpace(
  db: AppDbOrTx,
  spaceId: string,
  firstSegment: string,
): Promise<boolean> {
  const [docMatch] = await db
    .select({ id: schema.documents.id })
    .from(schema.documents)
    .where(
      and(
        eq(schema.documents.spaceId, spaceId),
        isNull(schema.documents.deletedAt),
        sql`position('/' in ${schema.documents.path}) > 0`,
        sql`split_part(lower(${schema.documents.path}), '/', 1) = lower(${firstSegment})`,
      ),
    )
    .limit(1);
  if (docMatch) return true;

  const [metaMatch] = await db
    .select({ folder: schema.folderMeta.folder })
    .from(schema.folderMeta)
    .where(
      and(
        eq(schema.folderMeta.spaceId, spaceId),
        sql`lower(${schema.folderMeta.folder}) = lower(${firstSegment})`,
      ),
    )
    .limit(1);
  return Boolean(metaMatch);
}

async function isExistingMainTopLevelFolder(db: AppDbOrTx, firstSegment: string): Promise<boolean> {
  return isExistingTopLevelFolderInSpace(db, DEFAULT_SPACE_ID, firstSegment);
}

async function assertNoDuplicateSpacePrefix(
  db: AppDbOrTx,
  principal: Principal,
  space: { id: string; slug: string },
  cleanPath: string,
  explicitSpaceSlug: string | undefined,
  viaMcp: boolean | undefined,
): Promise<void> {
  if (!explicitSpaceSlug?.trim()) return;
  if (viaMcp !== true && principal.kind !== 'api_key') return;
  if (!hasRepeatedSpacePrefix(cleanPath, space.slug)) return;
  if (await isExistingTopLevelFolderInSpace(db, space.id, space.slug)) return;
  throw new DocsError(
    'bad_request',
    `When "space" ("${space.slug}") is explicitly specified, "path" ("${cleanPath}") must be relative to that space without repeating the "${space.slug}/" prefix`,
  );
}

async function authorizeDoc(
  db: AppDbOrTx,
  principal: Principal,
  scope: Scope,
  input: string,
  options?: WriteOptions & {
    spaceSlug?: string;
    requireExistingMainFolder?: boolean;
    rejectDuplicateSpacePrefix?: boolean;
  },
) {
  const visibleSpaces = await listVisibleSpaceSlugs(principal, db);
  const parsed = resolveSpaceDocTarget(input, visibleSpaces, options?.spaceSlug);

  if (scope !== 'read' && !parsed.matchedSpace) {
    if (principal.kind === 'api_key' && principal.spaceIds.length > 1) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    if (options?.requireExistingMainFolder && parsed.hasSlash && parsed.firstSegment) {
      if (!visibleSpaces.includes(DEFAULT_SPACE_SLUG)) {
        throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      }
      if (!(await isExistingMainTopLevelFolder(db, parsed.firstSegment))) {
        throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      }
    }
  }

  const space = await resolveAuthorizedSpace(db, principal, parsed.spaceSlug, scope, options);
  assertWithinSpacePrefixes(space, parsed.path, principal);
  if (options?.rejectDuplicateSpacePrefix) {
    await assertNoDuplicateSpacePrefix(
      db,
      principal,
      space,
      parsed.path,
      options.spaceSlug,
      options.viaMcp,
    );
  }
  options?.onAuthorizedSpace?.(space.id);
  return { space, docPath: parsed.path };
}

async function authorizeFolder(
  db: AppDbOrTx,
  principal: Principal,
  scope: Scope,
  input: string,
  explicitSpaceSlug?: string,
  options?: WriteOptions,
) {
  const visibleSpaces = await listVisibleSpaceSlugs(principal, db);
  const parsed = resolveSpaceFolderTarget(input, visibleSpaces, explicitSpaceSlug);

  if (scope !== 'read' && !parsed.matchedSpace) {
    if (principal.kind === 'api_key' && principal.spaceIds.length > 1) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    if (parsed.firstSegment) {
      if (!visibleSpaces.includes(DEFAULT_SPACE_SLUG)) {
        throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      }
      if (!(await isExistingMainTopLevelFolder(db, parsed.firstSegment))) {
        throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      }
    }
  }

  const space = await resolveAuthorizedSpace(db, principal, parsed.spaceSlug, scope, options);
  if (scope !== 'read') {
    assertWithinSpacePrefixes(space, parsed.folder, principal);
  }
  options?.onAuthorizedSpace?.(space.id);
  return { space, folder: parsed.folder };
}

function buildOutline(source: string, docPath: string): { id: string; title: string; depth: number }[] {
  const { body } = splitFrontmatter(source);
  try {
    return listSections(body, formatOf(docPath)).map(({ id, title, depth }) => ({ id, title, depth }));
  } catch {
    return [];
  }
}

function checkVersion(
  principal: Principal,
  expected: number | undefined,
  actual: number,
  docPath: string,
  source?: string,
  required = false,
) {
  if (expected === undefined) {
    if (!required) return;
    throw new DocsError('bad_request', `${docPath} requires an integer expectedVersion`);
  }
  if (expected === actual) return;
  const outline =
    source !== undefined && hasScope(principal, 'read')
      ? buildOutline(source, docPath)
      : undefined;
  throw new DocsError(
    'version_conflict',
    `Version conflict on ${docPath}: expected v${expected}, current is v${actual}. Read the document again before writing.`,
    {
      expectedVersion: expected,
      currentVersion: actual,
      ...(outline !== undefined ? { outline } : {}),
    },
  );
}

export async function assertStemFreeTx(
  tx: AppDbOrTx,
  spaceId: string,
  docPath: string,
  excludeDocId?: string,
) {
  const stem = docPath.replace(/\.mdx?$/i, '').toLowerCase();
  const mdPath = `${stem}.md`;
  const mdxPath = `${stem}.mdx`;
  const conditions = [
    eq(schema.documents.spaceId, spaceId),
    isNull(schema.documents.deletedAt),
    sql`lower(${schema.documents.path}) IN (${mdPath}, ${mdxPath})`,
  ];
  if (excludeDocId) {
    conditions.push(ne(schema.documents.id, excludeDocId));
  }
  const existing = await tx
    .select({ id: schema.documents.id })
    .from(schema.documents)
    .where(and(...conditions))
    .limit(1);
  if (existing.length > 0) {
    throw new DocsError('already_exists', `A document already exists at ${docPath}`);
  }
}

export async function bumpSpaceStatsTx(tx: AppTx, spaceId: string, now: Date): Promise<number> {
  const [updatedSpace] = await tx
    .update(schema.spaces)
    .set({
      version: sql`${schema.spaces.version} + 1`,
      updatedAt: now,
    })
    .where(eq(schema.spaces.id, spaceId))
    .returning({ version: schema.spaces.version });

  const spaceVersion = updatedSpace?.version ?? 1;

  const liveDocs = await tx
    .select({
      path: schema.documents.path,
      version: schema.documents.version,
      title: schema.documents.title,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, spaceId), isNull(schema.documents.deletedAt)));

  const [revCountRow] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.revisions)
    .where(eq(schema.revisions.spaceId, spaceId));

  const sig = contentSignature(liveDocs);
  const revisionCount = revCountRow?.count ?? 0;

  await tx
    .insert(schema.spaceStats)
    .values({
      spaceId,
      version: spaceVersion,
      docCount: liveDocs.length,
      revisionCount,
      mcpCallCount: 0,
      contentSignature: sig,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: schema.spaceStats.spaceId,
      set: {
        version: spaceVersion,
        docCount: liveDocs.length,
        revisionCount,
        contentSignature: sig,
        updatedAt: now,
      },
    });

  return spaceVersion;
}

const folderLockKey = (spaceId: string, folder: string) => `${spaceId}\0${folder}`;

function ancestorEntriesForDoc(docPath: string): Array<{ folder: string; childName: string }> {
  const segments = docPath.replace(/\.mdx?$/i, '').split('/');
  const entries: Array<{ folder: string; childName: string }> = [];
  for (let depth = 0; depth < segments.length; depth++) {
    entries.push({
      folder: segments.slice(0, depth).join('/'),
      childName: segments[depth],
    });
  }
  return entries;
}

/**
 * Locks a set of `(spaceId, folder)` rows in strict deterministic lexicographical order
 * so concurrent `moveDoc` / `createDoc` / `reorderTree` transactions cannot deadlock.
 */
async function lockFolderMetaRowsTx(
  tx: AppTx,
  targets: Array<{ spaceId: string; folder: string }>,
): Promise<Map<string, FolderMetaRow>> {
  const unique = new Map<string, { spaceId: string; folder: string }>();
  for (const target of targets) {
    unique.set(folderLockKey(target.spaceId, target.folder), target);
  }
  const sorted = [...unique.values()].sort((a, b) =>
    folderLockKey(a.spaceId, a.folder).localeCompare(folderLockKey(b.spaceId, b.folder)),
  );
  const locked = new Map<string, FolderMetaRow>();
  for (const target of sorted) {
    const [row] = await tx
      .select()
      .from(schema.folderMeta)
      .where(and(eq(schema.folderMeta.spaceId, target.spaceId), eq(schema.folderMeta.folder, target.folder)))
      .for('update')
      .limit(1);
    if (row) locked.set(folderLockKey(target.spaceId, target.folder), row);
  }
  return locked;
}

/**
 * Fumadocs leaves a page out of the tree when its folder's `meta.json` lists `pages`
 * without it and without `"..."` / `"z...a"`. Appends new/moved names inside the same transaction.
 */
export async function ensureListedTx(
  tx: AppTx,
  spaceId: string,
  docPath: string,
  now: Date,
  prelocked?: Map<string, FolderMetaRow>,
) {
  const entries = ancestorEntriesForDoc(docPath).sort((a, b) => a.folder.localeCompare(b.folder));
  const locked =
    prelocked ??
    (await lockFolderMetaRowsTx(
      tx,
      entries.map((entry) => ({ spaceId, folder: entry.folder })),
    ));

  for (const { folder, childName } of entries) {
    const key = folderLockKey(spaceId, folder);
    const row = locked.get(key);
    if (!row) continue;
    const baseMeta = sanitizeFolderMeta(row.meta);
    const pages = baseMeta.pages;
    if (!Array.isArray(pages) || pages.some((page) => page === childName || page === '...' || page === 'z...a')) {
      continue;
    }
    const nextMeta = validateFolderMeta({ ...baseMeta, pages: [...pages, childName] });
    const nextVersion = row.version + 1;
    const [updated] = await tx
      .update(schema.folderMeta)
      .set({ meta: nextMeta, version: nextVersion, updatedAt: now })
      .where(and(eq(schema.folderMeta.spaceId, spaceId), eq(schema.folderMeta.folder, folder)))
      .returning();
    if (updated) locked.set(key, updated);
  }
}

async function folderStillHasChildTx(
  tx: AppTx,
  spaceId: string,
  folder: string,
  childName: string,
): Promise<boolean> {
  const prefix = folder ? `${folder}/` : '';
  const rows = await tx
    .select({ path: schema.documents.path })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, spaceId), isNull(schema.documents.deletedAt)));
  for (const row of rows) {
    if (prefix && !row.path.startsWith(prefix)) continue;
    const rest = prefix ? row.path.slice(prefix.length) : row.path;
    const slash = rest.indexOf('/');
    const directName = slash === -1 ? rest.replace(/\.mdx?$/i, '') : rest.slice(0, slash);
    if (directName === childName) return true;
  }
  return false;
}

async function removeFromFolderMetaTx(
  tx: AppTx,
  spaceId: string,
  docPath: string,
  now: Date,
  prelocked?: Map<string, FolderMetaRow>,
) {
  const rawDir = path.posix.dirname(docPath);
  const folder = rawDir === '.' ? '' : rawDir;
  const childName = path.posix.basename(docPath).replace(/\.mdx?$/i, '');
  const key = folderLockKey(spaceId, folder);
  const locked = prelocked ?? (await lockFolderMetaRowsTx(tx, [{ spaceId, folder }]));
  const row = locked.get(key);
  if (!row) return;
  const baseMeta = sanitizeFolderMeta(row.meta);
  if (!Array.isArray(baseMeta.pages)) return;
  if (!baseMeta.pages.includes(childName)) return;
  if (await folderStillHasChildTx(tx, spaceId, folder, childName)) return;

  const nextPages = baseMeta.pages.filter((entry) => entry !== childName);
  const nextMeta = validateFolderMeta({ ...baseMeta, pages: nextPages });
  const nextVersion = row.version + 1;
  const [updated] = await tx
    .update(schema.folderMeta)
    .set({ meta: nextMeta, version: nextVersion, updatedAt: now })
    .where(and(eq(schema.folderMeta.spaceId, spaceId), eq(schema.folderMeta.folder, folder)))
    .returning();
  if (updated) locked.set(key, updated);
}

/** Where a page appears in the tree: `dir/x.mdx` is `x` in `dir`, `dir/index.mdx` is `dir`'s name in its parent. */
function listedLocation(docPath: string): { folder: string; name: string } | null {
  const directory = isIndexPage(docPath) ? pageDirectory(docPath) : pageStem(docPath);
  if (!directory) return null;
  const rawFolder = path.posix.dirname(directory);
  return { folder: rawFolder === '.' ? '' : rawFolder, name: path.posix.basename(directory) };
}

const isRestMarker = (entry: string) => entry === '...' || entry === 'z...a';

/**
 * The `pages` list of `folder` with every rest marker expanded into explicit names, in the order
 * Fumadocs shows them, so one entry can be placed relative to another. A marker is kept after
 * its expansion so pages added later still appear. A list without a marker stays without one.
 */
export function materializeFolderPages(
  pages: readonly string[] | undefined,
  folder: string,
  docPaths: Iterable<string>,
  metaFolders: ReadonlySet<string>,
): string[] {
  const prefix = folder ? `${folder}/` : '';
  const files = new Map<string, string>();
  const directories = new Map<string, { path: string; onlyIndex: boolean; hasIndex: boolean }>();
  for (const docPath of docPaths) {
    if (prefix && !docPath.startsWith(prefix)) continue;
    const rest = docPath.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash === -1) {
      const name = pageStem(rest);
      if (name && name.toLowerCase() !== 'index') files.set(name, docPath);
      continue;
    }
    const name = rest.slice(0, slash);
    const directory = directories.get(name) ?? { path: `${prefix}${name}`, onlyIndex: true, hasIndex: false };
    const inner = rest.slice(slash + 1);
    if (!isIndexPage(inner) || inner.includes('/')) directory.onlyIndex = false;
    else directory.hasIndex = true;
    directories.set(name, directory);
  }
  const entries = new Map<string, { key: string; folder: boolean }>();
  for (const [name, directory] of directories) {
    entries.set(name, {
      key: directory.path,
      folder: !(directory.onlyIndex && !metaFolders.has(directory.path)),
    });
  }
  // `x.mdx` next to a directory `x/` without a home page is a page with subpages: it sorts as a page.
  for (const [name, filePath] of files) {
    if (!directories.get(name)?.hasIndex) entries.set(name, { key: filePath, folder: false });
  }

  const base = pages ?? ['...'];
  const listed = new Set<string>();
  for (const entry of base) {
    if (isRestMarker(entry)) continue;
    listed.add(entry.startsWith('!') ? entry.slice(1) : entry);
  }
  const result: string[] = [];
  const expanded = new Set<string>();
  for (const entry of base) {
    if (!isRestMarker(entry)) {
      result.push(entry);
      continue;
    }
    const factor = entry === 'z...a' ? -1 : 1;
    const remaining = [...entries]
      .filter(([name]) => !listed.has(name) && !expanded.has(name))
      .sort(
        ([, a], [, b]) => factor * (Number(a.folder) - Number(b.folder) || a.key.localeCompare(b.key)),
      )
      .map(([name]) => name);
    for (const name of remaining) expanded.add(name);
    result.push(...remaining, entry);
  }
  return result;
}

/**
 * Places `name` right before or after `anchor` in the `pages` of `folder`, inside the caller's
 * transaction. `docPaths` are the live page paths after any move in the same transaction.
 */
async function placeInFolderMetaTx(
  tx: AppTx,
  spaceId: string,
  input: {
    folder: string;
    name: string;
    anchor: string;
    side: 'before' | 'after';
    docPaths: readonly string[];
  },
  now: Date,
): Promise<void> {
  const metaRows = await tx
    .select()
    .from(schema.folderMeta)
    .where(eq(schema.folderMeta.spaceId, spaceId));
  const metaFolders = new Set(metaRows.map((row) => row.folder));
  const [existing] = await tx
    .select()
    .from(schema.folderMeta)
    .where(and(eq(schema.folderMeta.spaceId, spaceId), eq(schema.folderMeta.folder, input.folder)))
    .for('update')
    .limit(1);
  const baseMeta = existing ? sanitizeFolderMeta(existing.meta) : {};
  const pages = materializeFolderPages(
    Array.isArray(baseMeta.pages) ? baseMeta.pages : undefined,
    input.folder,
    input.docPaths,
    metaFolders,
  ).filter((entry) => entry !== input.name);
  const anchorIndex = pages.indexOf(input.anchor);
  if (anchorIndex === -1) {
    throw new DocsError('bad_request', 'The position page is not listed in this folder');
  }
  pages.splice(input.side === 'before' ? anchorIndex : anchorIndex + 1, 0, input.name);
  const nextMeta = validateFolderMeta({ ...baseMeta, pages });

  if (existing) {
    const updated = await tx
      .update(schema.folderMeta)
      .set({ meta: nextMeta, version: existing.version + 1, updatedAt: now })
      .where(
        and(
          eq(schema.folderMeta.spaceId, spaceId),
          eq(schema.folderMeta.folder, input.folder),
          eq(schema.folderMeta.version, existing.version),
        ),
      )
      .returning({ version: schema.folderMeta.version });
    if (updated.length === 0) {
      throw new DocsError('version_conflict', 'Concurrent modification conflict; please retry');
    }
    return;
  }
  try {
    await tx.insert(schema.folderMeta).values({
      spaceId,
      folder: input.folder,
      meta: nextMeta,
      version: 1,
      updatedAt: now,
    });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new DocsError('version_conflict', 'Concurrent modification conflict; please retry');
    }
    throw error;
  }
}

export interface WriteResult {
  path: string;
  url: string;
  version: number;
  docId: string;
  proposed?: boolean;
  proposalId?: string;
  status?: 'pending';
  baseVersion?: number | null;
  space?: string;
}

export interface ProposedWriteResult {
  proposed: true;
  proposalId: string;
  status: 'pending';
  baseVersion: number | null;
  path: string;
  space: string;
}

export type DocWriteResult = WriteResult;

export function isProposedWriteResult(
  result: WriteResult,
): result is WriteResult & ProposedWriteResult {
  return result.proposed === true;
}

function asProposedWriteResult(payload: ProposedWriteResult): WriteResult {
  return payload as unknown as WriteResult;
}

function isProposeOnlyApiKey(principal: Principal): principal is ApiKeyPrincipal {
  return principal.kind === 'api_key' && principal.writeMode === 'propose';
}

function assertNotProposeOnlyKey(principal: Principal): void {
  if (isProposeOnlyApiKey(principal)) {
    throw new DocsError(
      'forbidden',
      'Propose-only API keys cannot perform structural or destructive writes',
    );
  }
}

/** A proposal-mode write whose allowlist entry stopped applying before the write could commit. */
class DirectWriteLapsed extends Error {}

/**
 * Runs a write that may go direct through the allowlist. When the entry lapses between the first
 * check and the write transaction, the same call runs again and files a proposal instead.
 */
async function withDirectWriteFallback<T>(run: (allowDirect: boolean) => Promise<T>): Promise<T> {
  try {
    return await run(true);
  } catch (error) {
    if (error instanceof DirectWriteLapsed) return run(false);
    throw error;
  }
}

/** First look, outside any transaction: may this proposal-mode write go direct? Every target must be covered. */
async function mayWriteDirectly(
  db: AppDbOrTx,
  principal: ApiKeyPrincipal,
  target: (DirectWriteTarget & { spaceId: string }) | ReadonlyArray<DirectWriteTarget & { spaceId: string }>,
  viaMcp: boolean | undefined,
  allowDirect: boolean,
): Promise<boolean> {
  const targets = Array.isArray(target) ? target : [target];
  return allowDirect && directWriteAllowedTx(db, principal, targets, { viaMcp, lock: false });
}

/** The deciding check, inside the write transaction and after the space lock. */
async function assertDirectWriteStillAllowedTx(
  tx: AppTx,
  principal: Principal,
  target: (DirectWriteTarget & { spaceId: string }) | ReadonlyArray<DirectWriteTarget & { spaceId: string }>,
  viaMcp: boolean | undefined,
): Promise<void> {
  if (!isProposeOnlyApiKey(principal)) return;
  const targets = Array.isArray(target) ? target : [target];
  if (!(await directWriteAllowedTx(tx, principal, targets, { viaMcp, lock: true }))) {
    throw new DirectWriteLapsed();
  }
}

/** Publishes the proposal-mode writer's own unreviewed files that a direct write uses. */
async function promoteDirectWriteAssetsTx(
  tx: AppTx,
  principal: Principal,
  space: { id: string; slug: string },
  content: string,
  documentId: string,
): Promise<void> {
  if (!isProposeOnlyApiKey(principal)) return;
  await promoteOwnPendingAssetsTx(tx, { spaceId: space.id, spaceSlug: space.slug, principal, content, documentId });
}

export interface DocSummary {
  path: string;
  url: string;
  title: string;
  description?: string;
  /** first heading of the body (populated when content is loaded) */
  heading?: string;
  version: number;
  docId: string;
  parentId?: string | null;
  /** Whether the requesting principal may edit this page and its inherited ACL chain. */
  canEdit?: boolean;
  canManage?: boolean;
  updatedAt: string;
  lastActor: ActorInfo;
  lastAction: string;
  spaceSlug: string;
}

export interface DocContent extends DocSummary {
  content: string;
}

export interface SpaceStatsSnapshot {
  spaceId: string;
  spaceSlug: string;
  spaceVersion: number;
  signature: string;
  docCount: number;
  revisions: number;
  calls: number;
  docs: DocSummary[];
}

interface SummaryRow {
  id: string;
  parentId: string | null;
  accessMode: 'inherit' | 'restricted';
  path: string;
  title: string;
  description: string;
  version: number;
  updatedByType: DocumentRow['updatedByType'];
  updatedById: string | null;
  updatedByName: string;
  updatedAt: Date;
  lastAction: string | null;
}

function toDocSummary(row: SummaryRow, spaceSlug: string, heading?: string): DocSummary {
  return {
    path: row.path,
    url: spaceDocUrl(row.path, spaceSlug),
    title: row.title || path.posix.basename(row.path).replace(/\.mdx?$/i, ''),
    ...(row.description ? { description: row.description } : {}),
    ...(heading ? { heading } : {}),
    version: row.version,
    docId: row.id,
    parentId: row.parentId,
    updatedAt: row.updatedAt.toISOString(),
    lastActor: rowToActor(row.updatedByType, row.updatedById, row.updatedByName),
    lastAction: row.lastAction ?? 'create',
    spaceSlug,
  };
}

/**
 * Lists metadata summaries for live documents in a space (NEVER selects `documents.content`).
 */
export async function summaries(
  principal: Principal,
  folder = '',
  spaceSlug?: string,
): Promise<DocSummary[]> {
  const db = await ensureDbReady();
  const { space, folder: wanted } = await authorizeFolder(
    db,
    principal,
    'read',
    folder,
    spaceSlug,
  );

  const rows = await db
    .select({
      id: schema.documents.id,
      parentId: schema.documents.parentId,
      accessMode: schema.documents.accessMode,
      path: schema.documents.path,
      title: schema.documents.title,
      description: schema.documents.description,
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
    .orderBy(asc(schema.documents.path));

  const permissionMap = await listPagePermissionsForSpace(db, space.id);
  const memberRole = await getPrincipalMemberRole(db, principal, space.id);
  const documentsById = new Map(rows.map((row) => [row.id, { id: row.id, spaceId: space.id, parentId: row.parentId, accessMode: row.accessMode, path: row.path }]));
  return rows
    .filter(
      (row) =>
        isPathAllowedInSpace(principal, space.id, row.path) &&
        (!wanted || row.path.startsWith(`${wanted}/`)) &&
        canReadPageChain(
          principal,
          space,
          memberRole,
          documentsById.get(row.id)!,
          permissionMap,
          documentsById,
          row.path,
        ),
    )
    .map((row) => toDocSummary(row, space.slug));
}

/**
 * Fast metadata-only space stats for `/api/stats` (never scans `documents.content`).
 */
export async function getSpaceStats(
  principal: Principal,
  spaceSlug: string = DEFAULT_SPACE_SLUG,
): Promise<SpaceStatsSnapshot> {
  const db = await ensureDbReady();
  const space = await resolveAuthorizedSpace(db, principal, spaceSlug, 'read');

  const [statsRow] = await db
    .select()
    .from(schema.spaceStats)
    .where(eq(schema.spaceStats.spaceId, space.id))
    .limit(1);

  const docs = await summaries(principal, '', space.slug);
  const visible = await visibleSpaceTotals(db, principal, space.id, async () => docs);
  if (visible) {
    return {
      spaceId: space.id,
      spaceSlug: space.slug,
      spaceVersion: visible.version,
      signature: visible.signature,
      docCount: visible.docCount,
      revisions: visible.revisions,
      calls: visible.calls,
      docs,
    };
  }

  return {
    spaceId: space.id,
    spaceSlug: space.slug,
    spaceVersion: statsRow?.version ?? space.version,
    signature: statsRow?.contentSignature || contentSignature(docs),
    docCount: docs.length,
    revisions: statsRow?.revisionCount ?? 0,
    calls: statsRow?.mcpCallCount ?? 0,
    docs,
  };
}

export async function readDoc(
  principal: Principal,
  input: string,
  spaceSlug?: string,
  options?: SpaceCallbackOptions,
): Promise<DocContent> {
  const db = await ensureDbReady();
  const { space, docPath } = await authorizeDoc(db, principal, 'read', input, {
    spaceSlug,
    onAuthorizedSpace: options?.onAuthorizedSpace,
  });

  const [row] = await db
    .select({
      id: schema.documents.id,
      parentId: schema.documents.parentId,
      accessMode: schema.documents.accessMode,
      path: schema.documents.path,
      title: schema.documents.title,
      description: schema.documents.description,
      content: schema.documents.content,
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
    .where(
      and(
        eq(schema.documents.spaceId, space.id),
        sql`lower(${schema.documents.path}) = lower(${docPath})`,
        isNull(schema.documents.deletedAt),
      ),
    )
    .limit(1);

  if (!row) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
  assertWithinSpacePrefixes(space, row.path, principal);
  await assertPageAccess(
    db,
    principal,
    space,
    await getPrincipalMemberRole(db, principal, space.id),
    { id: row.id, spaceId: space.id, accessMode: row.accessMode },
    'read',
    row.path,
  );

  return {
    ...toDocSummary(row, space.slug, firstHeadingOf(row.content)),
    content: row.content,
  };
}

export async function getOutline(
  principal: Principal,
  input: string,
  spaceSlug?: string,
  options?: SpaceCallbackOptions,
) {
  const doc = await readDoc(principal, input, spaceSlug, options);
  const { body } = splitFrontmatter(doc.content);
  const sections = listSections(body, formatOf(doc.path));
  return {
    path: doc.path,
    title: doc.title,
    version: doc.version,
    outline: sections.map(({ id, title, depth }) => ({ id, title, depth })),
  };
}

export async function readSection(
  principal: Principal,
  input: string,
  heading: string,
  spaceSlug?: string,
  options?: SpaceCallbackOptions,
) {
  assertNoNul(heading, 'Heading');
  const doc = await readDoc(principal, input, spaceSlug, options);
  const { body } = splitFrontmatter(doc.content);
  const section = findSection(listSections(body, formatOf(doc.path)), heading);
  return {
    path: doc.path,
    version: doc.version,
    heading: section.title,
    id: section.id,
    depth: section.depth,
    content: body.slice(section.contentStart, section.end).trim(),
  };
}

export interface CreateInput {
  /** Omit to let the server build one from the title and parent page. */
  path?: string;
  space?: string;
  /** Stable parent page ID for Notion-style nested pages. */
  parentId?: string;
  title?: string;
  description?: string;
  /** Markdown body, or a full file starting with frontmatter */
  content: string;
  viaMcp?: boolean;
}

export type CreateResult = WriteResult & {
  title: string;
  /** True when the server chose `path` because the caller did not pass one. */
  generatedPath: boolean;
};

/** The space of a path-less create: explicit, else the parent page's, else the default space. */
async function createTargetSpaceSlug(
  db: AppDbOrTx,
  principal: Principal,
  space: string | undefined,
  parentId: string | null,
): Promise<string> {
  if (space?.trim()) return space;
  if (parentId) {
    const [parent] = await db
      .select({ slug: schema.spaces.slug })
      .from(schema.documents)
      .innerJoin(schema.spaces, eq(schema.documents.spaceId, schema.spaces.id))
      .where(and(eq(schema.documents.id, parentId), isNull(schema.documents.deletedAt)))
      .limit(1);
    if (!parent) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    return parent.slug;
  }
  if (principal.kind === 'api_key' && principal.spaceIds.length > 1) {
    throw new DocsError('bad_request', 'Pass "space" or "parentId" when "path" is omitted');
  }
  return DEFAULT_SPACE_SLUG;
}

/**
 * A free `.mdx` path in the parent page's directory, built from the title. URLs used by live pages,
 * folders, recoverable deleted pages and old-link redirects are all treated as taken.
 */
async function generateDocPath(
  db: AppDbOrTx,
  space: { id: string; slug: string },
  parentPath: string | null,
  title: string,
): Promise<string> {
  const directory = parentPath ? pageDirectory(parentPath) : '';
  const documents = await db
    .select({ path: schema.documents.path, deletedAt: schema.documents.deletedAt })
    .from(schema.documents)
    .where(eq(schema.documents.spaceId, space.id));
  const redirects = await db
    .select({ fromSlug: schema.documentRedirects.fromSlug })
    .from(schema.documentRedirects)
    .where(eq(schema.documentRedirects.spaceId, space.id));
  const taken = new Set(redirects.map((row) => row.fromSlug));
  // A root page named after the space would be mistaken for the "<space>/" prefix.
  if (!directory) taken.add(space.slug.toLowerCase());
  for (const document of documents) {
    taken.add(redirectSlug(document.path));
    if (document.deletedAt) continue;
    const folders = document.path.toLowerCase().split('/').slice(0, -1);
    for (let depth = 1; depth <= folders.length; depth++) taken.add(folders.slice(0, depth).join('/'));
  }

  // The first page of an empty space becomes its home page, so /docs/<space> resolves.
  if (!parentPath && documents.every((document) => document.deletedAt) && !taken.has('')) {
    return 'index.mdx';
  }

  const stem = slugifyTitle(title);
  for (let attempt = 1; attempt <= documents.length + redirects.length + 2; attempt++) {
    const name = `${attempt === 1 ? stem : `${stem}-${attempt}`}.mdx`;
    const candidate = directory ? `${directory}/${name}` : name;
    if (!taken.has(redirectSlug(candidate))) return normalizeDocPath(candidate);
  }
  throw new DocsError('already_exists', 'Could not find a free path for this title; pass "path"');
}

/**
 * The page named after the directory of `docPath` (`guides.mdx` for `guides/x.mdx`), if the caller
 * may edit it. The edit check walks the whole parent chain, including API key path prefixes, so a
 * page is never attached where its creator could not read it back.
 */
async function findDirectoryPageId(
  db: AppDbOrTx,
  principal: Principal,
  space: SpaceRow,
  docPath: string,
): Promise<string | null> {
  const directory = targetParentDirectory(docPath).toLowerCase();
  if (!directory || isIndexPage(docPath)) return null;
  const [page] = await db
    .select({ id: schema.documents.id, spaceId: schema.documents.spaceId, accessMode: schema.documents.accessMode, path: schema.documents.path })
    .from(schema.documents)
    .where(
      and(
        eq(schema.documents.spaceId, space.id),
        isNull(schema.documents.deletedAt),
        sql`lower(${schema.documents.path}) IN (${`${directory}.md`}, ${`${directory}.mdx`})`,
      ),
    )
    .limit(1);
  if (!page) return null;
  const memberRole = await getPrincipalMemberRole(db, principal, space.id);
  try {
    await assertPageAccess(db, principal, space, memberRole, page, 'edit', page.path);
  } catch (error) {
    if (error instanceof DocsError && error.code === 'not_found') return null;
    throw error;
  }
  return page.id;
}

export async function createDoc(
  principal: UserPrincipal,
  input: CreateInput,
  options?: WriteOptions,
): Promise<CreateResult>;
export async function createDoc(
  principal: Principal,
  input: CreateInput,
  options?: WriteOptions,
): Promise<CreateResult>;
export async function createDoc(
  principal: Principal,
  input: CreateInput,
  options?: WriteOptions,
): Promise<CreateResult> {
  return withDirectWriteFallback((allowDirect) => createDocNow(principal, input, options, allowDirect));
}

async function createDocNow(
  principal: Principal,
  input: CreateInput,
  options: WriteOptions | undefined,
  allowDirect: boolean,
): Promise<CreateResult> {
  assertNoNul(input.path, 'Document path');
  assertNoNul(input.space, 'Space');
  assertNoNul(input.title, 'Title');
  assertNoNul(input.description, 'Description');
  assertNoNul(input.content, 'Document content');

  const generatedPath = input.path === undefined;
  const parentId = input.parentId?.trim() || null;
  if (parentId) assertNoNul(parentId, 'Parent page ID');
  const hasFrontmatter = input.content.startsWith('---');
  if (generatedPath && !hasFrontmatter && !input.title?.trim()) {
    throw new DocsError('bad_request', 'Pass "title" when "path" is omitted');
  }

  const db = await ensureDbReady();
  const viaMcp = options?.viaMcp ?? input.viaMcp;
  let space: SpaceRow;
  let requestedPath = '';
  if (input.path === undefined) {
    const spaceSlug = await createTargetSpaceSlug(db, principal, input.space, parentId);
    space = await resolveAuthorizedSpace(db, principal, spaceSlug, 'write', { viaMcp });
    options?.onAuthorizedSpace?.(space.id);
  } else {
    const authorized = await authorizeDoc(db, principal, 'write', input.path, {
      spaceSlug: input.space,
      viaMcp,
      requireExistingMainFolder: true,
      rejectDuplicateSpacePrefix: true,
      onAuthorizedSpace: options?.onAuthorizedSpace,
    });
    space = authorized.space;
    requestedPath = authorized.docPath;
  }
  const pageMemberRole = await getPrincipalMemberRole(db, principal, space.id);
  let parentPath: string | null = null;
  let parentTarget: (DirectWriteTarget & { spaceId: string }) | null = null;
  if (parentId) {
    const [parent] = await db
      .select({ id: schema.documents.id, spaceId: schema.documents.spaceId, accessMode: schema.documents.accessMode, path: schema.documents.path })
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.id, parentId),
          eq(schema.documents.spaceId, space.id),
          isNull(schema.documents.deletedAt),
        ),
      )
      .limit(1);
    if (!parent) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    await assertPageAccess(db, principal, space, pageMemberRole, parent, 'edit', parent.path);
    parentPath = parent.path;
    parentTarget = { spaceId: space.id, documentId: parent.id, path: parent.path };
  }
  const source = hasFrontmatter
    ? input.content
    : `---\n${stringify({ title: input.title, ...(input.description ? { description: input.description } : {}) })}---\n\n${input.content.trim()}\n`;
  const { data: fm } = validateDocument(source, generatedPath ? 'mdx' : formatOf(requestedPath));
  if (generatedPath && input.title?.trim() && input.title.trim() !== fm.title.trim()) {
    throw new DocsError('bad_request', '"title" differs from the frontmatter title; pass one of them');
  }
  const description = typeof fm.description === 'string' ? fm.description : '';
  const contentHash = hashContent(source);

  if (
    isProposeOnlyApiKey(principal) &&
    !(await mayWriteDirectly(
      db,
      principal,
      [
        {
          spaceId: space.id,
          documentId: null,
          path: generatedPath ? await generateDocPath(db, space, parentPath, fm.title) : requestedPath,
        },
        ...(parentTarget ? [parentTarget] : []),
      ],
      viaMcp,
      allowDirect,
    ))
  ) {
    if (parentId) {
      throw new DocsError('bad_request', 'Propose-mode API keys cannot create child pages yet');
    }
    const docPath = generatedPath
      ? await generateDocPath(db, space, null, fm.title)
      : requestedPath;
    assertWithinSpacePrefixes(space, docPath, principal);
    await assertStemFreeTx(db, space.id, docPath);
    const proposal = await createProposal(principal, {
      spaceSlug: space.slug,
      documentId: null,
      path: docPath,
      title: fm.title,
      action: 'create',
      baseVersion: null,
      proposedContent: source,
      summary: '新建页面',
    });
    return {
      ...asProposedWriteResult({
        proposed: true,
        proposalId: proposal.id,
        status: 'pending',
        baseVersion: null,
        path: proposal.path,
        space: space.slug,
      }),
      title: fm.title,
      generatedPath,
    };
  }

  let queued: QueuedWebhookEvents | undefined;
  const created = await runWriteTx(db, space.id, async (tx) => {
    const now = new Date();
    let lockedParentPath = parentPath;
    let lockedParentTarget: (DirectWriteTarget & { spaceId: string }) | null = null;
    if (parentId) {
      const [parent] = await tx
        .select({ id: schema.documents.id, spaceId: schema.documents.spaceId, accessMode: schema.documents.accessMode, path: schema.documents.path })
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.id, parentId),
            eq(schema.documents.spaceId, space.id),
            isNull(schema.documents.deletedAt),
          ),
        )
        .limit(1);
      if (!parent) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      const memberRole = await getPrincipalMemberRole(tx, principal, space.id);
      await assertPageAccess(tx, principal, space, memberRole, parent, 'edit', parent.path);
      lockedParentPath = parent.path;
      lockedParentTarget = { spaceId: space.id, documentId: parent.id, path: parent.path };
    }
    const docPath = generatedPath
      ? await generateDocPath(tx, space, lockedParentPath, fm.title)
      : requestedPath;
    assertWithinSpacePrefixes(space, docPath, principal);
    await assertDirectWriteStillAllowedTx(
      tx,
      principal,
      [{ spaceId: space.id, documentId: null, path: docPath }, ...(lockedParentTarget ? [lockedParentTarget] : [])],
      viaMcp,
    );
    await assertStemFreeTx(tx, space.id, docPath);
    const storedParentId =
      parentId ?? (generatedPath ? null : await findDirectoryPageId(tx, principal, space, docPath));
    await assertRowPropertiesTx(tx, space.id, storedParentId, null, fm);

    const stem = docPath.replace(/\.mdx?$/i, '').toLowerCase();
    const mdPath = `${stem}.md`;
    const mdxPath = `${stem}.mdx`;

    const [docMaxRow] = await tx
      .select({ maxVer: sql<number>`coalesce(max(${schema.documents.version}), 0)::int` })
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          sql`lower(${schema.documents.path}) IN (${mdPath}, ${mdxPath})`,
        ),
      );

    const [revMaxRow] = await tx
      .select({ maxVer: sql<number>`coalesce(max(${schema.revisions.version}), 0)::int` })
      .from(schema.revisions)
      .where(
        and(
          eq(schema.revisions.spaceId, space.id),
          sql`lower(${schema.revisions.path}) IN (${mdPath}, ${mdxPath})`,
        ),
      );

    const maxHistoricalVersion = Math.max(docMaxRow?.maxVer ?? 0, revMaxRow?.maxVer ?? 0);
    const startVersion = maxHistoricalVersion > 0 ? maxHistoricalVersion + 1 : 1;

    const docId = newDocId();
    try {
      await tx.insert(schema.documents).values({
        id: docId,
        spaceId: space.id,
        parentId: storedParentId,
        path: docPath,
        title: fm.title,
        description,
        content: source,
        frontmatter: fm,
        contentHash,
        version: startVersion,
        updatedByType: principal.actor.type,
        updatedById: principal.actor.id,
        updatedByName: principal.actor.name,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DocsError('already_exists', `A document already exists at ${docPath}`);
      }
      throw error;
    }

    await insertRevisionTx(tx, {
      spaceId: space.id,
      documentId: docId,
      path: docPath,
      title: fm.title,
      description,
      content: source,
      frontmatter: fm,
      contentHash,
      version: startVersion,
      action: 'create',
      summary: '新建页面',
      actor: principal.actor,
      createdAt: now,
    });

    await ensureListedTx(tx, space.id, docPath, now);
    await promoteDirectWriteAssetsTx(tx, principal, space, source, docId);
    await releaseRedirectsTx(tx, space.id, [docPath]);
    await bumpSpaceStatsTx(tx, space.id, now);

    queued = await enqueueWebhookEventsTx(tx, [{
      spaceId: space.id,
      spaceSlug: space.slug,
      event: 'doc.created',
      actor: principal.actor,
      data: { path: docPath, title: fm.title, version: startVersion },
    }]);

    return {
      path: docPath,
      url: spaceDocUrl(docPath, space.slug),
      version: startVersion,
      docId,
      title: fm.title,
      generatedPath,
    };
  });

  void dispatchQueuedWebhookEvents(queued);

  return created;
}

export interface PatchInput {
  path: string;
  space?: string;
  heading: string;
  content: string;
  mode?: PatchMode;
  expectedVersion: number;
  viaMcp?: boolean;
}

export async function patchSection(
  principal: UserPrincipal,
  input: PatchInput,
  options?: WriteOptions,
): Promise<WriteResult>;
export async function patchSection(
  principal: Principal,
  input: PatchInput,
  options?: WriteOptions,
): Promise<DocWriteResult>;
export async function patchSection(
  principal: Principal,
  input: PatchInput,
  options?: WriteOptions,
): Promise<DocWriteResult> {
  return withRealtimeWrite(
    (live) => roomPagesAt(principal, live, [input]),
    () => withDirectWriteFallback((allowDirect) => patchSectionNow(principal, input, options, allowDirect)),
  );
}

async function patchSectionNow(
  principal: Principal,
  input: PatchInput,
  options: WriteOptions | undefined,
  allowDirect: boolean,
): Promise<DocWriteResult> {
  if (!Number.isSafeInteger(input.expectedVersion)) {
    throw new DocsError('bad_request', 'patch_section requires an integer expectedVersion');
  }
  assertNoNul(input.space, 'Space');
  assertNoNul(input.heading, 'Heading');
  assertNoNul(input.content, 'Section content');

  const db = await ensureDbReady();
  const viaMcp = options?.viaMcp ?? input.viaMcp;
  const { space, docPath } = await authorizeDoc(db, principal, 'write', input.path, {
    spaceSlug: input.space,
    viaMcp,
    onAuthorizedSpace: options?.onAuthorizedSpace,
  });
  const pageMemberRole = await getPrincipalMemberRole(db, principal, space.id);

  let proposeRow: DocumentRow | undefined;
  if (isProposeOnlyApiKey(principal)) {
    [proposeRow] = await db
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          sql`lower(${schema.documents.path}) = lower(${docPath})`,
          isNull(schema.documents.deletedAt),
        ),
      )
      .limit(1);
  }
  if (
    isProposeOnlyApiKey(principal) &&
    !(proposeRow &&
      (await mayWriteDirectly(db, principal, { spaceId: space.id, documentId: proposeRow.id, path: proposeRow.path }, viaMcp, allowDirect)))
  ) {
    const row = proposeRow;

    if (!row) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    assertWithinSpacePrefixes(space, row.path, principal);
    await assertPageAccess(db, principal, space, pageMemberRole, row, 'edit', row.path);
    checkVersion(principal, input.expectedVersion, row.version, row.path, row.content);

    const { body } = splitFrontmatter(row.content);
    const format = formatOf(row.path);
    const sections = listSections(body, format);
    const section = findSection(sections, input.heading);
    const nextBody = patchSectionBody(body, section, input.content, input.mode ?? 'replace');
    const next = row.content.slice(0, row.content.length - body.length) + nextBody;
    const { data: fm } = validateDocument(next, format);

    const following = sections
      .filter((other) => other.start >= section.end)
      .map((other) => other.title);
    const remaining = listSections(nextBody, format).map((other) => other.title);
    const tail = remaining.slice(remaining.length - following.length);
    if (following.length > 0 && following.some((title, index) => tail[index] !== title)) {
      throw new DocsError(
        'invalid_content',
        'The new content would swallow the following sections, check for an unclosed code fence or comment',
      );
    }

    const proposal = await createProposal(principal, {
      spaceSlug: space.slug,
      documentId: row.id,
      path: row.path,
      title: fm.title,
      targetHeading: section.title,
      action: 'patch_section',
      baseVersion: row.version,
      proposedContent: next,
      summary: sectionSummary(section.title, input.mode),
    });

    return asProposedWriteResult({
      proposed: true,
      proposalId: proposal.id,
      status: 'pending',
      baseVersion: row.version,
      path: proposal.path,
      space: space.slug,
    });
  }

  let queued: QueuedWebhookEvents | undefined;
  const patched = await runWriteTx(db, space.id, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          sql`lower(${schema.documents.path}) = lower(${docPath})`,
          isNull(schema.documents.deletedAt),
        ),
      )
      .for('update')
      .limit(1);

    if (!row) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    assertWithinSpacePrefixes(space, row.path, principal);
    await assertPageAccess(tx, principal, space, pageMemberRole, row, 'edit', row.path);
    await assertDirectWriteStillAllowedTx(tx, principal, { spaceId: space.id, documentId: row.id, path: row.path }, viaMcp);

    checkVersion(principal, input.expectedVersion, row.version, row.path, row.content);

    const { body } = splitFrontmatter(row.content);
    const format = formatOf(row.path);
    const sections = listSections(body, format);
    const section = findSection(sections, input.heading);
    const nextBody = patchSectionBody(body, section, input.content, input.mode ?? 'replace');
    const next = row.content.slice(0, row.content.length - body.length) + nextBody;
    const { data: fm } = validateDocument(next, format);

    const following = sections.filter((other) => other.start >= section.end).map((other) => other.title);
    const remaining = listSections(nextBody, format).map((other) => other.title);
    const tail = remaining.slice(remaining.length - following.length);
    if (following.length > 0 && following.some((title, index) => tail[index] !== title)) {
      throw new DocsError(
        'invalid_content',
        'The new content would swallow the following sections, check for an unclosed code fence or comment',
      );
    }

    const now = new Date();
    const nextVersion = row.version + 1;
    const description = typeof fm.description === 'string' ? fm.description : '';
    const contentHash = hashContent(next);

    const updated = await tx
      .update(schema.documents)
      .set({
        title: fm.title,
        description,
        content: next,
        frontmatter: fm,
        contentHash,
        version: nextVersion,
        updatedByType: principal.actor.type,
        updatedById: principal.actor.id,
        updatedByName: principal.actor.name,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.documents.id, row.id),
          eq(schema.documents.version, row.version),
          isNull(schema.documents.deletedAt),
        ),
      )
      .returning({ id: schema.documents.id });

    if (updated.length === 0) {
      checkVersion(principal, input.expectedVersion, row.version + 1, row.path, row.content);
    }

    await insertRevisionTx(tx, {
      spaceId: space.id,
      documentId: row.id,
      path: row.path,
      title: fm.title,
      description,
      content: next,
      frontmatter: fm,
      contentHash,
      version: nextVersion,
      action: 'patch_section',
      summary: sectionSummary(section.title, input.mode),
      actor: principal.actor,
      createdAt: now,
    });

    await promoteDirectWriteAssetsTx(tx, principal, space, next, row.id);
    await bumpSpaceStatsTx(tx, space.id, now);

    queued = await enqueueWebhookEventsTx(tx, [{
      spaceId: space.id,
      spaceSlug: space.slug,
      event: 'doc.updated',
      actor: principal.actor,
      data: { path: row.path, title: fm.title, version: nextVersion },
    }]);

    return {
      result: {
        path: row.path,
        url: spaceDocUrl(row.path, space.slug),
        version: nextVersion,
        docId: row.id,
      },
    };
  });

  void dispatchQueuedWebhookEvents(queued);

  return patched.result;
}

export async function replaceDoc(
  principal: UserPrincipal,
  input: {
    path: string;
    space?: string;
    content: string;
    expectedVersion: number;
    summary?: string;
    viaMcp?: boolean;
    editor?: 'blocks';
    /** A web editor autosave: folds into the author's open autosave revision when it can. */
    autosave?: boolean;
  },
  options?: ReplaceOptions,
): Promise<WriteResult>;
export async function replaceDoc(
  principal: Principal,
  input: {
    path: string;
    space?: string;
    content: string;
    expectedVersion: number;
    summary?: string;
    viaMcp?: boolean;
    editor?: 'blocks';
    autosave?: boolean;
  },
  options?: ReplaceOptions,
): Promise<DocWriteResult>;
export async function replaceDoc(
  principal: Principal,
  input: {
    path: string;
    space?: string;
    content: string;
    expectedVersion: number;
    summary?: string;
    viaMcp?: boolean;
    editor?: 'blocks';
    autosave?: boolean;
  },
  options?: ReplaceOptions,
): Promise<DocWriteResult> {
  /* A room's own save already holds its lock; everything else is an external write. */
  if (options?.room) return replaceDocNow(principal, input, options, false);
  return withRealtimeWrite(
    (live) => roomPagesAt(principal, live, [input]),
    () => withDirectWriteFallback((allowDirect) => replaceDocNow(principal, input, options, allowDirect)),
  );
}

async function replaceDocNow(
  principal: Principal,
  input: {
    path: string;
    space?: string;
    content: string;
    expectedVersion: number;
    summary?: string;
    viaMcp?: boolean;
    editor?: 'blocks';
    autosave?: boolean;
  },
  options: ReplaceOptions | undefined,
  allowDirect: boolean,
): Promise<DocWriteResult> {
  if (!Number.isSafeInteger(input.expectedVersion)) {
    throw new DocsError('bad_request', 'replace_doc requires an integer expectedVersion');
  }
  if (input.autosave && principal.kind !== 'user') {
    throw new DocsError('bad_request', 'Autosave is only available to signed-in editor sessions');
  }
  assertNoNul(input.space, 'Space');
  assertNoNul(input.content, 'Document content');
  assertNoNul(input.summary, 'Summary');

  const db = await ensureDbReady();
  const viaMcp = options?.viaMcp ?? input.viaMcp;
  const { space, docPath } = await authorizeDoc(db, principal, 'write', input.path, {
    spaceSlug: input.space,
    viaMcp,
    onAuthorizedSpace: options?.onAuthorizedSpace,
  });
  const pageMemberRole = await getPrincipalMemberRole(db, principal, space.id);
  const { data: fm } = validateDocument(input.content, formatOf(docPath));
  const description = typeof fm.description === 'string' ? fm.description : '';
  const contentHash = hashContent(input.content);

  let proposeRow: DocumentRow | undefined;
  if (isProposeOnlyApiKey(principal)) {
    [proposeRow] = await db
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          sql`lower(${schema.documents.path}) = lower(${docPath})`,
          isNull(schema.documents.deletedAt),
        ),
      )
      .limit(1);
  }
  if (
    isProposeOnlyApiKey(principal) &&
    !(proposeRow &&
      (await mayWriteDirectly(db, principal, { spaceId: space.id, documentId: proposeRow.id, path: proposeRow.path }, viaMcp, allowDirect)))
  ) {
    const row = proposeRow;

    if (!row) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    assertWithinSpacePrefixes(space, row.path, principal);
    await assertPageAccess(db, principal, space, pageMemberRole, row, 'edit', row.path);
    checkVersion(principal, input.expectedVersion, row.version, row.path, row.content);
    await assertRowPropertiesTx(db, space.id, row.parentId, row.frontmatter, fm);

    const proposal = await createProposal(principal, {
      spaceSlug: space.slug,
      documentId: row.id,
      path: row.path,
      title: fm.title,
      action: 'replace',
      baseVersion: row.version,
      proposedContent: input.content,
      summary: input.summary?.slice(0, 120) || '整篇替换',
    });

    return asProposedWriteResult({
      proposed: true,
      proposalId: proposal.id,
      status: 'pending',
      baseVersion: row.version,
      path: proposal.path,
      space: space.slug,
    });
  }

  /* The block editor is loaded and run only for its own saves, outside the write transaction. */
  let checkedContent: string | undefined;
  if (input.editor === 'blocks') {
    const [row] = await db
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          sql`lower(${schema.documents.path}) = lower(${docPath})`,
          isNull(schema.documents.deletedAt),
        ),
      )
      .limit(1);
    if (!row) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    assertWithinSpacePrefixes(space, row.path, principal);
    await assertPageAccess(db, principal, space, pageMemberRole, row, 'edit', row.path);
    checkVersion(principal, input.expectedVersion, row.version, row.path, row.content);
    const { assertBlockSaveAllowed } = await import('../editor/conversion');
    await assertBlockSaveAllowed(db, {
      spaceId: space.id,
      before: row.content,
      after: input.content,
      format: formatOf(row.path),
    });
    checkedContent = row.content;
  }

  let queued: QueuedWebhookEvents | undefined;
  const replaced = await runWriteTx(db, space.id, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          sql`lower(${schema.documents.path}) = lower(${docPath})`,
          isNull(schema.documents.deletedAt),
        ),
      )
      .for('update')
      .limit(1);

    if (!row) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    assertWithinSpacePrefixes(space, row.path, principal);
    await assertPageAccess(tx, principal, space, pageMemberRole, row, 'edit', row.path);
    await assertDirectWriteStillAllowedTx(tx, principal, { spaceId: space.id, documentId: row.id, path: row.path }, viaMcp);
    checkVersion(principal, input.expectedVersion, row.version, row.path, row.content);
    await assertRowPropertiesTx(tx, space.id, row.parentId, row.frontmatter, fm);
    const now = new Date();
    const room = options?.room;
    const run = input.autosave
      ? await findAutosaveRunTx(tx, {
          row,
          actor: principal.actor,
          blockSaved: checkedContent !== undefined,
          now,
          roomVersion: room?.runVersion,
        })
      : undefined;
    if (checkedContent !== undefined) {
      const { recordBlockSaveTx } = await import('../editor/conversion');
      await recordBlockSaveTx(tx, { principal, row, checked: checkedContent, merge: run !== undefined });
    }

    const nextVersion = row.version + 1;

    const updated = await tx
      .update(schema.documents)
      .set({
        title: fm.title,
        description,
        content: input.content,
        frontmatter: fm,
        contentHash,
        version: nextVersion,
        updatedByType: principal.actor.type,
        updatedById: principal.actor.id,
        updatedByName: principal.actor.name,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.documents.id, row.id),
          eq(schema.documents.version, row.version),
          isNull(schema.documents.deletedAt),
        ),
      )
      .returning();

    if (updated.length === 0) {
      checkVersion(principal, input.expectedVersion, row.version + 1, row.path, row.content);
    }

    const saved = updated[0];
    if (run) {
      await mergeAutosaveRevisionTx(
        tx,
        run,
        {
          version: nextVersion,
          title: fm.title,
          description,
          content: input.content,
          frontmatter: fm,
          contentHash,
        },
        room && { actor: principal.actor, participants: room.participants },
      );
    } else {
      await insertRevisionTx(tx, {
        spaceId: space.id,
        documentId: saved.id,
        path: saved.path,
        title: fm.title,
        description,
        content: input.content,
        frontmatter: fm,
        contentHash,
        version: nextVersion,
        action: 'replace',
        summary: input.autosave ? AUTOSAVE_SUMMARY : input.summary?.slice(0, 120) || '整篇替换',
        actor: principal.actor,
        blockSaved: checkedContent !== undefined,
        participants: room?.participants,
        createdAt: now,
      });
    }

    await promoteDirectWriteAssetsTx(tx, principal, space, input.content, saved.id);
    await bumpSpaceStatsTx(tx, space.id, now);

    queued = await enqueueWebhookEventsTx(
      tx,
      [{
        spaceId: space.id,
        spaceSlug: space.slug,
        event: 'doc.updated',
        actor: principal.actor,
        data: { path: saved.path, title: fm.title, version: nextVersion },
      }],
      input.autosave
        ? {
            holdUntil: autosaveWebhookDueAt(run?.createdAt ?? now, now),
            merge: run !== undefined,
            anyActor: room !== undefined,
          }
        : undefined,
    );

    return {
      path: saved.path,
      url: spaceDocUrl(saved.path, space.slug),
      version: nextVersion,
      docId: saved.id,
    };
  });

  void dispatchQueuedWebhookEvents(queued);

  return replaced;
}

export interface UpdateFrontmatterInput {
  path: string;
  space?: string;
  set: Record<string, unknown>;
  expectedVersion?: number;
  viaMcp?: boolean;
  /** Revision summary. Defaults to the list of changed keys. */
  summary?: string;
  /**
   * Folds this edit into the page's latest revision when it is a property edit by the same
   * signed-in user within the autosave window. Used by the database table.
   */
  coalesce?: boolean;
}

export async function updateFrontmatter(
  principal: UserPrincipal,
  input: UpdateFrontmatterInput,
  options?: WriteOptions,
): Promise<WriteResult>;
export async function updateFrontmatter(
  principal: Principal,
  input: UpdateFrontmatterInput,
  options?: WriteOptions,
): Promise<DocWriteResult>;
export async function updateFrontmatter(
  principal: Principal,
  input: UpdateFrontmatterInput,
  options?: WriteOptions,
): Promise<DocWriteResult> {
  return withRealtimeWrite(
    (live) => roomPagesAt(principal, live, [input]),
    () => withDirectWriteFallback((allowDirect) => updateFrontmatterNow(principal, input, options, allowDirect)),
  );
}

async function updateFrontmatterNow(
  principal: Principal,
  input: UpdateFrontmatterInput,
  options: WriteOptions | undefined,
  allowDirect: boolean,
): Promise<DocWriteResult> {
  assertNoNul(input.space, 'Space');
  assertNoNul(input.set, 'Frontmatter');
  assertNoNul(input.summary, 'Summary');
  const summary = input.summary?.trim().slice(0, 120) || propertiesSummary(Object.keys(input.set));
  const db = await ensureDbReady();
  const viaMcp = options?.viaMcp ?? input.viaMcp;
  const { space, docPath } = await authorizeDoc(db, principal, 'write', input.path, {
    spaceSlug: input.space,
    viaMcp,
    onAuthorizedSpace: options?.onAuthorizedSpace,
  });
  const pageMemberRole = await getPrincipalMemberRole(db, principal, space.id);

  let proposeRow: DocumentRow | undefined;
  if (isProposeOnlyApiKey(principal)) {
    [proposeRow] = await db
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          sql`lower(${schema.documents.path}) = lower(${docPath})`,
          isNull(schema.documents.deletedAt),
        ),
      )
      .limit(1);
  }
  if (
    isProposeOnlyApiKey(principal) &&
    !(proposeRow &&
      (await mayWriteDirectly(db, principal, { spaceId: space.id, documentId: proposeRow.id, path: proposeRow.path }, viaMcp, allowDirect)))
  ) {
    const row = proposeRow;

    if (!row) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    assertWithinSpacePrefixes(space, row.path, principal);
    await assertPageAccess(db, principal, space, pageMemberRole, row, 'edit', row.path);
    checkVersion(principal, input.expectedVersion, row.version, row.path, row.content);

    const { yaml, body } = splitFrontmatter(row.content);
    const document = parseDocument(yaml);
    for (const [key, value] of Object.entries(input.set)) {
      if (value === null) document.delete(key);
      else document.set(key, value);
    }
    const next = `---\n${document.toString()}---\n${body.startsWith('\n') ? '' : '\n'}${body}`;
    const { data: fm } = validateDocument(next, formatOf(row.path));
    await assertRowPropertiesTx(db, space.id, row.parentId, row.frontmatter, fm);

    const proposal = await createProposal(principal, {
      spaceSlug: space.slug,
      documentId: row.id,
      path: row.path,
      title: fm.title,
      action: 'update_frontmatter',
      baseVersion: row.version,
      proposedContent: next,
      summary,
    });

    return asProposedWriteResult({
      proposed: true,
      proposalId: proposal.id,
      status: 'pending',
      baseVersion: row.version,
      path: proposal.path,
      space: space.slug,
    });
  }

  let queued: QueuedWebhookEvents | undefined;
  const updatedFm = await runWriteTx(db, space.id, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          sql`lower(${schema.documents.path}) = lower(${docPath})`,
          isNull(schema.documents.deletedAt),
        ),
      )
      .for('update')
      .limit(1);

    if (!row) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    assertWithinSpacePrefixes(space, row.path, principal);
    await assertPageAccess(tx, principal, space, pageMemberRole, row, 'edit', row.path);
    await assertDirectWriteStillAllowedTx(tx, principal, { spaceId: space.id, documentId: row.id, path: row.path }, viaMcp);
    checkVersion(principal, input.expectedVersion, row.version, row.path, row.content);

    const { yaml, body } = splitFrontmatter(row.content);
    const document = parseDocument(yaml);
    for (const [key, value] of Object.entries(input.set)) {
      if (value === null) document.delete(key);
      else document.set(key, value);
    }
    const next = `---\n${document.toString()}---\n${body.startsWith('\n') ? '' : '\n'}${body}`;
    const { data: fm } = validateDocument(next, formatOf(row.path));
    await assertRowPropertiesTx(tx, space.id, row.parentId, row.frontmatter, fm);
    const description = typeof fm.description === 'string' ? fm.description : '';
    const contentHash = hashContent(next);
    const now = new Date();
    const nextVersion = row.version + 1;
    const run = input.coalesce
      ? await findAutosaveRunTx(tx, {
          row,
          actor: principal.actor,
          blockSaved: false,
          now,
          run: { action: 'update_frontmatter', summary },
        })
      : undefined;

    const updated = await tx
      .update(schema.documents)
      .set({
        title: fm.title,
        description,
        content: next,
        frontmatter: fm,
        contentHash,
        version: nextVersion,
        updatedByType: principal.actor.type,
        updatedById: principal.actor.id,
        updatedByName: principal.actor.name,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.documents.id, row.id),
          eq(schema.documents.version, row.version),
          isNull(schema.documents.deletedAt),
        ),
      )
      .returning({ id: schema.documents.id });

    if (updated.length === 0) {
      checkVersion(principal, input.expectedVersion ?? row.version, row.version + 1, row.path, row.content);
    }

    if (run) {
      await mergeAutosaveRevisionTx(tx, run, {
        version: nextVersion,
        title: fm.title,
        description,
        content: next,
        frontmatter: fm,
        contentHash,
      });
    } else {
      await insertRevisionTx(tx, {
        spaceId: space.id,
        documentId: row.id,
        path: row.path,
        title: fm.title,
        description,
        content: next,
        frontmatter: fm,
        contentHash,
        version: nextVersion,
        action: 'update_frontmatter',
        summary,
        actor: principal.actor,
        createdAt: now,
      });
    }

    await promoteDirectWriteAssetsTx(tx, principal, space, next, row.id);
    await bumpSpaceStatsTx(tx, space.id, now);

    queued = await enqueueWebhookEventsTx(
      tx,
      [{
        spaceId: space.id,
        spaceSlug: space.slug,
        event: 'doc.updated',
        actor: principal.actor,
        data: { path: row.path, title: fm.title, version: nextVersion },
      }],
      input.coalesce
        ? { holdUntil: autosaveWebhookDueAt(run?.createdAt ?? now, now), merge: run !== undefined }
        : undefined,
    );

    return {
      result: {
        path: row.path,
        url: spaceDocUrl(row.path, space.slug),
        version: nextVersion,
        docId: row.id,
      },
    };
  });

  void dispatchQueuedWebhookEvents(queued);

  return updatedFm.result;
}

export interface MoveInput {
  from: string;
  /** Destination path. Ignored when `parentId` or `slug` decides the destination. */
  to?: string;
  /** Stable parent page ID for Notion-style moves. Omitted keeps legacy path behavior. */
  parentId?: string | null;
  /** New last URL segment. The page stays where it is in the hierarchy. */
  slug?: string;
  /** Page ID of a sibling in the destination. The moved page is listed right before it. */
  beforeId?: string;
  /** Page ID of a sibling in the destination. The moved page is listed right after it. */
  afterId?: string;
  space?: string;
  expectedVersion?: number;
  viaMcp?: boolean;
  syncTitle?: string;
  /** Set only after the user accepted that the move lets more people or API keys read a page. */
  confirmWiderAccess?: boolean;
}

export interface LinkChangePreview {
  from: string;
  to: string;
  oldUrl: string;
  newUrl: string;
  /** Every page whose link changes, the requested one first. Old links redirect. */
  pages: Array<{ title: string; oldUrl: string; newUrl: string }>;
  /** Readable pages whose content links to one of the old URLs. */
  referencedBy: Array<{ title: string; url: string }>;
}

export async function moveDoc(
  principal: Principal,
  input: MoveInput,
  options?: WriteOptions,
): Promise<WriteResult> {
  /* A move can rewrite links in any page of the space, so every room there saves first. */
  return withRealtimeWrite(
    (live) => roomPagesAt(principal, live, [{ path: input.from, space: input.space }], true),
    async () => (await runMove(principal, input, options, false)) as WriteResult,
  );
}

/** What `moveDoc` would change, after the same permission and conflict checks. Writes nothing. */
export async function previewMove(
  principal: Principal,
  input: MoveInput,
  options?: WriteOptions,
): Promise<LinkChangePreview> {
  return (await runMove(principal, input, options, true)) as LinkChangePreview;
}

function assertLinkSlug(input: string): string {
  const segments = toSegments(input.trim());
  if (segments.length !== 1 || /\.mdx?$/i.test(segments[0]) || segments[0].toLowerCase() === 'index') {
    throw new DocsError(
      'bad_request',
      'The new link must be a single segment without "/", a file extension, or the name "index"',
    );
  }
  return segments[0];
}

async function linkPreviewTx(
  tx: AppTx,
  principal: Principal,
  space: SpaceRow,
  memberRole: SpaceRole | null,
  liveRows: readonly DocumentRow[],
  movedRows: ReadonlyArray<{ row: DocumentRow; nextPath: string }>,
): Promise<LinkChangePreview> {
  const pages = movedRows
    .map(({ row, nextPath }) => ({
      title: row.title,
      oldUrl: spaceDocUrl(row.path, space.slug),
      newUrl: spaceDocUrl(nextPath, space.slug),
    }))
    .filter((page) => page.oldUrl !== page.newUrl);
  const oldUrls = pages.flatMap((page) => {
    const short =
      space.slug === DEFAULT_SPACE_SLUG ? [page.oldUrl.replace(`/docs/${space.slug}/`, '/docs/')] : [];
    return [page.oldUrl, ...short].flatMap((url) => [url, decodeURI(url)]);
  });
  const linkPattern = oldUrls.length
    ? new RegExp(
        `(?:${oldUrls.map((url) => url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?=$|[\\s)\\]"'<>#?]|\\.md\\b)`,
        'i',
      )
    : null;
  const grants = await listPagePermissionsForSpace(tx, space.id);
  const documentsById = new Map(liveRows.map((entry) => [entry.id, entry]));
  const referencedBy = liveRows
    .filter(
      (entry) =>
        linkPattern?.test(entry.content) &&
        isPathAllowedInSpace(principal, space.id, entry.path) &&
        canReadPageChain(principal, space, memberRole, entry, grants, documentsById, entry.path),
    )
    .map((entry) => ({ title: entry.title, url: spaceDocUrl(entry.path, space.slug) }));
  const [root] = movedRows;
  return {
    from: root.row.path,
    to: root.nextPath,
    oldUrl: spaceDocUrl(root.row.path, space.slug),
    newUrl: spaceDocUrl(root.nextPath, space.slug),
    pages,
    referencedBy,
  };
}

async function runMove(
  principal: Principal,
  input: MoveInput,
  options: WriteOptions | undefined,
  preview: boolean,
): Promise<WriteResult | LinkChangePreview> {
  assertNotProposeOnlyKey(principal);
  assertNoNul(input.space, 'Space');
  assertNoNul(input.syncTitle, 'Title');
  const synchronizedTitle = input.syncTitle?.trim();
  if (input.syncTitle !== undefined && !synchronizedTitle) {
    throw new DocsError('bad_request', 'Missing title for synchronized rename');
  }
  const db = await ensureDbReady();
  const viaMcp = options?.viaMcp ?? input.viaMcp;
  const sourceAuth = await authorizeDoc(db, principal, 'tree', input.from, {
    spaceSlug: input.space,
    viaMcp,
  });
  const space = sourceAuth.space;
  const livePageRows = await db
    .select({ path: schema.documents.path })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)));
  const requestedSourcePath = sourceAuth.docPath.toLowerCase();
  const requestedIndexStem = `${pageStem(requestedSourcePath)}/index`;
  const sourcePage =
    livePageRows.find((entry) => entry.path.toLowerCase() === requestedSourcePath) ??
    livePageRows
      .filter((entry) => pageStem(entry.path).toLowerCase() === requestedIndexStem)
      .sort((a, b) => (a.path.toLowerCase().endsWith('.mdx') ? -1 : b.path.toLowerCase().endsWith('.mdx') ? 1 : 0))[0];
  const canonicalSourcePath = sourcePage?.path ?? sourceAuth.docPath;
  const requestedParentId =
    input.parentId === undefined ? undefined : input.parentId?.trim() || null;
  if (requestedParentId !== undefined) assertNoNul(requestedParentId ?? '', 'Parent page ID');
  assertNoNul(input.slug, 'Link');
  const linkSlug = input.slug === undefined ? undefined : assertLinkSlug(input.slug);
  if (linkSlug !== undefined && requestedParentId !== undefined) {
    throw new DocsError('bad_request', 'Pass either "slug" or "parentId", not both');
  }
  assertNoNul(input.beforeId, 'Position page ID');
  assertNoNul(input.afterId, 'Position page ID');
  if (input.beforeId !== undefined && input.afterId !== undefined) {
    throw new DocsError('bad_request', 'Pass either "beforeId" or "afterId", not both');
  }
  const placementId = input.beforeId ?? input.afterId;
  const placement =
    placementId === undefined
      ? undefined
      : { id: placementId.trim(), side: input.beforeId !== undefined ? ('before' as const) : ('after' as const) };
  if (placement) {
    if (!placement.id) throw new DocsError('bad_request', 'Missing position page ID');
    if (linkSlug !== undefined) {
      throw new DocsError('bad_request', 'Pass either "slug" or a position, not both');
    }
    if (input.syncTitle !== undefined) {
      throw new DocsError('bad_request', 'Pass either "syncTitle" or a position, not both');
    }
  }

  let legacyTargetPath = '';
  if (requestedParentId === undefined && linkSlug === undefined) {
    if (input.to === undefined) throw new DocsError('bad_request', 'Missing "to"');
    const targetAuth = await authorizeDoc(db, principal, 'tree', input.to, {
      spaceSlug: input.space,
      viaMcp,
      requireExistingMainFolder: true,
      rejectDuplicateSpacePrefix: true,
    });
    if (targetAuth.space.id !== space.id) {
      throw new DocsError('bad_request', 'Cannot move documents across spaces');
    }
    if (formatOf(canonicalSourcePath) !== formatOf(targetAuth.docPath)) {
      throw new DocsError('bad_request', 'move_doc cannot change the file extension');
    }
    legacyTargetPath = targetAuth.docPath;
  }
  options?.onAuthorizedSpace?.(space.id);

  let queued: QueuedWebhookEvents | undefined;
  const moved = await runWriteTx(db, space.id, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          sql`lower(${schema.documents.path}) = lower(${canonicalSourcePath})`,
          isNull(schema.documents.deletedAt),
        ),
      )
      .for('update')
      .limit(1);

    if (!row) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    assertWithinSpacePrefixes(space, row.path, principal);
    const memberRole = await getPrincipalMemberRole(tx, principal, space.id);
    await assertPageAccess(tx, principal, space, memberRole, row, 'manage', row.path);

    const allRows = await tx
      .select()
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)))
      .orderBy(asc(schema.documents.path))
      .for('update');
    const documentsById = new Map(allRows.map((entry) => [entry.id, entry]));

    const sourceIsIndex = isIndexPage(row.path);
    const sourceDirectory = pageDirectory(row.path);
    let targetPath = legacyTargetPath;
    let targetParent: DocumentRow | null = null;
    if (requestedParentId !== undefined) {
      if (requestedParentId !== null) {
        targetParent = documentsById.get(requestedParentId) ?? null;
        if (!targetParent) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
        await assertPageAccess(tx, principal, space, memberRole, targetParent, 'edit', targetParent.path);
      }
      if (sourceIsIndex && !sourceDirectory) {
        if (targetParent) {
          throw new DocsError('bad_request', 'The space home page cannot be moved under another page');
        }
        targetPath = row.path;
      } else {
        targetPath = path.posix.join(
          targetParent ? pageDirectory(targetParent.path) : '',
          sourceIsIndex ? path.posix.basename(sourceDirectory) : '',
          path.posix.basename(row.path),
        );
      }
      assertWithinSpacePrefixes(space, targetPath, principal);
    } else if (linkSlug !== undefined) {
      if (sourceIsIndex && !sourceDirectory) {
        throw new DocsError('bad_request', 'The space home page link cannot be changed');
      }
      targetPath = sourceIsIndex
        ? path.posix.join(path.posix.dirname(sourceDirectory), linkSlug, path.posix.basename(row.path))
        : path.posix.join(path.posix.dirname(row.path), `${linkSlug}${path.posix.extname(row.path)}`);
      assertWithinSpacePrefixes(space, targetPath, principal);
    }

    const targetDirectory = targetParentDirectory(targetPath).toLowerCase();
    const parentCandidates =
      requestedParentId === undefined
        ? allRows.filter(
            (entry) => entry.id !== row.id && pageDirectory(entry.path).toLowerCase() === targetDirectory,
          )
        : targetParent
          ? [targetParent]
          : [];
    for (const candidate of parentCandidates) {
      const seen = new Set<string>();
      let current: DocumentRow | undefined = candidate;
      while (current && !seen.has(current.id)) {
        if (current.id === row.id) {
          throw new DocsError('bad_request', 'Cannot move a page into its own subtree');
        }
        seen.add(current.id);
        current = current.parentId ? documentsById.get(current.parentId) : undefined;
      }
    }

    checkVersion(principal, input.expectedVersion, row.version, row.path, row.content);

    const relocates = row.path.toLowerCase() !== targetPath.toLowerCase();
    const reorderOnly =
      !relocates && (requestedParentId === undefined || requestedParentId === row.parentId);
    if (reorderOnly && !placement) {
      throw new DocsError('already_exists', `A document already exists at ${targetPath}`);
    }
    if (!relocates) targetPath = row.path;

    // Legacy from/to moves carry the pages under the file stem. Parent-picker moves and link
    // changes treat `dir/index` as the whole directory; parent-picker moves also carry
    // descendants linked only by parentId.
    const directoryMove = requestedParentId !== undefined || linkSlug !== undefined;
    const sourceRoot = directoryMove ? sourceDirectory : pageStem(row.path);
    const targetRoot = directoryMove ? pageDirectory(targetPath) : pageStem(targetPath);
    const sourceChildPrefix = `${sourceRoot}/`.toLowerCase();
    if (relocates && `${path.posix.dirname(targetRoot)}/`.toLowerCase().startsWith(sourceChildPrefix)) {
      throw new DocsError('bad_request', 'Cannot move a page into its own subtree');
    }

    const movedRows = [{ row, nextPath: targetPath }];
    if (relocates) {
      const descendants = new Set<string>([row.id]);
      let grew = requestedParentId !== undefined;
      while (grew) {
        grew = false;
        for (const entry of allRows) {
          if (!descendants.has(entry.id) && entry.parentId && descendants.has(entry.parentId)) {
            descendants.add(entry.id);
            grew = true;
          }
        }
      }
      for (const entry of allRows) {
        if (entry.id === row.id) continue;
        if (entry.path.toLowerCase().startsWith(sourceChildPrefix)) {
          movedRows.push({ row: entry, nextPath: `${targetRoot}/${entry.path.slice(sourceChildPrefix.length)}` });
        } else if (descendants.has(entry.id) && !isIndexPage(entry.path)) {
          movedRows.push({ row: entry, nextPath: `${targetRoot}/${path.posix.basename(entry.path)}` });
        }
      }
    }

    const grants = await listPagePermissionsForSpace(tx, space.id);
    // Pages already orphaned by an earlier delete stay unreadable wherever they are, so judge
    // them by their live links instead of letting them block the whole subtree.
    const liveChains = new Map(
      allRows.map((entry) => [
        entry.id,
        entry.parentId && !documentsById.has(entry.parentId) ? { ...entry, parentId: null } : entry,
      ]),
    );
    const includesForbiddenPage = movedRows.some(
      ({ row: entry, nextPath }) =>
        !isPathAllowedInSpace(principal, space.id, entry.path) ||
        !isPathAllowedInSpace(principal, space.id, nextPath) ||
        !canReadPageChain(principal, space, memberRole, liveChains.get(entry.id)!, grants, liveChains, entry.path, 'manage'),
    );
    if (includesForbiddenPage) {
      throw new DocsError('forbidden', 'This move includes pages you are not allowed to move');
    }

    const movingIds = new Set(movedRows.map((entry) => entry.row.id));

    let placementTarget: { folder: string; name: string; anchor: string } | null = null;
    if (placement) {
      const sibling = documentsById.get(placement.id);
      if (
        !sibling ||
        !isPathAllowedInSpace(principal, space.id, sibling.path) ||
        !canReadPageChain(principal, space, memberRole, liveChains.get(sibling.id)!, grants, liveChains, sibling.path)
      ) {
        throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      }
      if (movingIds.has(sibling.id)) {
        throw new DocsError('bad_request', 'The position page cannot be the moved page or one of its subpages');
      }
      const destination = listedLocation(targetPath);
      const anchor = listedLocation(sibling.path);
      if (!destination || !anchor) {
        throw new DocsError('bad_request', 'The space home page has no position among other pages');
      }
      if (anchor.folder.toLowerCase() !== destination.folder.toLowerCase()) {
        throw new DocsError('bad_request', 'The position page must be in the same place as the moved page');
      }
      const owners = new Map<string, DocumentRow>();
      const parentOwner =
        requestedParentId !== undefined ? targetParent : row.parentId ? documentsById.get(row.parentId) : undefined;
      if (parentOwner) owners.set(parentOwner.id, parentOwner);
      if (destination.folder) {
        const folderHome = allRows.find(
          (entry) =>
            !movingIds.has(entry.id) &&
            isIndexPage(entry.path) &&
            pageDirectory(entry.path).toLowerCase() === destination.folder.toLowerCase(),
        );
        if (folderHome) owners.set(folderHome.id, folderHome);
      }
      for (const owner of owners.values()) {
        await assertPageAccess(tx, principal, space, memberRole, owner, 'edit', owner.path);
      }
      placementTarget = { folder: destination.folder, name: destination.name, anchor: anchor.name };
    }

    for (const movedRow of movedRows) {
      if (allRows.some((entry) => !movingIds.has(entry.id) && entry.path.toLowerCase() === movedRow.nextPath.toLowerCase())) {
        throw new DocsError('already_exists', `A document already exists at ${movedRow.nextPath}`);
      }
      await assertStemFreeTx(tx, space.id, movedRow.nextPath, movedRow.row.id);
    }

    if (preview) {
      return { preview: await linkPreviewTx(tx, principal, space, memberRole, allRows, movedRows) };
    }

    if (input.confirmWiderAccess !== true) {
      const after = new Map(documentsById);
      for (const movedRow of movedRows) {
        after.set(movedRow.row.id, { ...movedRow.row, path: movedRow.nextPath });
      }
      if (requestedParentId !== undefined) {
        after.set(row.id, { ...row, path: targetPath, parentId: requestedParentId });
      }
      const reasons = await findWiderAccessReasonsTx(tx, {
        space,
        rootId: row.id,
        movedIds: movedRows.map((entry) => entry.row.id),
        before: documentsById,
        after,
        grants,
      });
      if (reasons.length > 0) {
        throw new DocsError(
          'confirmation_required',
          'This move would let more people or API keys read the page. Ask the user to confirm, then retry with confirmWiderAccess: true',
          { confirm: 'confirmWiderAccess', reasons },
        );
      }
    }

    // A folder index moved by parent ID is listed in its parent folder under the directory name.
    const movesDirectory = directoryMove && sourceIsIndex;
    const listedSource = movesDirectory ? `${sourceRoot}.mdx` : row.path;
    const listedTarget = movesDirectory ? `${targetRoot}.mdx` : targetPath;
    const fromRawDir = path.posix.dirname(listedSource);
    const fromFolder = fromRawDir === '.' ? '' : fromRawDir;
    const toRawDir = path.posix.dirname(listedTarget);
    const toFolder = toRawDir === '.' ? '' : toRawDir;

    const lockedMeta = await lockFolderMetaRowsTx(tx, [
      { spaceId: space.id, folder: fromFolder },
      ...ancestorEntriesForDoc(targetPath).map((entry) => ({ spaceId: space.id, folder: entry.folder })),
    ]);

    const now = new Date();
    const nextVersion = row.version + 1;

    try {
      for (const movedRow of reorderOnly ? [] : movedRows) {
        const nextVersionForRow = movedRow.row.version + 1;
        await tx
          .update(schema.documents)
          .set({
            path: movedRow.nextPath,
            ...(movedRow.row.id === row.id && requestedParentId !== undefined
              ? { parentId: requestedParentId }
              : {}),
            version: nextVersionForRow,
            updatedByType: principal.actor.type,
            updatedById: principal.actor.id,
            updatedByName: principal.actor.name,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.documents.id, movedRow.row.id),
              eq(schema.documents.version, movedRow.row.version),
              isNull(schema.documents.deletedAt),
            ),
          );

        await insertRevisionTx(tx, {
          spaceId: space.id,
          documentId: movedRow.row.id,
          path: movedRow.nextPath,
          title: movedRow.row.title,
          description: movedRow.row.description,
          content: movedRow.row.content,
          frontmatter: movedRow.row.frontmatter,
          contentHash: movedRow.row.contentHash,
          version: nextVersionForRow,
          action: 'move',
          summary: `移动 ${movedRow.row.path} → ${movedRow.nextPath}`,
          actor: principal.actor,
          createdAt: now,
        });
      }
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DocsError('already_exists', `A document already exists at ${targetPath}`);
      }
      throw error;
    }

    if (relocates) {
      // Keep folder metadata aligned with the page subtree's new path. This is
      // separate from the root page listing handled below because child folders
      // can have their own meta.json rows.
      const folderMetaRows = await tx
        .select()
        .from(schema.folderMeta)
        .where(eq(schema.folderMeta.spaceId, space.id))
        .for('update');
      const movingFolderRows = folderMetaRows.filter(
        (metaRow) => metaRow.folder === sourceRoot || metaRow.folder.startsWith(`${sourceRoot}/`),
      );
      const movingFolderNames = new Set(movingFolderRows.map((metaRow) => metaRow.folder));
      for (const metaRow of movingFolderRows) {
        const nextFolder = `${targetRoot}${metaRow.folder.slice(sourceRoot.length)}`;
        if (nextFolder === metaRow.folder) continue;
        const destination = folderMetaRows.find(
          (candidate) => candidate.folder === nextFolder && !movingFolderNames.has(candidate.folder),
        );
        if (destination) {
          const sourceMeta = sanitizeFolderMeta(metaRow.meta);
          const destinationMeta = sanitizeFolderMeta(destination.meta);
          const sourcePages = Array.isArray(sourceMeta.pages) ? sourceMeta.pages : [];
          const destinationPages = Array.isArray(destinationMeta.pages) ? destinationMeta.pages : [];
          const mergedPages = [
            ...destinationPages,
            ...sourcePages.filter((pageName) => !destinationPages.includes(pageName)),
          ];
          await tx
            .update(schema.folderMeta)
            .set({
              meta: validateFolderMeta({ ...destinationMeta, pages: mergedPages }),
              version: destination.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(schema.folderMeta.spaceId, destination.spaceId),
                eq(schema.folderMeta.folder, destination.folder),
              ),
            );
          await tx
            .delete(schema.folderMeta)
            .where(
              and(
                eq(schema.folderMeta.spaceId, metaRow.spaceId),
                eq(schema.folderMeta.folder, metaRow.folder),
              ),
            );
        } else {
          await tx
            .update(schema.folderMeta)
            .set({ folder: nextFolder, updatedAt: now })
            .where(
              and(
                eq(schema.folderMeta.spaceId, metaRow.spaceId),
                eq(schema.folderMeta.folder, metaRow.folder),
              ),
            );
        }
      }

      if (fromFolder === toFolder) {
        const key = folderLockKey(space.id, fromFolder);
        const metaRow = lockedMeta.get(key);
        if (metaRow) {
          const baseMeta = sanitizeFolderMeta(metaRow.meta);
          if (Array.isArray(baseMeta.pages)) {
            const oldName = path.posix.basename(listedSource).replace(/\.mdx?$/i, '');
            const newName = path.posix.basename(listedTarget).replace(/\.mdx?$/i, '');
            let changed = false;
            let nextPages = [...baseMeta.pages];
            if (nextPages.includes(oldName)) {
              if (nextPages.includes(newName)) {
                nextPages = nextPages.filter((entry) => entry !== oldName);
              } else {
                nextPages = nextPages.map((entry) => (entry === oldName ? newName : entry));
              }
              changed = true;
            } else if (!nextPages.some((entry) => entry === newName || entry === '...' || entry === 'z...a')) {
              nextPages.push(newName);
              changed = true;
            }
            if (changed) {
              const nextMeta = validateFolderMeta({ ...baseMeta, pages: nextPages });
              await tx
                .update(schema.folderMeta)
                .set({
                  meta: nextMeta,
                  version: metaRow.version + 1,
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(schema.folderMeta.spaceId, space.id),
                    eq(schema.folderMeta.folder, fromFolder),
                  ),
                );
            }
          }
        }
      } else {
        await removeFromFolderMetaTx(tx, space.id, listedSource, now, lockedMeta);
        await ensureListedTx(tx, space.id, targetPath, now, lockedMeta);
      }
    }

    if (placementTarget) {
      const pathsAfterMove = new Map(allRows.map((entry) => [entry.id, entry.path]));
      for (const movedRow of movedRows) pathsAfterMove.set(movedRow.row.id, movedRow.nextPath);
      await placeInFolderMetaTx(
        tx,
        space.id,
        {
          folder: placementTarget.folder,
          name: placementTarget.name,
          anchor: placementTarget.anchor,
          side: placement!.side,
          docPaths: [...pathsAfterMove.values()],
        },
        now,
      );
    }

    let resultVersion = reorderOnly ? row.version : nextVersion;
    if (synchronizedTitle) {
      const { yaml, body } = splitFrontmatter(row.content);
      const document = parseDocument(yaml);
      document.set('title', synchronizedTitle);
      const nextContent = `---\n${document.toString()}---\n${body.startsWith('\n') ? '' : '\n'}${body}`;
      const { data: fm } = validateDocument(nextContent, formatOf(targetPath));
      const description = typeof fm.description === 'string' ? fm.description : '';
      const contentHash = hashContent(nextContent);
      const titleVersion = nextVersion + 1;
      const updated = await tx
        .update(schema.documents)
        .set({
          title: fm.title,
          description,
          content: nextContent,
          frontmatter: fm,
          contentHash,
          version: titleVersion,
          updatedByType: principal.actor.type,
          updatedById: principal.actor.id,
          updatedByName: principal.actor.name,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.documents.id, row.id),
            eq(schema.documents.version, nextVersion),
            isNull(schema.documents.deletedAt),
          ),
        )
        .returning({ id: schema.documents.id });
      if (updated.length === 0) {
        throw new DocsError('version_conflict', `Version conflict on ${targetPath}`);
      }
      await insertRevisionTx(tx, {
        spaceId: space.id,
        documentId: row.id,
        path: targetPath,
        title: fm.title,
        description,
        content: nextContent,
        frontmatter: fm,
        contentHash,
        version: titleVersion,
        action: 'update_frontmatter',
        summary: `标题随重命名改为「${fm.title}」`,
        actor: principal.actor,
        createdAt: now,
      });
      resultVersion = titleVersion;
    }

    if (relocates) {
      await recordRedirectsTx(
        tx,
        space.id,
        movedRows.map((entry) => ({ documentId: entry.row.id, from: entry.row.path, to: entry.nextPath })),
        now,
      );
    }
    await bumpSpaceStatsTx(tx, space.id, now);

    if (!reorderOnly) {
      queued = await enqueueWebhookEventsTx(tx, [{
        spaceId: space.id,
        spaceSlug: space.slug,
        event: 'doc.updated',
        actor: principal.actor,
        data: {
          path: targetPath,
          fromPath: row.path,
          title: synchronizedTitle || row.title,
          version: resultVersion,
        },
      }]);
    }

    return {
      result: {
        path: targetPath,
        url: spaceDocUrl(targetPath, space.slug),
        version: resultVersion,
        docId: row.id,
      },
    };
  });

  if (moved.preview) return moved.preview;

  void dispatchQueuedWebhookEvents(queued);

  return moved.result;
}

/**
 * The page an old link now points at, or `null` when there is none or `principal` may not read it.
 * Callers turn `null` into the same 404 as a link that never existed.
 */
export async function resolvePageRedirect(
  principal: Principal,
  spaceSlug: string,
  docSlug: readonly string[],
): Promise<{ path: string; url: string } | null> {
  const db = await ensureDbReady();
  try {
    const { space, memberRole } = await resolveAuthorizedSpaceWithRole(db, principal, spaceSlug, 'read');
    const [target] = await db
      .select({
        id: schema.documents.id,
        spaceId: schema.documents.spaceId,
        accessMode: schema.documents.accessMode,
        path: schema.documents.path,
      })
      .from(schema.documentRedirects)
      .innerJoin(
        schema.documents,
        and(
          eq(schema.documents.id, schema.documentRedirects.documentId),
          eq(schema.documents.spaceId, schema.documentRedirects.spaceId),
          isNull(schema.documents.deletedAt),
        ),
      )
      .where(
        and(
          eq(schema.documentRedirects.spaceId, space.id),
          eq(schema.documentRedirects.fromSlug, redirectSlug(docSlug.join('/'))),
        ),
      )
      .limit(1);
    if (!target || !isPathAllowedInSpace(principal, space.id, target.path)) return null;
    await assertPageAccess(db, principal, space, memberRole, target, 'read', target.path);
    return { path: target.path, url: spaceDocUrl(target.path, space.slug) };
  } catch (error) {
    if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) {
      return null;
    }
    throw error;
  }
}

/** Sets the `pages` order of a folder's `folder_meta` row with optional optimistic locking. */
export async function reorderTree(
  principal: Principal,
  input: {
    folder: string;
    space?: string;
    pages: string[];
    expectedVersion?: number;
    viaMcp?: boolean;
  },
  options?: WriteOptions,
): Promise<{ folder: string; pages: string[]; version: number }> {
  assertNotProposeOnlyKey(principal);
  assertNoNul(input.space, 'Space');
  assertNoNul(input.folder, 'Folder');
  assertNoNul(input.pages, 'Pages');

  const db = await ensureDbReady();
  const { space, folder } = await authorizeFolder(db, principal, 'tree', input.folder, input.space, {
    viaMcp: options?.viaMcp ?? input.viaMcp,
    onAuthorizedSpace: options?.onAuthorizedSpace,
  });

  if (
    input.expectedVersion !== undefined &&
    (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0)
  ) {
    throw new DocsError('bad_request', 'expectedVersion must be a non-negative integer');
  }

  validateFolderMeta({ pages: input.pages });

  return runWriteTx(db, space.id, async (tx) => {
    const docPaths = await tx
      .select({ path: schema.documents.path })
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)));

    const pageRows = await tx
      .select({
        id: schema.documents.id,
        spaceId: schema.documents.spaceId,
        parentId: schema.documents.parentId,
        accessMode: schema.documents.accessMode,
        path: schema.documents.path,
      })
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)));
    const pageMemberRole = await getPrincipalMemberRole(tx, principal, space.id);
    const folderPrefix = folder ? `${folder}/` : '';
    for (const page of pageRows) {
      if (folderPrefix && !page.path.startsWith(folderPrefix)) continue;
      const rest = folderPrefix ? page.path.slice(folderPrefix.length) : page.path;
      const slash = rest.indexOf('/');
      const directName = slash === -1 ? rest.replace(/\.mdx?$/i, '') : rest.slice(0, slash);
      if (!directName) continue;
      await assertPageAccess(tx, principal, space, pageMemberRole, page, 'manage', page.path);
    }

    const prefix = folder ? `${folder}/` : '';
    const children = new Set<string>();
    for (const { path: docPath } of docPaths) {
      if (prefix && !docPath.startsWith(prefix)) continue;
      const rest = prefix ? docPath.slice(prefix.length) : docPath;
      const slash = rest.indexOf('/');
      const directName = slash === -1 ? rest.replace(/\.mdx?$/i, '') : rest.slice(0, slash);
      if (directName) children.add(directName);
    }

    const [existingMeta] = await tx
      .select()
      .from(schema.folderMeta)
      .where(and(eq(schema.folderMeta.spaceId, space.id), eq(schema.folderMeta.folder, folder)))
      .for('update')
      .limit(1);

    if (folder !== '' && children.size === 0 && !existingMeta) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }

    const missing = input.pages.filter((page) => {
      if (page.startsWith('---') || page === '...' || page === 'z...a' || page === 'a...z') {
        return false;
      }
      const targetName = page.startsWith('...')
        ? page.slice(3)
        : page.startsWith('!')
          ? page.slice(1)
          : page;
      return !children.has(targetName);
    });
    if (missing.length > 0) {
      throw new DocsError('not_found', `Not in this folder: ${missing.join(', ')}`);
    }

    const currentVersion = existingMeta?.version ?? 0;
    if (input.expectedVersion !== undefined && input.expectedVersion !== currentVersion) {
      throw new DocsError(
        'version_conflict',
        `Version conflict on folder "${folder || '.'}": expected v${input.expectedVersion}, current is v${currentVersion}.`,
        {
          expectedVersion: input.expectedVersion,
          currentVersion,
        },
      );
    }

    const pages = input.pages.some((page) => page === '...' || page === 'z...a' || page === 'a...z')
      ? [...input.pages]
      : [...input.pages, '...'];
    const nextMeta = validateFolderMeta({
      ...(existingMeta ? sanitizeFolderMeta(existingMeta.meta) : {}),
      pages,
    });
    const now = new Date();
    const nextVersion = currentVersion + 1;

    if (existingMeta) {
      const updated = await tx
        .update(schema.folderMeta)
        .set({
          meta: nextMeta,
          version: nextVersion,
          updatedAt: now,
        })
        .where(
          and(
            eq(schema.folderMeta.spaceId, space.id),
            eq(schema.folderMeta.folder, folder),
            eq(schema.folderMeta.version, existingMeta.version),
          ),
        )
        .returning({ version: schema.folderMeta.version });

      if (updated.length === 0) {
        throw new DocsError(
          'version_conflict',
          `Version conflict on folder "${folder || '.'}". Retry with the latest version.`,
          { currentVersion: currentVersion + 1 },
        );
      }
    } else {
      try {
        await tx.insert(schema.folderMeta).values({
          spaceId: space.id,
          folder,
          meta: nextMeta,
          version: nextVersion,
          updatedAt: now,
        });
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new DocsError(
            'version_conflict',
            `Version conflict on folder "${folder || '.'}". Retry with the latest version.`,
            { currentVersion: 1 },
          );
        }
        throw error;
      }
    }

    await bumpSpaceStatsTx(tx, space.id, now);
    return { folder: folder || '.', pages, version: nextVersion };
  });
}

/** Soft delete: sets `deleted_at = now()`, records a revision, and updates folder_meta + space_stats. */
export async function deleteDoc(
  principal: Principal,
  input: { path: string; space?: string; expectedVersion?: number; viaMcp?: boolean },
  options?: WriteOptions,
): Promise<WriteResult & { deleted: true }> {
  return withRealtimeWrite(
    (live) => roomPagesAt(principal, live, [input]),
    () => deleteDocNow(principal, input, options),
  );
}

async function deleteDocNow(
  principal: Principal,
  input: { path: string; space?: string; expectedVersion?: number; viaMcp?: boolean },
  options?: WriteOptions,
): Promise<WriteResult & { deleted: true }> {
  assertNotProposeOnlyKey(principal);
  assertNoNul(input.space, 'Space');
  const db = await ensureDbReady();
  const { space, docPath } = await authorizeDoc(db, principal, 'delete', input.path, {
    spaceSlug: input.space,
    viaMcp: options?.viaMcp ?? input.viaMcp,
    onAuthorizedSpace: options?.onAuthorizedSpace,
  });
  const pageMemberRole = await getPrincipalMemberRole(db, principal, space.id);

  let queued: QueuedWebhookEvents | undefined;
  const deleted = await runWriteTx(db, space.id, async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          sql`lower(${schema.documents.path}) = lower(${docPath})`,
          isNull(schema.documents.deletedAt),
        ),
      )
      .for('update')
      .limit(1);

    if (!row) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    assertWithinSpacePrefixes(space, row.path, principal);
    await assertPageAccess(tx, principal, space, pageMemberRole, row, 'manage', row.path);

    checkVersion(principal, input.expectedVersion, row.version, row.path, row.content);

    const [liveChild] = await tx
      .select({ id: schema.documents.id })
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, space.id),
          eq(schema.documents.parentId, row.id),
          isNull(schema.documents.deletedAt),
        ),
      )
      .limit(1);
    if (liveChild) {
      throw new DocsError('has_children', `${row.path} has child pages; move or delete them first`);
    }

    const now = new Date();
    const nextVersion = row.version + 1;

    await tx
      .update(schema.documents)
      .set({
        deletedAt: now,
        version: nextVersion,
        updatedByType: principal.actor.type,
        updatedById: principal.actor.id,
        updatedByName: principal.actor.name,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.documents.id, row.id),
          eq(schema.documents.version, row.version),
          isNull(schema.documents.deletedAt),
        ),
      );

    await insertRevisionTx(tx, {
      spaceId: space.id,
      documentId: row.id,
      path: row.path,
      title: row.title,
      description: row.description,
      content: row.content,
      frontmatter: row.frontmatter,
      contentHash: row.contentHash,
      version: nextVersion,
      action: 'delete',
      summary: '删除页面',
      actor: principal.actor,
      createdAt: now,
    });

    await removeFromFolderMetaTx(tx, space.id, row.path, now);
    await bumpSpaceStatsTx(tx, space.id, now);

    queued = await enqueueWebhookEventsTx(tx, [{
      spaceId: space.id,
      spaceSlug: space.slug,
      event: 'doc.deleted',
      actor: principal.actor,
      data: { path: row.path, title: row.title, version: nextVersion },
    }]);

    return {
      result: {
        path: row.path,
        url: spaceDocUrl(row.path, space.slug),
        version: nextVersion,
        docId: row.id,
        deleted: true as const,
      },
    };
  });

  void dispatchQueuedWebhookEvents(queued);

  return deleted.result;
}

/** Finds the live document at `(spaceId, docPath)`, or the most recently updated soft-deleted one. */
async function locateDoc(
  db: AppDbOrTx,
  spaceId: string,
  docPath: string,
  forUpdate = false,
): Promise<DocumentRow | null> {
  const baseQuery = db
    .select()
    .from(schema.documents)
    .where(
      and(
        eq(schema.documents.spaceId, spaceId),
        sql`lower(${schema.documents.path}) = lower(${docPath})`,
      ),
    )
    .orderBy(sql`(${schema.documents.deletedAt} IS NOT NULL) ASC`, desc(schema.documents.updatedAt))
    .limit(1);

  const rows = forUpdate ? await baseQuery.for('update') : await baseQuery;
  return rows[0] ?? null;
}

export async function listRevisions(
  principal: Principal,
  input: string,
  spaceSlug?: string,
  options?: SpaceCallbackOptions,
): Promise<{
  path: string;
  currentVersion: number;
  deleted: boolean;
  revisions: RevisionMeta[];
}> {
  /*
   * A live room saves first, so the list is what a restore will pick from: otherwise the room's
   * next save could fold the newest listed revision into a later one.
   */
  await flushRealtimePages((live) => roomPagesAt(principal, live, [{ path: input, space: spaceSlug }]));
  const db = await ensureDbReady();
  const { space, docPath } = await authorizeDoc(db, principal, 'read', input, {
    spaceSlug,
    onAuthorizedSpace: options?.onAuthorizedSpace,
  });
  const doc = await locateDoc(db, space.id, docPath);
  if (!doc) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
  assertWithinSpacePrefixes(space, doc.path, principal);
  await assertPageAccess(
    db,
    principal,
    space,
    await getPrincipalMemberRole(db, principal, space.id),
    doc,
    'read',
    doc.path,
  );

  const rows = await db
    .select({
      id: schema.revisions.id,
      spaceId: schema.revisions.spaceId,
      documentId: schema.revisions.documentId,
      path: schema.revisions.path,
      title: schema.revisions.title,
      description: schema.revisions.description,
      version: schema.revisions.version,
      action: schema.revisions.action,
      summary: schema.revisions.summary,
      actorType: schema.revisions.actorType,
      actorId: schema.revisions.actorId,
      actorName: schema.revisions.actorName,
      restoredFrom: schema.revisions.restoredFrom,
      participants: schema.revisions.participants,
      createdAt: schema.revisions.createdAt,
    })
    .from(schema.revisions)
    .where(and(eq(schema.revisions.spaceId, space.id), eq(schema.revisions.documentId, doc.id)))
    .orderBy(desc(schema.revisions.version));

  const revisions = rows
    .filter((row) => isPathAllowedInSpace(principal, space.id, row.path))
    .map(rowToRevisionMeta);

  return {
    path: doc.path,
    currentVersion: doc.version,
    deleted: doc.deletedAt !== null,
    revisions,
  };
}

export async function getRevision(
  principal: Principal,
  input: string,
  version: number,
  spaceSlug?: string,
): Promise<Revision> {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new DocsError('bad_request', 'Invalid revision version');
  }
  const db = await ensureDbReady();
  const { space, docPath } = await authorizeDoc(db, principal, 'read', input, {
    spaceSlug,
  });
  const doc = await locateDoc(db, space.id, docPath);
  if (!doc) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
  assertWithinSpacePrefixes(space, doc.path, principal);
  await assertPageAccess(
    db,
    principal,
    space,
    await getPrincipalMemberRole(db, principal, space.id),
    doc,
    'read',
    doc.path,
  );

  const [rev] = await db
    .select()
    .from(schema.revisions)
    .where(
      and(
        eq(schema.revisions.spaceId, space.id),
        eq(schema.revisions.documentId, doc.id),
        eq(schema.revisions.version, version),
      ),
    )
    .limit(1);

  if (!rev) {
    throw new DocsError('not_found', `Revision v${version} does not exist`);
  }
  assertWithinSpacePrefixes(space, rev.path, principal);
  return rowToRevision(rev);
}

/** Restores content of an older revision as a new version; stays in the current space/path. */
export async function restoreRevision(
  principal: Principal,
  input: {
    path: string;
    space?: string;
    version: number;
    expectedVersion?: number;
    viaMcp?: boolean;
  },
  options?: WriteOptions,
): Promise<WriteResult> {
  /* The room saves before the target revision is looked up, so the pick sees the saved history. */
  return withRealtimeWrite(
    (live) => roomPagesAt(principal, live, [input]),
    () => restoreRevisionNow(principal, input, options),
  );
}

async function restoreRevisionNow(
  principal: Principal,
  input: {
    path: string;
    space?: string;
    version: number;
    expectedVersion?: number;
    viaMcp?: boolean;
  },
  options?: WriteOptions,
): Promise<WriteResult> {
  assertNotProposeOnlyKey(principal);
  if (!Number.isSafeInteger(input.version) || input.version < 1) {
    throw new DocsError('bad_request', 'restore_revision requires a positive integer version');
  }
  assertNoNul(input.space, 'Space');
  const db = await ensureDbReady();
  const viaMcp = options?.viaMcp ?? input.viaMcp;
  // Signed-in editors may undo a deletion; rolling back to an older revision stays admin-only.
  const mayUndelete = principal.kind === 'user' && !viaMcp;
  const { space, docPath } = await authorizeDoc(db, principal, mayUndelete ? 'delete' : 'admin', input.path, {
    spaceSlug: input.space,
    viaMcp,
    onAuthorizedSpace: options?.onAuthorizedSpace,
  });

  let queued: QueuedWebhookEvents | undefined;
  const restored = await runWriteTx(db, space.id, async (tx) => {
    const doc = await locateDoc(tx, space.id, docPath, true);
    if (!doc) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    assertWithinSpacePrefixes(space, doc.path, principal);
    const memberRole = await getPrincipalMemberRole(tx, principal, space.id);
    await assertPageAccess(tx, principal, space, memberRole, doc, 'manage', doc.path);
    const undeleting = doc.deletedAt !== null && input.version === doc.version;
    if (mayUndelete && !undeleting && !canWriteSpaceWithRole(principal, space, 'admin', memberRole)) {
      throw new DocsError('forbidden', 'This principal lacks the "admin" scope', { requiredScope: 'admin' });
    }

    checkVersion(
      principal,
      input.expectedVersion,
      doc.version,
      doc.path,
      doc.deletedAt === null ? doc.content : undefined,
    );

    const [targetRev] = await tx
      .select()
      .from(schema.revisions)
      .where(
        and(
          eq(schema.revisions.spaceId, space.id),
          eq(schema.revisions.documentId, doc.id),
          eq(schema.revisions.version, input.version),
        ),
      )
      .limit(1);

    if (!targetRev) {
      throw new DocsError('not_found', `Revision v${input.version} does not exist`);
    }
    assertWithinSpacePrefixes(space, targetRev.path, principal);

    const wasDeleted = doc.deletedAt !== null;
    if (wasDeleted) {
      await assertStemFreeTx(tx, space.id, doc.path, doc.id);
    }

    const { data: fm } = validateDocument(targetRev.content, formatOf(doc.path));
    const description = typeof fm.description === 'string' ? fm.description : '';
    const contentHash = hashContent(targetRev.content);
    const now = new Date();
    const nextVersion = doc.version + 1;

    try {
      await tx
        .update(schema.documents)
        .set({
          title: fm.title,
          description,
          content: targetRev.content,
          frontmatter: fm,
          contentHash,
          version: nextVersion,
          deletedAt: null,
          updatedByType: principal.actor.type,
          updatedById: principal.actor.id,
          updatedByName: principal.actor.name,
          updatedAt: now,
        })
        .where(and(eq(schema.documents.id, doc.id), eq(schema.documents.version, doc.version)));
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DocsError('already_exists', `A document already exists at ${doc.path}`);
      }
      throw error;
    }

    await insertRevisionTx(tx, {
      spaceId: space.id,
      documentId: doc.id,
      path: doc.path,
      title: fm.title,
      description,
      content: targetRev.content,
      frontmatter: fm,
      contentHash,
      version: nextVersion,
      action: 'restore',
      summary: `恢复自 v${input.version}`,
      actor: principal.actor,
      restoredFrom: input.version,
      createdAt: now,
    });

    if (wasDeleted) {
      await ensureListedTx(tx, space.id, doc.path, now);
      await releaseRedirectsTx(tx, space.id, [doc.path]);
    }
    await bumpSpaceStatsTx(tx, space.id, now);

    queued = await enqueueWebhookEventsTx(tx, [{
      spaceId: space.id,
      spaceSlug: space.slug,
      event: 'doc.restored',
      actor: principal.actor,
      data: {
        path: doc.path,
        title: fm.title,
        version: nextVersion,
        restoredFromVersion: input.version,
      },
    }]);

    return {
      result: {
        path: doc.path,
        url: spaceDocUrl(doc.path, space.slug),
        version: nextVersion,
        docId: doc.id,
      },
    };
  });

  void dispatchQueuedWebhookEvents(queued);

  return restored.result;
}

export async function listDeleted(
  principal: Principal,
  spaceSlug: string = DEFAULT_SPACE_SLUG,
): Promise<Array<{ path: string; version: number; updatedAt: string; lastActor: ActorInfo }>> {
  const db = await ensureDbReady();
  const { space, memberRole } = await resolveAuthorizedSpaceWithRole(db, principal, spaceSlug, 'read');

  // Mirrors restoreRevision, so the list only offers pages this principal can restore.
  const restoreScope = principal.kind === 'user' ? 'delete' : 'admin';
  if (isProposeOnlyApiKey(principal) || !canWriteSpaceWithRole(principal, space, restoreScope, memberRole)) {
    return [];
  }

  const [liveRows, grantsByDocument] = await Promise.all([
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
  const liveById = new Map(liveRows.map((row) => [row.id, row]));
  const liveStems = new Set(liveRows.map((row) => pageStem(row.path).toLowerCase()));

  const deletedRows = await db
    .select({
      id: schema.documents.id,
      spaceId: schema.documents.spaceId,
      parentId: schema.documents.parentId,
      accessMode: schema.documents.accessMode,
      path: schema.documents.path,
      version: schema.documents.version,
      updatedAt: schema.documents.updatedAt,
      updatedByType: schema.documents.updatedByType,
      updatedById: schema.documents.updatedById,
      updatedByName: schema.documents.updatedByName,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, space.id), isNotNull(schema.documents.deletedAt)))
    .orderBy(desc(schema.documents.updatedAt));

  const seen = new Set<string>();
  const out: Array<{ path: string; version: number; updatedAt: string; lastActor: ActorInfo }> = [];
  for (const row of deletedRows) {
    const key = row.path.toLowerCase();
    if (liveStems.has(pageStem(key)) || seen.has(key)) continue;
    // restoreRevision acts on the newest deletion of a path, so older rows never stand in for it.
    seen.add(key);
    if (!canReadPageChain(principal, space, memberRole, row, grantsByDocument, liveById, row.path, 'manage')) continue;
    out.push({
      path: row.path,
      version: row.version,
      updatedAt: row.updatedAt.toISOString(),
      lastActor: rowToActor(row.updatedByType, row.updatedById, row.updatedByName),
    });
  }
  return out;
}

export interface TreeNode {
  type: 'folder' | 'page';
  name: string;
  path: string;
  title: string;
  version?: number;
  parentId?: string | null;
  url?: string;
  children?: TreeNode[];
}

/**
 * Returns the space tree ordered by `folder_meta` and pruned to `principal.pathPrefixes`.
 * Queries ONLY metadata columns (`documents.id, path, title, version`) — NEVER `documents.content`.
 */
export async function getTree(
  principal: Principal,
  folder = '',
  spaceSlug?: string,
  options?: SpaceCallbackOptions,
): Promise<TreeNode[]> {
  const db = await ensureDbReady();
  const { space, folder: start } = await authorizeFolder(
    db,
    principal,
    'read',
    folder,
    spaceSlug,
    options,
  );

  if (start !== '' && !canAccessFolderInSpace(principal, space.id, start)) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }

  const [docRows, metaRows] = await Promise.all([
    db
      .select({
        id: schema.documents.id,
        parentId: schema.documents.parentId,
        accessMode: schema.documents.accessMode,
        path: schema.documents.path,
        title: schema.documents.title,
        version: schema.documents.version,
      })
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)))
      .orderBy(asc(schema.documents.path)),
    db
      .select({
        folder: schema.folderMeta.folder,
        meta: schema.folderMeta.meta,
      })
      .from(schema.folderMeta)
      .where(eq(schema.folderMeta.spaceId, space.id)),
  ]);

  const permissionMap = await listPagePermissionsForSpace(db, space.id);
  const memberRole = await getPrincipalMemberRole(db, principal, space.id);
  const documentsById = new Map(docRows.map((row) => [row.id, { id: row.id, spaceId: space.id, parentId: row.parentId, accessMode: row.accessMode, path: row.path }]));
  const visiblePages = docRows.filter(
    (row) =>
      isPathAllowedInSpace(principal, space.id, row.path) &&
      (!start || row.path.startsWith(`${start}/`)) &&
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

  const metaByFolder = new Map<string, { title?: string; pages?: string[] }>();
  for (const row of metaRows) {
    if (!canAccessFolderInSpace(principal, space.id, row.folder)) continue;
    const clean = sanitizeFolderMeta(row.meta);
    metaByFolder.set(row.folder, {
      title: clean.title,
      pages: clean.pages,
    });
  }

  // Folder metadata alone must not tell a hidden or emptied folder apart from one that never existed.
  if (start !== '' && visiblePages.length === 0) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }

  const folderSet = new Set<string>();
  for (const page of visiblePages) {
    const parts = page.path.split('/');
    for (let i = 1; i < parts.length; i++) {
      folderSet.add(parts.slice(0, i).join('/'));
    }
  }
  const allFolders = [...folderSet].sort();

  function build(parent: string): TreeNode[] {
    const nodes: TreeNode[] = visiblePages
      .filter((page) => path.posix.dirname(page.path) === (parent || '.'))
      .map((page) => ({
        type: 'page',
        name: path.posix.basename(page.path).replace(/\.mdx?$/i, ''),
        path: page.path,
        title: page.title || path.posix.basename(page.path).replace(/\.mdx?$/i, ''),
        version: page.version,
        parentId: page.parentId,
        url: spaceDocUrl(page.path, space.slug),
      }));

    for (const child of allFolders.filter((entry) => path.posix.dirname(entry) === (parent || '.'))) {
      const children = build(child);
      if (children.length === 0) continue;
      const meta = metaByFolder.get(child);
      const name = path.posix.basename(child);
      nodes.push({
        type: 'folder',
        name,
        path: child,
        title: meta?.title ?? name,
        children,
      });
    }

    const order = metaByFolder.get(parent)?.pages ?? [];
    const rank = (node: TreeNode) => {
      const index = order.indexOf(node.name);
      if (index >= 0) return index;
      const rest = order.indexOf('...');
      return rest >= 0 ? rest : order.length;
    };

    return nodes.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  }

  return build(start);
}

export interface PageHierarchyNode {
  id: string;
  parentId: string | null;
  path: string;
  title: string;
  version: number;
  url: string;
}

/** Lists visible direct child pages while keeping the existing path tree compatible. */
export async function listPageChildren(
  principal: Principal,
  parentId: string | null,
  spaceSlug = DEFAULT_SPACE_SLUG,
  options?: SpaceCallbackOptions,
): Promise<PageHierarchyNode[]> {
  const db = await ensureDbReady();
  const { space, memberRole } = await resolveAuthorizedSpaceWithRole(db, principal, spaceSlug, 'read', options);
  const permissionMap = await listPagePermissionsForSpace(db, space.id);
  if (parentId) {
    assertNoNul(parentId, 'Parent page ID');
  }
  const [parent] = parentId
    ? await db
        .select({ id: schema.documents.id, parentId: schema.documents.parentId, accessMode: schema.documents.accessMode, path: schema.documents.path })
        .from(schema.documents)
        .where(and(eq(schema.documents.id, parentId), eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)))
        .limit(1)
    : [];
  if (parentId && (!parent || !canReadPage(principal, space, memberRole, { ...parent, spaceId: space.id }, permissionMap.get(parentId) ?? [], parent.path))) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
  const rows = await db
    .select({
      id: schema.documents.id,
      parentId: schema.documents.parentId,
      accessMode: schema.documents.accessMode,
      path: schema.documents.path,
      title: schema.documents.title,
      version: schema.documents.version,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)))
    .orderBy(asc(schema.documents.path));
  const documentsById = new Map(rows.map((row) => [row.id, { id: row.id, spaceId: space.id, parentId: row.parentId, accessMode: row.accessMode, path: row.path }]));
  if (parentId && (!parent || !canReadPageChain(principal, space, memberRole, documentsById.get(parentId)!, permissionMap, documentsById, parent.path))) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  return rows
    .filter((row) =>
      (parentId ? row.parentId === parentId : row.parentId === null) &&
      isPathAllowedInSpace(principal, space.id, row.path) &&
      canReadPageChain(principal, space, memberRole, documentsById.get(row.id)!, permissionMap, documentsById, row.path),
    )
    .map((row) => ({
      id: row.id,
      parentId: row.parentId,
      path: row.path,
      title: row.title,
      version: row.version,
      url: spaceDocUrl(row.path, space.slug),
    }));
}

/** Returns visible ancestors from the space root to a page, with uniform 404s for hidden parents. */
export async function getPageBreadcrumbs(
  principal: Principal,
  documentId: string,
  spaceSlug = DEFAULT_SPACE_SLUG,
  options?: SpaceCallbackOptions,
): Promise<PageHierarchyNode[]> {
  assertNoNul(documentId, 'Document ID');
  const db = await ensureDbReady();
  const { space, memberRole } = await resolveAuthorizedSpaceWithRole(db, principal, spaceSlug, 'read', options);
  const rows = await db
    .select({
      id: schema.documents.id,
      parentId: schema.documents.parentId,
      accessMode: schema.documents.accessMode,
      path: schema.documents.path,
      title: schema.documents.title,
      version: schema.documents.version,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const permissionMap = await listPagePermissionsForSpace(db, space.id);
  const result: PageHierarchyNode[] = [];
  const seen = new Set<string>();
  let current = byId.get(documentId);
  if (!current) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  while (current) {
    if (seen.has(current.id)) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    seen.add(current.id);
    if (!isPathAllowedInSpace(principal, space.id, current.path) || !canReadPage(
      principal,
      space,
      memberRole,
      { id: current.id, spaceId: space.id, accessMode: current.accessMode },
      permissionMap.get(current.id) ?? [],
      current.path,
    )) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    result.push({
      id: current.id,
      parentId: current.parentId,
      path: current.path,
      title: current.title,
      version: current.version,
      url: spaceDocUrl(current.path, space.slug),
    });
    current = current.parentId ? byId.get(current.parentId) : undefined;
    if (current === undefined && result[result.length - 1].parentId) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
  }
  return result.reverse();
}

export const MAX_BATCH_WRITE_OPS = 20;
export const MAX_BATCH_WRITE_BYTES = 2 * 1024 * 1024;

export type BatchWriteNormalizedAction =
  | 'create'
  | 'patch_section'
  | 'replace'
  | 'update_frontmatter';

export type BatchWriteOperation =
  | {
      action: 'create_doc';
      space?: string;
      path: string;
      title?: string;
      description?: string;
      content: string;
      summary?: string;
    }
  | {
      action: 'create';
      space?: string;
      path: string;
      title?: string;
      description?: string;
      content: string;
      summary?: string;
    }
  | {
      action: 'patch_section';
      space?: string;
      path: string;
      heading: string;
      content: string;
      mode?: PatchMode;
      expectedVersion: number;
      summary?: string;
    }
  | {
      action: 'replace_doc';
      space?: string;
      path: string;
      content: string;
      expectedVersion: number;
      summary?: string;
    }
  | {
      action: 'replace';
      space?: string;
      path: string;
      content: string;
      expectedVersion: number;
      summary?: string;
    }
  | {
      action: 'update_frontmatter';
      space?: string;
      path: string;
      set?: Record<string, unknown>;
      unset?: string[];
      expectedVersion: number;
      summary?: string;
    };

function batchActionRequiresExpectedVersion(action: BatchWriteOperation['action']): boolean {
  return (
    action === 'patch_section' ||
    action === 'replace_doc' ||
    action === 'replace' ||
    action === 'update_frontmatter'
  );
}

export interface BatchWriteInput {
  space?: string;
  atomic?: boolean;
  summary?: string;
  operations: BatchWriteOperation[];
  viaMcp?: boolean;
}

export interface BatchWriteDirectItem {
  index: number;
  action: BatchWriteNormalizedAction;
  space: string;
  spaceId: string;
  path: string;
  url: string;
  docId: string;
  version: number;
}

export interface BatchWriteProposeItem {
  index: number;
  action: BatchWriteNormalizedAction;
  space: string;
  spaceId: string;
  path: string;
  proposalId: string;
  status: 'pending';
  baseVersion: number | null;
}

export interface BatchWriteChangedDoc {
  spaceId: string;
  spaceSlug: string;
  docId: string;
  path: string;
  version: number;
  event: 'doc.created' | 'doc.updated';
}

export type BatchWriteResult =
  | {
      mode: 'direct';
      count: number;
      results: BatchWriteDirectItem[];
      changedDocs: BatchWriteChangedDoc[];
    }
  | {
      mode: 'propose';
      count: number;
      proposalIds: string[];
      results: BatchWriteProposeItem[];
    };

function normalizeBatchAction(action: BatchWriteOperation['action']): BatchWriteNormalizedAction {
  if (action === 'create_doc' || action === 'create') return 'create';
  if (action === 'replace_doc' || action === 'replace') return 'replace';
  return action;
}

function buildCreateSource(op: { title?: string; description?: string; content: string }): string {
  return op.content.startsWith('---')
    ? op.content
    : `---\n${stringify({
        title: op.title,
        ...(op.description ? { description: op.description } : {}),
      })}---\n\n${op.content.trim()}\n`;
}

function applyFrontmatterChanges(
  currentContent: string,
  setMap?: Record<string, unknown>,
  unsetList?: string[],
): { next: string; changedKeys: string[] } {
  const { yaml, body } = splitFrontmatter(currentContent);
  const document = parseDocument(yaml);
  const changedKeys: string[] = [];

  if (setMap) {
    for (const [key, value] of Object.entries(setMap)) {
      changedKeys.push(key);
      if (value === null) document.delete(key);
      else document.set(key, value);
    }
  }
  if (unsetList) {
    for (const key of unsetList) {
      changedKeys.push(key);
      document.delete(key);
    }
  }

  const next = `---\n${document.toString()}---\n${body.startsWith('\n') ? '' : '\n'}${body}`;
  return { next, changedKeys };
}

/**
 * Atomically executes 1..20 document content mutations (`create_doc`/`create`, `patch_section`,
 * `replace_doc`/`replace`, `update_frontmatter`) inside a single PostgreSQL/PGlite database
 * transaction. Any authorization, path-guard, optimistic-lock, stem-conflict, or MDX validation
 * error rolls back the entire transaction so zero partial writes or partial proposals are persisted.
 */
export async function batchWriteDocs(
  principal: Principal,
  input: BatchWriteInput,
  options?: WriteOptions,
): Promise<BatchWriteResult> {
  return withRealtimeWrite(
    (live) =>
      roomPagesAt(
        principal,
        live,
        (Array.isArray(input.operations) ? input.operations : []).map((operation) => ({
          path: typeof operation?.path === 'string' ? operation.path : '',
          space: operation?.space ?? input.space,
        })),
      ),
    () => batchWriteDocsNow(principal, input, options),
  );
}

async function batchWriteDocsNow(
  principal: Principal,
  input: BatchWriteInput,
  options?: WriteOptions,
): Promise<BatchWriteResult> {
  assertNoNul(input.space, 'Space');
  assertNoNul(input.summary, 'Summary');
  assertNoNul(input.operations, 'Batch operations');

  if ((input.atomic as unknown) === false) {
    throw new DocsError('bad_request', 'batch_write only supports atomic: true');
  }

  if (!Array.isArray(input.operations) || input.operations.length < 1) {
    throw new DocsError('bad_request', 'batch_write requires between 1 and 20 operations');
  }
  if (input.operations.length > MAX_BATCH_WRITE_OPS) {
    throw new DocsError(
      'bad_request',
      `batch_write supports at most ${MAX_BATCH_WRITE_OPS} operations per call`,
    );
  }

  const totalBytes = Buffer.byteLength(JSON.stringify(input.operations), 'utf8');
  if (totalBytes > MAX_BATCH_WRITE_BYTES) {
    throw new DocsError('bad_request', 'batch_write payload exceeds 2 MiB limit');
  }

  for (let i = 0; i < input.operations.length; i++) {
    const op = input.operations[i];
    if ('expectedVersion' in op && op.expectedVersion !== undefined) {
      if (!Number.isSafeInteger(op.expectedVersion) || op.expectedVersion < 1) {
        throw new DocsError(
          'bad_request',
          `Operation #${i}: expectedVersion must be a positive integer`,
        );
      }
    }
    const requiresExpectedVersion = batchActionRequiresExpectedVersion(op.action);
    if (requiresExpectedVersion && !Number.isSafeInteger('expectedVersion' in op ? op.expectedVersion : undefined)) {
      throw new DocsError(
        'bad_request',
        `Operation #${i}: ${op.action} requires an integer expectedVersion`,
      );
    }
    if (op.action === 'update_frontmatter') {
      const hasSet = op.set !== undefined && Object.keys(op.set).length > 0;
      const hasUnset = Array.isArray(op.unset) && op.unset.length > 0;
      if (!hasSet && !hasUnset) {
        throw new DocsError(
          'bad_request',
          `Operation #${i}: update_frontmatter requires non-empty "set" or "unset"`,
        );
      }
    }
  }

  const viaMcp = options?.viaMcp ?? input.viaMcp;
  const batchSummary = input.summary?.trim().slice(0, 240) || undefined;
  const db = await ensureDbReady();

  let authorizedSpaceIds: string[] = [];
  const postCommitEvents: SpaceWebhookEventPayload[] = [];
  let queued: QueuedWebhookEvents | undefined;

  try {
    const result = await db.transaction(async (tx): Promise<BatchWriteResult> => {
      postCommitEvents.length = 0;
      const visibleSpaces = await listVisibleSpaceSlugs(principal, tx);

      // 1. Resolve target (spaceSlug, docPath) for every op and look up space IDs.
      const slugCache = new Map<string, string>();
      const resolvedOps: Array<{
        index: number;
        op: BatchWriteOperation;
        action: BatchWriteNormalizedAction;
        explicitSpace: string | undefined;
        spaceId: string;
        spaceSlug: string;
        docPath: string;
      }> = [];

      for (let i = 0; i < input.operations.length; i++) {
        const op = input.operations[i];
        const action = normalizeBatchAction(op.action);
        const explicitSpace = op.space?.trim() || input.space?.trim() || undefined;
        const parsed = resolveSpaceDocTarget(op.path, visibleSpaces, explicitSpace);

        if (!parsed.matchedSpace) {
          if (principal.kind === 'api_key' && principal.spaceIds.length > 1) {
            throw new DocsError('not_found', NOT_FOUND_MESSAGE);
          }
          if (action === 'create' && parsed.hasSlash && parsed.firstSegment) {
            if (!visibleSpaces.includes(DEFAULT_SPACE_SLUG)) {
              throw new DocsError('not_found', NOT_FOUND_MESSAGE);
            }
            if (!(await isExistingMainTopLevelFolder(tx, parsed.firstSegment))) {
              throw new DocsError('not_found', NOT_FOUND_MESSAGE);
            }
          }
        }

        const slug = normalizeSpaceSlug(parsed.spaceSlug);
        let spaceId = slugCache.get(slug);
        if (!spaceId) {
          const [foundSpace] = await tx
            .select({ id: schema.spaces.id })
            .from(schema.spaces)
            .where(eq(schema.spaces.slug, slug))
            .limit(1);
          if (!foundSpace) {
            throw new DocsError('not_found', NOT_FOUND_MESSAGE);
          }
          spaceId = foundSpace.id;
          slugCache.set(slug, spaceId);
        }

        resolvedOps.push({
          index: i,
          op,
          action,
          explicitSpace,
          spaceId,
          spaceSlug: slug,
          docPath: parsed.path,
        });
      }

      // 2. Deterministic lock ordering: lock all touched `spaces` rows ascending by `spaceId`.
      const sortedSpaceIds = [...new Set(resolvedOps.map((r) => r.spaceId))].sort();
      const lockedSpaces = new Map<string, SpaceRow>();
      for (const spaceId of sortedSpaceIds) {
        const [lockedSpace] = await tx
          .select()
          .from(schema.spaces)
          .where(eq(schema.spaces.id, spaceId))
          .for('no key update')
          .limit(1);
        if (!lockedSpace) {
          throw new DocsError('not_found', NOT_FOUND_MESSAGE);
        }
        const memberRole = await getPrincipalMemberRole(tx, principal, lockedSpace.id);
        if (!isSpaceVisibleToPrincipal(principal, lockedSpace, memberRole)) {
          throw new DocsError('not_found', NOT_FOUND_MESSAGE);
        }
        if (!canWriteSpaceWithRole(principal, lockedSpace, 'write', memberRole, viaMcp === true)) {
          if (
            !lockedSpace.allowMcpWrite &&
            principal.kind === 'api_key' &&
            intersectSpaceKeyScopes(
              principal,
              { ...lockedSpace, allowMcpWrite: true },
              memberRole,
              false,
            ).includes('write')
          ) {
            throw new DocsError('forbidden', 'API key write operations are disabled for this space', {
              requiredScope: 'write',
              allowMcpWrite: false,
            });
          }
          if (
            viaMcp === true &&
            !lockedSpace.allowMcpWrite &&
            canWriteSpaceWithRole(principal, lockedSpace, 'write', memberRole, false)
          ) {
            throw new DocsError('forbidden', 'MCP write operations are disabled for this space', {
              requiredScope: 'write',
              allowMcpWrite: false,
            });
          }
          throw new DocsError('forbidden', 'This principal lacks the "write" scope', {
            requiredScope: 'write',
          });
        }
        lockedSpaces.set(lockedSpace.id, lockedSpace);
      }

      // 3. Enforce per-space path prefixes and duplicate `<slug>/` prefix guard for every op.
      for (const item of resolvedOps) {
        const space = lockedSpaces.get(item.spaceId)!;
        assertWithinSpacePrefixes(space, item.docPath, principal);
        if (item.action === 'create') {
          await assertNoDuplicateSpacePrefix(
            tx,
            principal,
            space,
            item.docPath,
            item.explicitSpace,
            viaMcp,
          );
        }
      }

      const now = new Date();

      // A proposal-mode key writes the batch directly only when every operation is in its allowlist.
      let directTargets: Array<DirectWriteTarget & { spaceId: string }> | null = null;
      if (isProposeOnlyApiKey(principal)) {
        directTargets = [];
        for (const item of resolvedOps) {
          if (item.action === 'create') {
            directTargets.push({ spaceId: item.spaceId, documentId: null, path: item.docPath });
            continue;
          }
          const [row] = await tx
            .select({ id: schema.documents.id, path: schema.documents.path })
            .from(schema.documents)
            .where(
              and(
                eq(schema.documents.spaceId, item.spaceId),
                sql`lower(${schema.documents.path}) = lower(${item.docPath})`,
                isNull(schema.documents.deletedAt),
              ),
            )
            .limit(1);
          if (!row) {
            directTargets = null;
            break;
          }
          directTargets.push({ spaceId: item.spaceId, documentId: row.id, path: row.path });
        }
      }
      const batchDirect =
        directTargets !== null && (await directWriteAllowedTx(tx, principal, directTargets, { viaMcp, lock: true }));

      // 4A. Propose-only API keys: validate ALL operations in-tx, then atomically insert N pending proposals.
      if (isProposeOnlyApiKey(principal) && !batchDirect) {
        const [existingKey] = await tx
          .select({ id: schema.apiKeys.id })
          .from(schema.apiKeys)
          .where(eq(schema.apiKeys.id, principal.keyId))
          .limit(1);

        const createdStemsInBatch = new Set<string>();
        const targetedDocsInBatch = new Set<string>();
        const prepared: Array<{
          index: number;
          action: BatchWriteNormalizedAction;
          space: SpaceRow;
          documentId: string | null;
          path: string;
          title: string;
          targetHeading: string | null;
          baseVersion: number | null;
          proposedContent: string;
          summary: string;
        }> = [];

        for (const item of resolvedOps) {
          const space = lockedSpaces.get(item.spaceId)!;
          const op = item.op;
          const targetKey = `${space.id}\0${item.docPath.toLowerCase()}`;
          if (targetedDocsInBatch.has(targetKey)) {
            throw new DocsError(
              'bad_request',
              `Propose-mode batch_write cannot contain multiple operations targeting the same document "${space.slug}/${item.docPath}"`,
            );
          }
          targetedDocsInBatch.add(targetKey);

          if (op.action === 'create_doc' || op.action === 'create') {
            const source = buildCreateSource(op);
            const { data: fm } = validateDocument(source, formatOf(item.docPath));
            await assertStemFreeTx(tx, space.id, item.docPath);
            const stemKey = `${space.id}\0${item.docPath.replace(/\.mdx?$/i, '').toLowerCase()}`;
            if (createdStemsInBatch.has(stemKey)) {
              throw new DocsError('already_exists', `A document already exists at ${item.docPath}`);
            }
            createdStemsInBatch.add(stemKey);
            prepared.push({
              index: item.index,
              action: 'create',
              space,
              documentId: null,
              path: item.docPath,
              title: fm.title,
              targetHeading: null,
              baseVersion: null,
              proposedContent: source,
              summary: op.summary?.trim().slice(0, 240) || batchSummary || '批量新建页面',
            });
            continue;
          }

          const [row] = await tx
            .select()
            .from(schema.documents)
            .where(
              and(
                eq(schema.documents.spaceId, space.id),
                sql`lower(${schema.documents.path}) = lower(${item.docPath})`,
                isNull(schema.documents.deletedAt),
              ),
            )
            .limit(1);

          if (!row) {
            throw new DocsError('not_found', NOT_FOUND_MESSAGE);
          }
          assertWithinSpacePrefixes(space, row.path, principal);
          await assertPageAccess(
            tx,
            principal,
            space,
            await getPrincipalMemberRole(tx, principal, space.id),
            row,
            'edit',
            row.path,
          );
          checkVersion(
            principal,
            op.expectedVersion,
            row.version,
            row.path,
            row.content,
            batchActionRequiresExpectedVersion(op.action),
          );

          if (op.action === 'patch_section') {
            const { body } = splitFrontmatter(row.content);
            const format = formatOf(row.path);
            const sections = listSections(body, format);
            const section = findSection(sections, op.heading);
            const nextBody = patchSectionBody(body, section, op.content, op.mode ?? 'replace');
            const next = row.content.slice(0, row.content.length - body.length) + nextBody;
            const { data: fm } = validateDocument(next, format);

            const following = sections
              .filter((other) => other.start >= section.end)
              .map((other) => other.title);
            const remaining = listSections(nextBody, format).map((other) => other.title);
            const tail = remaining.slice(remaining.length - following.length);
            if (following.length > 0 && following.some((title, idx) => tail[idx] !== title)) {
              throw new DocsError(
                'invalid_content',
                'The new content would swallow the following sections, check for an unclosed code fence or comment',
              );
            }

            prepared.push({
              index: item.index,
              action: 'patch_section',
              space,
              documentId: row.id,
              path: row.path,
              title: fm.title,
              targetHeading: section.title,
              baseVersion: row.version,
              proposedContent: next,
              summary:
                op.summary?.trim().slice(0, 240) ||
                batchSummary ||
                sectionSummary(section.title, op.mode),
            });
          } else if (op.action === 'replace_doc' || op.action === 'replace') {
            const { data: fm } = validateDocument(op.content, formatOf(row.path));
            await assertRowPropertiesTx(tx, space.id, row.parentId, row.frontmatter, fm);
            prepared.push({
              index: item.index,
              action: 'replace',
              space,
              documentId: row.id,
              path: row.path,
              title: fm.title,
              targetHeading: null,
              baseVersion: row.version,
              proposedContent: op.content,
              summary: op.summary?.trim().slice(0, 240) || batchSummary || '批量替换',
            });
          } else {
            const { next, changedKeys } = applyFrontmatterChanges(row.content, op.set, op.unset);
            const { data: fm } = validateDocument(next, formatOf(row.path));
            await assertRowPropertiesTx(tx, space.id, row.parentId, row.frontmatter, fm);
            prepared.push({
              index: item.index,
              action: 'update_frontmatter',
              space,
              documentId: row.id,
              path: row.path,
              title: fm.title,
              targetHeading: null,
              baseVersion: row.version,
              proposedContent: next,
              summary:
                op.summary?.trim().slice(0, 240) ||
                batchSummary ||
                propertiesSummary(changedKeys),
            });
          }
        }

        const proposalIds: string[] = [];
        const results: BatchWriteProposeItem[] = [];
        for (const item of prepared) {
          const proposalId = `prop_${randomBytes(6).toString('hex')}`;
          await tx.insert(schema.proposals).values({
            id: proposalId,
            spaceId: item.space.id,
            documentId: item.documentId,
            path: item.path,
            title: item.title,
            targetHeading: item.targetHeading,
            action: item.action,
            baseVersion: item.baseVersion,
            proposedContent: item.proposedContent,
            summary: item.summary,
            status: 'pending',
            authorKeyId: existingKey ? existingKey.id : null,
            authorName: principal.keyName,
            createdAt: now,
          });
          await linkProposalAssetsTx(tx, {
            proposalId,
            spaceId: item.space.id,
            spaceSlug: item.space.slug,
            principal,
            content: item.proposedContent,
          });
          proposalIds.push(proposalId);
          results.push({
            index: item.index,
            action: item.action,
            space: item.space.slug,
            spaceId: item.space.id,
            path: item.path,
            proposalId,
            status: 'pending',
            baseVersion: item.baseVersion,
          });
          postCommitEvents.push({
            spaceId: item.space.id,
            spaceSlug: item.space.slug,
            event: 'proposal.created',
            actor: principal.actor,
            data: {
              proposalId,
              path: item.path,
              action: item.action,
              baseVersion: item.baseVersion,
              status: 'pending',
            },
          });
        }

        authorizedSpaceIds = sortedSpaceIds;
        queued = await enqueueWebhookEventsTx(tx, postCommitEvents);
        return {
          mode: 'propose',
          count: results.length,
          proposalIds,
          results,
        };
      }

      // 4B. Direct mode: pre-lock existing target documents in deterministic `(spaceId, lower(path))`
      // order and pre-lock ancestor `folder_meta` rows for creates to avoid deadlocks.
      const existingDocTargets = new Map<string, { spaceId: string; lowerPath: string }>();
      const folderMetaTargets: Array<{ spaceId: string; folder: string }> = [];

      for (const item of resolvedOps) {
        if (item.action === 'create') {
          for (const ancestor of ancestorEntriesForDoc(item.docPath)) {
            folderMetaTargets.push({ spaceId: item.spaceId, folder: ancestor.folder });
          }
        } else {
          const key = `${item.spaceId}\0${item.docPath.toLowerCase()}`;
          existingDocTargets.set(key, {
            spaceId: item.spaceId,
            lowerPath: item.docPath.toLowerCase(),
          });
        }
      }

      const sortedDocTargets = [...existingDocTargets.values()].sort((a, b) =>
        `${a.spaceId}\0${a.lowerPath}`.localeCompare(`${b.spaceId}\0${b.lowerPath}`),
      );
      for (const target of sortedDocTargets) {
        await tx
          .select({ id: schema.documents.id })
          .from(schema.documents)
          .where(
            and(
              eq(schema.documents.spaceId, target.spaceId),
              sql`lower(${schema.documents.path}) = ${target.lowerPath}`,
              isNull(schema.documents.deletedAt),
            ),
          )
          .for('update')
          .limit(1);
      }

      const lockedMeta =
        folderMetaTargets.length > 0
          ? await lockFolderMetaRowsTx(tx, folderMetaTargets)
          : new Map<string, FolderMetaRow>();

      const results: BatchWriteDirectItem[] = [];
      const changedDocs: BatchWriteChangedDoc[] = [];

      for (const item of resolvedOps) {
        const space = lockedSpaces.get(item.spaceId)!;
        const op = item.op;

        if (op.action === 'create_doc' || op.action === 'create') {
          const source = buildCreateSource(op);
          const { data: fm } = validateDocument(source, formatOf(item.docPath));
          const description = typeof fm.description === 'string' ? fm.description : '';
          const contentHash = hashContent(source);

          await assertStemFreeTx(tx, space.id, item.docPath);

          const stem = item.docPath.replace(/\.mdx?$/i, '').toLowerCase();
          const mdPath = `${stem}.md`;
          const mdxPath = `${stem}.mdx`;

          const [docMaxRow] = await tx
            .select({ maxVer: sql<number>`coalesce(max(${schema.documents.version}), 0)::int` })
            .from(schema.documents)
            .where(
              and(
                eq(schema.documents.spaceId, space.id),
                sql`lower(${schema.documents.path}) IN (${mdPath}, ${mdxPath})`,
              ),
            );
          const [revMaxRow] = await tx
            .select({ maxVer: sql<number>`coalesce(max(${schema.revisions.version}), 0)::int` })
            .from(schema.revisions)
            .where(
              and(
                eq(schema.revisions.spaceId, space.id),
                sql`lower(${schema.revisions.path}) IN (${mdPath}, ${mdxPath})`,
              ),
            );

          const maxHistoricalVersion = Math.max(docMaxRow?.maxVer ?? 0, revMaxRow?.maxVer ?? 0);
          const startVersion = maxHistoricalVersion > 0 ? maxHistoricalVersion + 1 : 1;
          const docId = newDocId();

          try {
            await tx.insert(schema.documents).values({
              id: docId,
              spaceId: space.id,
              path: item.docPath,
              title: fm.title,
              description,
              content: source,
              frontmatter: fm,
              contentHash,
              version: startVersion,
              updatedByType: principal.actor.type,
              updatedById: principal.actor.id,
              updatedByName: principal.actor.name,
              createdAt: now,
              updatedAt: now,
              deletedAt: null,
            });
          } catch (error) {
            if (isUniqueViolation(error)) {
              throw new DocsError('already_exists', `A document already exists at ${item.docPath}`);
            }
            throw error;
          }

          await insertRevisionTx(tx, {
            spaceId: space.id,
            documentId: docId,
            path: item.docPath,
            title: fm.title,
            description,
            content: source,
            frontmatter: fm,
            contentHash,
            version: startVersion,
            action: 'create',
            summary: op.summary?.trim().slice(0, 240) || batchSummary || '批量新建页面',
            actor: principal.actor,
            createdAt: now,
          });

          await ensureListedTx(tx, space.id, item.docPath, now, lockedMeta);
          await promoteDirectWriteAssetsTx(tx, principal, space, source, docId);
          await releaseRedirectsTx(tx, space.id, [item.docPath]);

          results.push({
            index: item.index,
            action: 'create',
            space: space.slug,
            spaceId: space.id,
            path: item.docPath,
            url: spaceDocUrl(item.docPath, space.slug),
            docId,
            version: startVersion,
          });
          changedDocs.push({
            spaceId: space.id,
            spaceSlug: space.slug,
            docId,
            path: item.docPath,
            version: startVersion,
            event: 'doc.created',
          });
          postCommitEvents.push({
            spaceId: space.id,
            spaceSlug: space.slug,
            event: 'doc.created',
            actor: principal.actor,
            data: {
              path: item.docPath,
              title: fm.title,
              version: startVersion,
            },
          });
          continue;
        }

        // Existing document updates: `patch_section`, `replace_doc`/`replace`, `update_frontmatter`
        const [row] = await tx
          .select()
          .from(schema.documents)
          .where(
            and(
              eq(schema.documents.spaceId, space.id),
              sql`lower(${schema.documents.path}) = lower(${item.docPath})`,
              isNull(schema.documents.deletedAt),
            ),
          )
          .for('update')
          .limit(1);

        if (!row) {
          throw new DocsError('not_found', NOT_FOUND_MESSAGE);
        }
        assertWithinSpacePrefixes(space, row.path, principal);
        await assertPageAccess(
          tx,
          principal,
          space,
          await getPrincipalMemberRole(tx, principal, space.id),
          row,
          'edit',
          row.path,
        );
        checkVersion(
          principal,
          op.expectedVersion,
          row.version,
          row.path,
          row.content,
          batchActionRequiresExpectedVersion(op.action),
        );

        let nextContent: string;
        let nextFm: ReturnType<typeof validateDocument>['data'];
        let revAction: 'patch_section' | 'replace' | 'update_frontmatter';
        let revSummary: string;

        if (op.action === 'patch_section') {
          const { body } = splitFrontmatter(row.content);
          const format = formatOf(row.path);
          const sections = listSections(body, format);
          const section = findSection(sections, op.heading);
          const nextBody = patchSectionBody(body, section, op.content, op.mode ?? 'replace');
          nextContent = row.content.slice(0, row.content.length - body.length) + nextBody;
          nextFm = validateDocument(nextContent, format).data;

          const following = sections
            .filter((other) => other.start >= section.end)
            .map((other) => other.title);
          const remaining = listSections(nextBody, format).map((other) => other.title);
          const tail = remaining.slice(remaining.length - following.length);
          if (following.length > 0 && following.some((title, idx) => tail[idx] !== title)) {
            throw new DocsError(
              'invalid_content',
              'The new content would swallow the following sections, check for an unclosed code fence or comment',
            );
          }

          revAction = 'patch_section';
          revSummary =
            op.summary?.trim().slice(0, 240) ||
            batchSummary ||
            sectionSummary(section.title, op.mode);
        } else if (op.action === 'replace_doc' || op.action === 'replace') {
          nextContent = op.content;
          nextFm = validateDocument(nextContent, formatOf(row.path)).data;
          revAction = 'replace';
          revSummary = op.summary?.trim().slice(0, 240) || batchSummary || '批量替换';
        } else {
          const { next, changedKeys } = applyFrontmatterChanges(row.content, op.set, op.unset);
          nextContent = next;
          nextFm = validateDocument(nextContent, formatOf(row.path)).data;
          revAction = 'update_frontmatter';
          revSummary =
            op.summary?.trim().slice(0, 240) ||
            batchSummary ||
            propertiesSummary(changedKeys);
        }
        await assertRowPropertiesTx(tx, space.id, row.parentId, row.frontmatter, nextFm);

        const nextVersion = row.version + 1;
        const description = typeof nextFm.description === 'string' ? nextFm.description : '';
        const contentHash = hashContent(nextContent);

        const updated = await tx
          .update(schema.documents)
          .set({
            title: nextFm.title,
            description,
            content: nextContent,
            frontmatter: nextFm,
            contentHash,
            version: nextVersion,
            updatedByType: principal.actor.type,
            updatedById: principal.actor.id,
            updatedByName: principal.actor.name,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.documents.id, row.id),
              eq(schema.documents.version, row.version),
              isNull(schema.documents.deletedAt),
            ),
          )
          .returning({ id: schema.documents.id });

        if (updated.length === 0) {
          checkVersion(principal, op.expectedVersion ?? row.version, row.version + 1, row.path, row.content);
        }

        await insertRevisionTx(tx, {
          spaceId: space.id,
          documentId: row.id,
          path: row.path,
          title: nextFm.title,
          description,
          content: nextContent,
          frontmatter: nextFm,
          contentHash,
          version: nextVersion,
          action: revAction,
          summary: revSummary,
          actor: principal.actor,
          createdAt: now,
        });
        await promoteDirectWriteAssetsTx(tx, principal, space, nextContent, row.id);

        results.push({
          index: item.index,
          action: revAction,
          space: space.slug,
          spaceId: space.id,
          path: row.path,
          url: spaceDocUrl(row.path, space.slug),
          docId: row.id,
          version: nextVersion,
        });
        changedDocs.push({
          spaceId: space.id,
          spaceSlug: space.slug,
          docId: row.id,
          path: row.path,
          version: nextVersion,
          event: 'doc.updated',
        });
        postCommitEvents.push({
          spaceId: space.id,
          spaceSlug: space.slug,
          event: 'doc.updated',
          actor: principal.actor,
          data: {
            path: row.path,
            title: nextFm.title,
            version: nextVersion,
          },
        });
      }

      for (const spaceId of sortedSpaceIds) {
        const createdIds = results
          .filter((entry) => entry.action === 'create' && entry.spaceId === spaceId)
          .map((entry) => entry.docId);
        await attachToDirectoryPagesTx(tx, lockedSpaces.get(spaceId)!, createdIds, {
          principal,
          memberRole: await getPrincipalMemberRole(tx, principal, spaceId),
        });
        await bumpSpaceStatsTx(tx, spaceId, now);
      }

      authorizedSpaceIds = sortedSpaceIds;
      queued = await enqueueWebhookEventsTx(tx, postCommitEvents);
      return {
        mode: 'direct',
        count: results.length,
        results,
        changedDocs,
      };
    });

    for (const spaceId of authorizedSpaceIds) {
      options?.onAuthorizedSpace?.(spaceId);
      realtimePagesChanged(spaceId);
    }

    void dispatchQueuedWebhookEvents(queued);
    for (const event of postCommitEvents) {
      if (event.event === 'proposal.created') await notifyProposalChange(String(event.data.proposalId));
    }

    return result;
  } catch (error) {
    if (error instanceof DocsError) throw error;
    if (isDeadlockError(error)) {
      throw new DocsError('version_conflict', 'Concurrent modification conflict; please retry');
    }
    throw error;
  }
}
