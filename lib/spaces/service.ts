import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { assetPurgeAfter, queueAssetPurges } from '@/lib/assets/retention';
import { getAssetStorageDriver } from '@/lib/assets/storage';
import { principalAuditActor, recordAuditEventSafe } from '@/lib/audit/service';
import { sanitizeErrorForLog } from '@/lib/auth/guard';
import { normalizeEmail } from '@/lib/auth/setup';
import {
  ANONYMOUS_PRINCIPAL,
  canAssignSpaceRole,
  canManageSpace,
  canReadSpaceWithRole,
  effectiveSpaceRole,
  isAdminRole,
  isValidSpaceRole,
  isValidSpaceVisibility,
  isValidUserRole,
  type Principal,
  type SpaceRole,
  type SpaceVisibility,
  type UserPrincipal,
  type UserRole,
  type GrantSource,
} from '@/lib/auth/types';
import {
  DEFAULT_SPACE_ID,
  DEFAULT_SPACE_SLUG,
  ensureDbReady,
  schema,
  type AppDbOrTx,
  type AppTx,
} from '@/lib/db';
import type { SpaceRow } from '@/lib/db/schema';
import { docsDir, SPACE_SLUG_REGEX, validateSpaceSlug } from '@/lib/docs/paths';
import { spacesWithRestrictedPages, visibleSpaceTotals } from '@/lib/docs/space-totals';
import { DocsError } from '@/lib/errors';
import { isExpired, parseExpiresAt } from '@/lib/governance/expiry';
import { realtimeAccessChanged } from '@/lib/realtime/hooks';

export const SPACE_NOT_FOUND_MESSAGE = 'Document or space not found';

export interface SpaceSummary {
  id: string;
  slug: string;
  name: string;
  description: string;
  visibility: SpaceVisibility;
  allowMcpWrite: boolean;
  blockEditor: boolean;
  createdBy?: string | null;
  version: number;
  docCount: number;
  memberCount?: number;
  myRole: SpaceRole | null;
  canManage: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SpaceMemberItem {
  userId: string;
  name: string;
  email: string;
  siteRole: UserRole;
  role: SpaceRole;
  isSiteOwner: boolean;
  source: GrantSource;
  expiresAt: string | null;
  expired: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AvailableSpaceUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
}

export interface CreateSpaceInput {
  slug: string;
  name: string;
  description?: string;
  visibility?: SpaceVisibility;
  allowMcpWrite?: boolean;
}

export interface UpdateSpaceInput {
  name?: string;
  description?: string;
  visibility?: SpaceVisibility;
  allowMcpWrite?: boolean;
  blockEditor?: boolean;
}

export interface AddSpaceMemberInput {
  userId?: string;
  email?: string;
  role: SpaceRole;
  expiresAt?: string | null;
}

export interface UpdateSpaceMemberOptions {
  /** ISO date; `null` removes the expiry; omitted keeps it. */
  expiresAt?: string | null;
  /** `'oidc'` hands a membership that a mapped group still covers back to the synchronizer. */
  source?: 'oidc';
}

/** Internal synchronization hook used by the PostgreSQL lock regression test. */
export interface AddSpaceMemberTestHooks {
  onPrecheckComplete?: () => void;
}

/** Internal synchronization hook used by the PostgreSQL lock regression test. */
export interface RemoveSpaceMemberTestHooks {
  onLocked?: () => Promise<void> | void;
}

const ROLE_ORDER: Record<SpaceRole, number> = {
  owner: 0,
  admin: 1,
  editor: 2,
  viewer: 3,
};

function notFoundError(): DocsError {
  return new DocsError('not_found', SPACE_NOT_FOUND_MESSAGE);
}

function isPgErrorCode(error: unknown, targetCode: string): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth += 1) {
    const err = current as { code?: unknown; cause?: unknown };
    if (err.code === targetCode) return true;
    current = err.cause;
  }
  return false;
}

function isUniqueViolation(error: unknown): boolean {
  return isPgErrorCode(error, '23505');
}

function isDeadlockError(error: unknown): boolean {
  return isPgErrorCode(error, '40P01');
}

function mapSpaceDbError(error: unknown): never {
  if (isDeadlockError(error)) {
    throw new DocsError('version_conflict', 'Concurrent modification conflict; please retry');
  }
  throw error;
}

function isDeletedSpacePathPrefix(rawPrefix: string, deletedSpaceId: string): boolean {
  return rawPrefix.startsWith(`space:${deletedSpaceId}:`);
}

function normalizeLookupSlug(slug: string): string | null {
  if (typeof slug !== 'string' || slug.includes('\0')) return null;
  const normalized = slug.trim().toLowerCase();
  if (!SPACE_SLUG_REGEX.test(normalized)) return null;
  return normalized;
}

function validateSpaceName(input: unknown): string {
  if (typeof input !== 'string' || input.includes('\0')) {
    throw new DocsError('bad_request', 'Space name must be 1 to 80 printable characters');
  }
  const normalized = input.trim();
  if (normalized.length < 1 || normalized.length > 80 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new DocsError('bad_request', 'Space name must be 1 to 80 printable characters');
  }
  return normalized;
}

function validateSpaceDescription(input: unknown): string {
  if (typeof input !== 'string' || input.includes('\0')) {
    throw new DocsError('bad_request', 'Space description must be at most 300 characters without NUL bytes');
  }
  const normalized = input.trim();
  if (normalized.length > 300 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(normalized)) {
    throw new DocsError('bad_request', 'Space description must be at most 300 characters without control characters');
  }
  return normalized;
}

function validateVisibility(input: unknown): SpaceVisibility {
  if (!isValidSpaceVisibility(input)) {
    throw new DocsError('bad_request', 'Visibility must be "public", "internal", or "private"');
  }
  return input;
}

function validateAllowMcpWrite(input: unknown): boolean {
  if (typeof input !== 'boolean') {
    throw new DocsError('bad_request', '"allowMcpWrite" must be a boolean');
  }
  return input;
}

function validateBlockEditor(input: unknown): boolean {
  if (typeof input !== 'boolean') {
    throw new DocsError('bad_request', '"blockEditor" must be a boolean');
  }
  return input;
}

function validateUserId(input: unknown): string {
  if (typeof input !== 'string' || input.includes('\0')) {
    throw new DocsError('bad_request', '"userId" must be a non-empty string');
  }
  const trimmed = input.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new DocsError('bad_request', '"userId" must be a non-empty string');
  }
  return trimmed;
}

function buildSpaceSummary(
  space: SpaceRow,
  principal: Principal,
  memberRole: SpaceRole | null,
  counts: { docCount: number; memberCount?: number; version?: number; updatedAt?: string },
): SpaceSummary {
  const summary: SpaceSummary = {
    id: space.id,
    slug: space.slug,
    name: space.name,
    description: space.description,
    visibility: space.visibility,
    allowMcpWrite: space.allowMcpWrite,
    blockEditor: space.blockEditor,
    version: counts.version ?? space.version,
    docCount: counts.docCount,
    myRole: principal.kind === 'user' ? effectiveSpaceRole(principal.role, memberRole) : null,
    canManage: canManageSpace(principal, memberRole),
    createdAt: space.createdAt.toISOString(),
    updatedAt: counts.updatedAt ?? space.updatedAt.toISOString(),
  };

  // Security hygiene: never expose creator user ID or member count to anonymous callers.
  if (principal.kind !== 'anonymous') {
    summary.createdBy = space.createdBy ?? null;
    summary.memberCount = counts.memberCount ?? 0;
  }

  return summary;
}

/**
 * Global lock order Step 1: lock the target `spaces` row FIRST, then re-read the
 * actor's live `user` record (active + live site role) and live `space_members` role.
 */
async function loadLockedSpaceAndActorRoleTx(
  tx: AppTx,
  actor: UserPrincipal,
  slug: string,
  lockMode: 'update' | 'no key update',
): Promise<{ space: SpaceRow; liveActor: UserPrincipal; memberRole: SpaceRole | null }> {
  const normalizedSlug = normalizeLookupSlug(slug);
  if (!normalizedSlug) {
    throw notFoundError();
  }

  const [space] = await tx
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.slug, normalizedSlug))
    .limit(1)
    .for(lockMode);

  if (!space) {
    throw notFoundError();
  }

  const [liveUser] = await tx
    .select({
      role: schema.user.role,
      disabledAt: schema.user.disabledAt,
    })
    .from(schema.user)
    .where(eq(schema.user.id, actor.userId))
    .limit(1);

  if (!liveUser || liveUser.disabledAt !== null) {
    if (!canReadSpaceWithRole(ANONYMOUS_PRINCIPAL, space, null)) {
      throw notFoundError();
    }
    throw new DocsError('unauthorized', 'Sign in with your account first');
  }

  const liveSiteRole: UserRole = isValidUserRole(liveUser.role) ? liveUser.role : 'member';
  const liveActor: UserPrincipal = {
    ...actor,
    role: liveSiteRole,
  };

  const [memberRow] = await tx
    .select({ role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(
      and(
        eq(schema.spaceMembers.spaceId, space.id),
        eq(schema.spaceMembers.userId, actor.userId),
      ),
    )
    .limit(1);

  const memberRole = memberRow && isValidSpaceRole(memberRow.role) ? memberRow.role : null;

  if (!canReadSpaceWithRole(liveActor, space, memberRole)) {
    throw notFoundError();
  }

  return { space, liveActor, memberRole };
}

async function getMemberRole(
  db: AppDbOrTx,
  spaceId: string,
  principal: Principal,
): Promise<SpaceRole | null> {
  if (principal.kind === 'anonymous') return null;
  const rows = await db
    .select({ role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(and(eq(schema.spaceMembers.spaceId, spaceId), eq(schema.spaceMembers.userId, principal.userId)))
    .limit(1);
  return rows[0]?.role ?? null;
}

async function loadReadableSpace(
  db: AppDbOrTx,
  principal: Principal,
  slug: string,
): Promise<{ space: SpaceRow; memberRole: SpaceRole | null }> {
  const normalizedSlug = normalizeLookupSlug(slug);
  if (!normalizedSlug) {
    throw notFoundError();
  }

  const [space] = await db
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.slug, normalizedSlug))
    .limit(1);

  if (!space) {
    throw notFoundError();
  }

  const memberRole = await getMemberRole(db, space.id, principal);
  if (!canReadSpaceWithRole(principal, space, memberRole)) {
    throw notFoundError();
  }

  return { space, memberRole };
}

async function loadSingleSpaceCounts(
  db: AppDbOrTx,
  spaceId: string,
  includeMemberCount = true,
): Promise<{ docCount: number; memberCount?: number }> {
  const [docRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, spaceId), isNull(schema.documents.deletedAt)));

  if (!includeMemberCount) {
    return { docCount: Number(docRow?.count ?? 0) };
  }

  const [memberRow] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.spaceMembers)
    .innerJoin(schema.user, eq(schema.spaceMembers.userId, schema.user.id))
    .where(and(eq(schema.spaceMembers.spaceId, spaceId), isNull(schema.user.disabledAt)));

  return {
    docCount: Number(docRow?.count ?? 0),
    memberCount: Number(memberRow?.count ?? 0),
  };
}

/** Replaces the space-wide page count, version and change time for a reader who cannot see every page. */
export async function countsForReader<T extends { docCount: number }>(
  db: AppDbOrTx,
  principal: Principal,
  space: Pick<SpaceRow, 'id' | 'slug' | 'createdAt'>,
  counts: T,
  hasRestrictedPages?: boolean,
): Promise<T & { version?: number; updatedAt?: string }> {
  const visible = await visibleSpaceTotals(
    db,
    principal,
    space.id,
    async () => {
      // Loaded on demand: importing the docs service registers the starter content seed.
      const { summaries } = await import('@/lib/docs/service');
      return summaries(principal, '', space.slug).catch((error: unknown) => {
        if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) return [];
        throw error;
      });
    },
    hasRestrictedPages,
  );
  if (!visible) return counts;
  return {
    ...counts,
    docCount: visible.docCount,
    version: visible.version,
    updatedAt: visible.updatedAt ?? space.createdAt.toISOString(),
  };
}

async function countActiveSpaceOwnersTx(tx: AppTx, spaceId: string): Promise<number> {
  const [row] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(schema.spaceMembers)
    .innerJoin(schema.user, eq(schema.spaceMembers.userId, schema.user.id))
    .where(
      and(
        eq(schema.spaceMembers.spaceId, spaceId),
        eq(schema.spaceMembers.role, 'owner'),
        isNull(schema.user.disabledAt),
      ),
    );
  return Number(row?.count ?? 0);
}

/**
 * Verifies that `slug` exists and is readable by `principal`, throwing unified 404 otherwise.
 * Useful in HTTP routes to prevent existence oracles before checking authentication/body errors.
 */
export async function assertSpaceReadableForPrincipal(
  principal: Principal,
  slug: string,
): Promise<void> {
  const db = await ensureDbReady();
  await loadReadableSpace(db, principal, slug);
}

export async function listSpacesForPrincipal(principal: Principal): Promise<SpaceSummary[]> {
  const db = await ensureDbReady();

  const allSpaces = await db.select().from(schema.spaces);

  const memberRoleMap = new Map<string, SpaceRole>();
  if (principal.kind !== 'anonymous') {
    const memberships = await db
      .select({
        spaceId: schema.spaceMembers.spaceId,
        role: schema.spaceMembers.role,
      })
      .from(schema.spaceMembers)
      .where(eq(schema.spaceMembers.userId, principal.userId));
    for (const m of memberships) {
      memberRoleMap.set(m.spaceId, m.role);
    }
  }

  const visibleSpaces = allSpaces.filter((space) =>
    canReadSpaceWithRole(principal, space, memberRoleMap.get(space.id) ?? null),
  );

  visibleSpaces.sort((a, b) => {
    if (a.slug === DEFAULT_SPACE_SLUG) return -1;
    if (b.slug === DEFAULT_SPACE_SLUG) return 1;
    return a.slug.localeCompare(b.slug);
  });

  if (visibleSpaces.length === 0) return [];

  const docCountRows = await db
    .select({
      spaceId: schema.documents.spaceId,
      count: sql<number>`count(*)::int`,
    })
    .from(schema.documents)
    .where(isNull(schema.documents.deletedAt))
    .groupBy(schema.documents.spaceId);

  const docCountMap = new Map<string, number>(
    docCountRows.map((row) => [row.spaceId, Number(row.count)]),
  );

  let memberCountMap: Map<string, number> | null = null;
  if (principal.kind !== 'anonymous') {
    const memberCountRows = await db
      .select({
        spaceId: schema.spaceMembers.spaceId,
        count: sql<number>`count(*)::int`,
      })
      .from(schema.spaceMembers)
      .innerJoin(schema.user, eq(schema.spaceMembers.userId, schema.user.id))
      .where(isNull(schema.user.disabledAt))
      .groupBy(schema.spaceMembers.spaceId);

    memberCountMap = new Map<string, number>(
      memberCountRows.map((row) => [row.spaceId, Number(row.count)]),
    );
  }

  const restricted = await spacesWithRestrictedPages(
    db,
    visibleSpaces.map((space) => space.id),
  );
  return Promise.all(
    visibleSpaces.map(async (space) =>
      buildSpaceSummary(
        space,
        principal,
        memberRoleMap.get(space.id) ?? null,
        await countsForReader(
          db,
          principal,
          space,
          {
            docCount: docCountMap.get(space.id) ?? 0,
            ...(memberCountMap ? { memberCount: memberCountMap.get(space.id) ?? 0 } : {}),
          },
          restricted.has(space.id),
        ),
      ),
    ),
  );
}

export async function getSpaceForPrincipal(
  principal: Principal,
  slug: string,
): Promise<SpaceSummary> {
  const db = await ensureDbReady();
  const { space, memberRole } = await loadReadableSpace(db, principal, slug);
  const counts = await loadSingleSpaceCounts(db, space.id, principal.kind !== 'anonymous');
  return buildSpaceSummary(space, principal, memberRole, await countsForReader(db, principal, space, counts));
}

async function listStarterTopLevelNames(): Promise<Set<string>> {
  const names = new Set<string>();
  let entries;
  try {
    entries = await readdir(docsDir(), { withFileTypes: true });
  } catch {
    return names;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) {
      names.add(entry.name.toLowerCase());
    } else if (entry.isFile() && /\.(md|mdx)$/i.test(entry.name)) {
      names.add(entry.name.replace(/\.(md|mdx)$/i, '').toLowerCase());
    }
  }
  return names;
}

export async function createSpace(
  actor: UserPrincipal,
  input: CreateSpaceInput,
): Promise<SpaceSummary> {
  if (!isAdminRole(actor.role)) {
    throw new DocsError('forbidden', 'Only site owners and administrators can create spaces');
  }

  const slug = validateSpaceSlug(input.slug);
  const name = validateSpaceName(input.name);
  const description =
    input.description !== undefined ? validateSpaceDescription(input.description) : '';
  const visibility: SpaceVisibility =
    input.visibility !== undefined ? validateVisibility(input.visibility) : 'private';
  const allowMcpWrite: boolean =
    input.allowMcpWrite !== undefined ? validateAllowMcpWrite(input.allowMcpWrite) : true;

  const db = await ensureDbReady();
  const id = `space_${randomBytes(8).toString('hex')}`;
  const now = new Date();

  try {
    const inserted = await db.transaction(async (tx) => {
      // Prevent route collisions with existing top-level pages or folders in the default `main` space.
      const slugLower = slug.toLowerCase();
      const [conflictingDoc] = await tx
        .select({ id: schema.documents.id })
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.spaceId, DEFAULT_SPACE_ID),
            isNull(schema.documents.deletedAt),
            sql`(lower(${schema.documents.path}) = ${`${slugLower}.md`} OR lower(${schema.documents.path}) = ${`${slugLower}.mdx`} OR lower(${schema.documents.path}) LIKE ${`${slugLower}/%`})`,
          ),
        )
        .limit(1);

      if (conflictingDoc) {
        throw new DocsError(
          'already_exists',
          `Space slug "${slug}" conflicts with an existing page or directory in the "main" space`,
        );
      }

      const [conflictingFolder] = await tx
        .select({ folder: schema.folderMeta.folder })
        .from(schema.folderMeta)
        .where(
          and(
            eq(schema.folderMeta.spaceId, DEFAULT_SPACE_ID),
            sql`(lower(${schema.folderMeta.folder}) = ${slugLower} OR lower(${schema.folderMeta.folder}) LIKE ${`${slugLower}/%`})`,
          ),
        )
        .limit(1);

      if (conflictingFolder) {
        throw new DocsError(
          'already_exists',
          `Space slug "${slug}" conflicts with an existing directory in the "main" space`,
        );
      }

      // If `main` has not been seeded yet on a fresh instance and starter seeding is enabled,
      // also guard against top-level starter files/folders in `content/docs` so creating e.g.
      // `mcp` or `index` cannot clash later. When `NEXTSTIAN_SKIP_STARTER_SEED=1`, starter files
      // will never be seeded, so skip this guard even if `main` already has other live documents
      // (actual documents/folders already in `main` DB are still checked above).
      if (process.env.NEXTSTIAN_SKIP_STARTER_SEED !== '1') {
        const [mainSpace] = await tx
          .select({ seededAt: schema.spaces.seededAt })
          .from(schema.spaces)
          .where(eq(schema.spaces.id, DEFAULT_SPACE_ID))
          .limit(1);

        if (mainSpace && mainSpace.seededAt === null) {
          const starterNames = await listStarterTopLevelNames();
          if (starterNames.has(slugLower)) {
            throw new DocsError(
              'already_exists',
              `Space slug "${slug}" conflicts with a starter page or directory in the "main" space`,
            );
          }
        }
      }

      const [created] = await tx
        .insert(schema.spaces)
        .values({
          id,
          slug,
          name,
          description,
          visibility,
          allowMcpWrite,
          createdBy: actor.userId,
          version: 1,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      await tx.insert(schema.spaceStats).values({
        spaceId: created.id,
        version: 1,
        docCount: 0,
        revisionCount: 0,
        mcpCallCount: 0,
        contentSignature: '',
        updatedAt: now,
      });

      await tx.insert(schema.spaceMemberGrants).values({
        spaceId: created.id,
        userId: actor.userId,
        role: 'owner',
        createdAt: now,
        updatedAt: now,
      });

      return created;
    });

    await recordAuditEventSafe(db, {
      spaceId: inserted.id,
      ...principalAuditActor(actor),
      eventType: 'space.created',
      targetType: 'space',
      targetId: inserted.id,
      metadata: { slug: inserted.slug, visibility: inserted.visibility },
    });
    return buildSpaceSummary(inserted, actor, 'owner', { docCount: 0, memberCount: 1 });
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new DocsError('already_exists', `Space "${slug}" already exists`);
    }
    mapSpaceDbError(error);
  }
}

export async function updateSpace(
  actor: UserPrincipal,
  slug: string,
  input: UpdateSpaceInput,
): Promise<SpaceSummary> {
  const db = await ensureDbReady();

  // Check readability first (404) then management permission (403) before validating fields.
  const precheck = await loadReadableSpace(db, actor, slug);
  if (!canManageSpace(actor, precheck.memberRole)) {
    throw new DocsError('forbidden', 'You do not have permission to manage this space');
  }

  const nextName = input.name !== undefined ? validateSpaceName(input.name) : undefined;
  const nextDescription =
    input.description !== undefined ? validateSpaceDescription(input.description) : undefined;
  const nextVisibility =
    input.visibility !== undefined ? validateVisibility(input.visibility) : undefined;
  const nextAllowMcpWrite =
    input.allowMcpWrite !== undefined ? validateAllowMcpWrite(input.allowMcpWrite) : undefined;
  const nextBlockEditor =
    input.blockEditor !== undefined ? validateBlockEditor(input.blockEditor) : undefined;

  const now = new Date();

  try {
    const { previous, updated, liveActor, memberRole, counts } = await db.transaction(async (tx) => {
      const {
        space: current,
        liveActor: lockedActor,
        memberRole: currentRole,
      } = await loadLockedSpaceAndActorRoleTx(tx, actor, slug, 'no key update');

      if (!canManageSpace(lockedActor, currentRole)) {
        throw new DocsError('forbidden', 'You do not have permission to manage this space');
      }

      const bumpVersion =
        (nextVisibility !== undefined && nextVisibility !== current.visibility) ||
        (nextAllowMcpWrite !== undefined && nextAllowMcpWrite !== current.allowMcpWrite);

      const patchSet: Partial<{
        name: string;
        description: string;
        visibility: SpaceVisibility;
        allowMcpWrite: boolean;
        blockEditor: boolean;
        version: ReturnType<typeof sql<number>>;
        updatedAt: Date;
      }> = {};

      if (nextName !== undefined) patchSet.name = nextName;
      if (nextDescription !== undefined) patchSet.description = nextDescription;
      if (nextVisibility !== undefined) patchSet.visibility = nextVisibility;
      if (nextAllowMcpWrite !== undefined) patchSet.allowMcpWrite = nextAllowMcpWrite;
      if (nextBlockEditor !== undefined) patchSet.blockEditor = nextBlockEditor;

      let row = current;
      if (Object.keys(patchSet).length > 0) {
        const [updatedRow] = await tx
          .update(schema.spaces)
          .set({
            ...patchSet,
            ...(bumpVersion ? { version: sql`${schema.spaces.version} + 1` } : {}),
            updatedAt: now,
          })
          .where(eq(schema.spaces.id, current.id))
          .returning();
        row = updatedRow;
      }

      if (bumpVersion) {
        await tx
          .update(schema.spaceStats)
          .set({
            version: sql`${schema.spaceStats.version} + 1`,
            updatedAt: now,
          })
          .where(eq(schema.spaceStats.spaceId, current.id));
      }

      const latestCounts = await loadSingleSpaceCounts(tx, current.id, true);
      return { previous: current, updated: row, liveActor: lockedActor, memberRole: currentRole, counts: latestCounts };
    });

    const change = <T,>(next: T | undefined, before: T) => (next === undefined ? null : { from: before, to: next });
    await recordAuditEventSafe(db, {
      spaceId: updated.id,
      ...principalAuditActor(liveActor),
      eventType: 'space.updated',
      targetType: 'space',
      targetId: updated.id,
      metadata: {
        name: nextName !== undefined,
        description: nextDescription !== undefined,
        visibility: nextVisibility ?? null,
        allowMcpWrite: nextAllowMcpWrite ?? null,
        blockEditor: nextBlockEditor ?? null,
        /* Kept apart from the flat fields above, which older readers and migration 0020 rely on. */
        changes: {
          name: change(nextName, previous.name),
          description: change(nextDescription, previous.description),
          visibility: change(nextVisibility, previous.visibility),
          allowMcpWrite: change(nextAllowMcpWrite, previous.allowMcpWrite),
          blockEditor: change(nextBlockEditor, previous.blockEditor),
        },
      },
    });
    await realtimeAccessChanged(updated.id);
    return buildSpaceSummary(updated, liveActor, memberRole, await countsForReader(db, liveActor, updated, counts));
  } catch (error) {
    mapSpaceDbError(error);
  }
}

export async function deleteSpace(
  actor: UserPrincipal,
  slug: string,
): Promise<{ deleted: true; slug: string }> {
  const db = await ensureDbReady();
  const now = new Date();

  let result: { deleted: true; slug: string; spaceId: string; assetStorageKeys: string[] };
  try {
    result = await db.transaction(async (tx) => {
      // Lock the space row FIRST with FOR UPDATE, then re-read live actor role.
      const { space, liveActor, memberRole } = await loadLockedSpaceAndActorRoleTx(
        tx,
        actor,
        slug,
        'update',
      );

      if (space.slug === DEFAULT_SPACE_SLUG || space.id === DEFAULT_SPACE_ID) {
        throw new DocsError('forbidden', 'The default "main" space cannot be deleted');
      }

      const effRole = effectiveSpaceRole(liveActor.role, memberRole);
      if (effRole !== 'owner') {
        throw new DocsError('forbidden', 'Only the site owner or a space owner can delete a space');
      }

      // Query all asset storage keys before cascading DELETE removes `assets` rows, and queue them
      // for removal after the trash window so the files stay recoverable from a database backup.
      const assetRows = await tx
        .select({ storageKey: schema.assets.storageKey })
        .from(schema.assets)
        .where(eq(schema.assets.spaceId, space.id));
      await queueAssetPurges(tx, assetRows.map((row) => row.storageKey), assetPurgeAfter(now));

      // Remove this space from all API keys & strip bound pathPrefixes.
      // Lock keys in deterministic ID order (`FOR UPDATE`) to prevent concurrent deletes of
      // two spaces from racing and leaving an orphan active key referencing deleted spaces.
      // Revoke any key whose remaining spaceIds becomes empty OR whose non-empty
      // pathPrefixes becomes empty (preventing accidental widening into an unrestricted key).
      const allKeys = await tx
        .select({
          id: schema.apiKeys.id,
          spaceIds: schema.apiKeys.spaceIds,
          pathPrefixes: schema.apiKeys.pathPrefixes,
          revokedAt: schema.apiKeys.revokedAt,
        })
        .from(schema.apiKeys)
        .orderBy(asc(schema.apiKeys.id))
        .for('update');

      for (const key of allKeys) {
        const currentSpaceIds = Array.isArray(key.spaceIds)
          ? key.spaceIds.filter((id): id is string => typeof id === 'string')
          : [];
        const hasSpaceId = currentSpaceIds.includes(space.id);

        const oldPrefixes = Array.isArray(key.pathPrefixes)
          ? key.pathPrefixes.filter((p): p is string => typeof p === 'string')
          : [];
        const newPrefixes = oldPrefixes.filter(
          (p) => !isDeletedSpacePathPrefix(p, space.id),
        );
        const prefixesChanged = newPrefixes.length !== oldPrefixes.length;

        if (!hasSpaceId && !prefixesChanged) continue;

        const remainingSpaceIds = hasSpaceId
          ? currentSpaceIds.filter((id) => id !== space.id)
          : currentSpaceIds;

        const shouldRevoke =
          remainingSpaceIds.length === 0 || (oldPrefixes.length > 0 && newPrefixes.length === 0);

        await tx
          .update(schema.apiKeys)
          .set({
            spaceIds: remainingSpaceIds,
            pathPrefixes: newPrefixes,
            ...(shouldRevoke ? { revokedAt: key.revokedAt ?? now } : {}),
          })
          .where(eq(schema.apiKeys.id, key.id));
      }

      // Cascades to documents, revisions, folder_meta, space_members, space_stats, and assets.
      await tx.delete(schema.spaces).where(eq(schema.spaces.id, space.id));

      return {
        deleted: true as const,
        slug: space.slug,
        spaceId: space.id,
        assetStorageKeys: assetRows.map((row) => row.storageKey),
      };
    });
  } catch (error) {
    mapSpaceDbError(error);
  }
  await realtimeAccessChanged(result.spaceId);

  // The stored objects are removed later by the purge job. Only drop locally cached copies now.
  if (result.assetStorageKeys.length > 0) {
    try {
      const driver = getAssetStorageDriver();
      for (const storageKey of result.assetStorageKeys) {
        await driver.evict?.(storageKey).catch(() => undefined);
      }
    } catch (error) {
      console.error(
        `Failed to initialize asset storage driver when evicting cached files of space "${result.slug}":`,
        sanitizeErrorForLog(error),
      );
    }
  }

  return { deleted: true, slug: result.slug };
}

export async function listSpaceMembers(
  actor: UserPrincipal,
  slug: string,
): Promise<{ members: SpaceMemberItem[]; availableUsers: AvailableSpaceUser[] }> {
  const db = await ensureDbReady();
  const { space, memberRole } = await loadReadableSpace(db, actor, slug);

  if (!canManageSpace(actor, memberRole)) {
    throw new DocsError('forbidden', 'You do not have permission to manage members of this space');
  }

  const allMemberRows = await db
    .select({
      userId: schema.spaceMemberGrants.userId,
      role: schema.spaceMemberGrants.role,
      source: schema.spaceMemberGrants.source,
      expiresAt: schema.spaceMemberGrants.expiresAt,
      createdAt: schema.spaceMemberGrants.createdAt,
      updatedAt: schema.spaceMemberGrants.updatedAt,
      name: schema.user.name,
      email: schema.user.email,
      siteRole: schema.user.role,
      disabledAt: schema.user.disabledAt,
    })
    .from(schema.spaceMemberGrants)
    .innerJoin(schema.user, eq(schema.spaceMemberGrants.userId, schema.user.id))
    .where(eq(schema.spaceMemberGrants.spaceId, space.id));

  const existingMemberIds = new Set(allMemberRows.map((row) => row.userId));

  const members: SpaceMemberItem[] = allMemberRows
    .filter((row) => row.disabledAt === null)
    .sort((a, b) => {
      const roleDiff = ROLE_ORDER[a.role] - ROLE_ORDER[b.role];
      if (roleDiff !== 0) return roleDiff;
      return a.createdAt.getTime() - b.createdAt.getTime();
    })
    .map((row) => {
      const siteRole: UserRole = isValidUserRole(row.siteRole) ? row.siteRole : 'member';
      return {
        userId: row.userId,
        name: row.name,
        email: row.email,
        siteRole,
        role: row.role,
        isSiteOwner: siteRole === 'owner',
        source: row.source,
        expiresAt: row.expiresAt?.toISOString() ?? null,
        expired: isExpired(row.expiresAt),
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      };
    });

  const activeUsers = await db
    .select({
      id: schema.user.id,
      name: schema.user.name,
      email: schema.user.email,
      role: schema.user.role,
    })
    .from(schema.user)
    .where(isNull(schema.user.disabledAt))
    .orderBy(asc(schema.user.name), asc(schema.user.email));

  const availableUsers: AvailableSpaceUser[] = activeUsers
    .filter((u) => !existingMemberIds.has(u.id))
    .map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      role: isValidUserRole(u.role) ? u.role : 'member',
    }));

  return { members, availableUsers };
}

const ROLE_RANK: Record<SpaceRole, number> = { viewer: 0, editor: 1, admin: 2, owner: 3 };

async function loadGroupRole(tx: AppTx, spaceId: string, userId: string): Promise<SpaceRole | null> {
  const rows = await tx
    .select({ role: schema.oidcGroupMemberships.role })
    .from(schema.oidcGroupMemberships)
    .where(and(eq(schema.oidcGroupMemberships.spaceId, spaceId), eq(schema.oidcGroupMemberships.userId, userId)));
  return rows.map((row) => row.role).sort((a, b) => ROLE_RANK[b] - ROLE_RANK[a])[0] ?? null;
}

export async function addSpaceMember(
  actor: UserPrincipal,
  slug: string,
  input: AddSpaceMemberInput,
  testHooks?: AddSpaceMemberTestHooks,
): Promise<SpaceMemberItem> {
  const db = await ensureDbReady();

  // Check readability (404) and management access (403) first.
  const precheck = await loadReadableSpace(db, actor, slug);
  if (!canManageSpace(actor, precheck.memberRole)) {
    throw new DocsError('forbidden', 'You do not have permission to manage members of this space');
  }

  if (!isValidSpaceRole(input.role)) {
    throw new DocsError('bad_request', 'Space role must be "owner", "admin", "editor", or "viewer"');
  }

  const hasUserId = input.userId !== undefined && input.userId !== '';
  const hasEmail = input.email !== undefined && input.email !== '';
  if (!hasUserId && !hasEmail) {
    throw new DocsError('bad_request', 'Provide either "userId" or "email"');
  }

  const targetUserId = hasUserId ? validateUserId(input.userId) : undefined;
  const targetEmail = hasEmail ? normalizeEmail(input.email as string) : undefined;

  if (!canAssignSpaceRole(actor.role, precheck.memberRole, input.role)) {
    throw new DocsError(
      'forbidden',
      'Only space or site owners can assign "owner" or "admin" space roles',
    );
  }

  const expiresAt = parseExpiresAt(input.expiresAt) ?? null;
  if (expiresAt && input.role === 'owner') {
    throw new DocsError('bad_request', 'Space owners cannot have an expiry date');
  }

  testHooks?.onPrecheckComplete?.();

  const now = new Date();

  try {
    const outcome = await db.transaction(async (tx) => {
      const { space, liveActor, memberRole } = await loadLockedSpaceAndActorRoleTx(
        tx,
        actor,
        slug,
        'no key update',
      );
      if (!canManageSpace(liveActor, memberRole)) {
        throw new DocsError('forbidden', 'You do not have permission to manage members of this space');
      }
      if (!canAssignSpaceRole(liveActor.role, memberRole, input.role)) {
        throw new DocsError(
          'forbidden',
          'Only space or site owners can assign "owner" or "admin" space roles',
        );
      }

      const [targetUser] = await tx
        .select({
          id: schema.user.id,
          name: schema.user.name,
          email: schema.user.email,
          role: schema.user.role,
          disabledAt: schema.user.disabledAt,
        })
        .from(schema.user)
        .where(
          targetUserId !== undefined
            ? eq(schema.user.id, targetUserId)
            : eq(schema.user.email, targetEmail!),
        )
        .limit(1);

      if (!targetUser) {
        throw new DocsError('not_found', 'User not found');
      }
      if (targetEmail !== undefined && targetUser.email.toLowerCase() !== targetEmail) {
        throw new DocsError('bad_request', '"userId" and "email" refer to different users');
      }
      if (targetUser.disabledAt !== null) {
        throw new DocsError('bad_request', 'Cannot add a disabled user to a space');
      }

      const existing = await tx
        .select({ userId: schema.spaceMembers.userId })
        .from(schema.spaceMembers)
        .where(
          and(
            eq(schema.spaceMembers.spaceId, space.id),
            eq(schema.spaceMembers.userId, targetUser.id),
          ),
        )
        .limit(1);

      if (existing.length > 0) {
        throw new DocsError('already_exists', 'User is already a member of this space');
      }

      // An expired grant may still be on file; the new one replaces it.
      await tx
        .delete(schema.spaceMemberGrants)
        .where(
          and(
            eq(schema.spaceMemberGrants.spaceId, space.id),
            eq(schema.spaceMemberGrants.userId, targetUser.id),
          ),
        );
      const [inserted] = await tx
        .insert(schema.spaceMemberGrants)
        .values({
          spaceId: space.id,
          userId: targetUser.id,
          role: input.role,
          expiresAt,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      await tx
        .update(schema.spaces)
        .set({
          version: sql`${schema.spaces.version} + 1`,
          updatedAt: now,
        })
        .where(eq(schema.spaces.id, space.id));

      const siteRole: UserRole = isValidUserRole(targetUser.role) ? targetUser.role : 'member';
      return {
        item: {
          userId: targetUser.id,
          name: targetUser.name,
          email: targetUser.email,
          siteRole,
          role: inserted.role,
          isSiteOwner: siteRole === 'owner',
          source: inserted.source,
          expiresAt: inserted.expiresAt?.toISOString() ?? null,
          expired: false,
          createdAt: inserted.createdAt.toISOString(),
          updatedAt: inserted.updatedAt.toISOString(),
        },
        audit: {
          spaceId: space.id,
          ...principalAuditActor(liveActor),
          eventType: 'member.added',
          targetType: 'user',
          targetId: targetUser.id,
          metadata: { role: inserted.role, expiresAt: inserted.expiresAt?.toISOString() ?? null },
        },
      };
    });
    await recordAuditEventSafe(db, outcome.audit);
    return outcome.item;
  } catch (error) {
    mapSpaceDbError(error);
  }
}

export async function updateSpaceMemberRole(
  actor: UserPrincipal,
  slug: string,
  userId: string,
  role: SpaceRole,
  options: UpdateSpaceMemberOptions = {},
): Promise<SpaceMemberItem> {
  const db = await ensureDbReady();

  const precheck = await loadReadableSpace(db, actor, slug);
  if (!canManageSpace(actor, precheck.memberRole)) {
    throw new DocsError('forbidden', 'You do not have permission to manage members of this space');
  }

  const targetUserId = validateUserId(userId);
  if (!isValidSpaceRole(role)) {
    throw new DocsError('bad_request', 'Space role must be "owner", "admin", "editor", or "viewer"');
  }
  const requestedExpiry = parseExpiresAt(options.expiresAt);
  if (options.source !== undefined && options.source !== 'oidc') {
    throw new DocsError('bad_request', '"source" can only be "oidc"');
  }

  const now = new Date();

  try {
    const outcome = await db.transaction(async (tx) => {
      const { space, liveActor, memberRole } = await loadLockedSpaceAndActorRoleTx(
        tx,
        actor,
        slug,
        'no key update',
      );
      if (!canManageSpace(liveActor, memberRole)) {
        throw new DocsError('forbidden', 'You do not have permission to manage members of this space');
      }

      const [target] = await tx
        .select({
          userId: schema.spaceMemberGrants.userId,
          role: schema.spaceMemberGrants.role,
          source: schema.spaceMemberGrants.source,
          expiresAt: schema.spaceMemberGrants.expiresAt,
          createdAt: schema.spaceMemberGrants.createdAt,
          name: schema.user.name,
          email: schema.user.email,
          siteRole: schema.user.role,
          disabledAt: schema.user.disabledAt,
        })
        .from(schema.spaceMemberGrants)
        .innerJoin(schema.user, eq(schema.spaceMemberGrants.userId, schema.user.id))
        .where(
          and(
            eq(schema.spaceMemberGrants.spaceId, space.id),
            eq(schema.spaceMemberGrants.userId, targetUserId),
          ),
        )
        .limit(1);

      if (!target) {
        throw new DocsError('not_found', 'Space member not found');
      }
      if (target.disabledAt !== null) {
        throw new DocsError('bad_request', 'Cannot update role of a disabled user');
      }

      // Handing a membership back to group sync takes the role the groups currently grant.
      const groupRole = options.source === 'oidc' ? await loadGroupRole(tx, space.id, targetUserId) : null;
      if (options.source === 'oidc' && !groupRole) {
        throw new DocsError('bad_request', 'No mapped group currently grants this member access');
      }
      const nextRole = groupRole ?? role;
      // Owners never expire, so promoting to owner drops the expiry and group sync cannot own it.
      const nextExpiry =
        nextRole === 'owner' || options.source === 'oidc'
          ? null
          : requestedExpiry === undefined
            ? target.expiresAt
            : requestedExpiry;
      if (nextRole === 'owner' && requestedExpiry) {
        throw new DocsError('bad_request', 'Space owners cannot have an expiry date');
      }

      // Check permission on both target's current role and the new role.
      if (!canAssignSpaceRole(liveActor.role, memberRole, target.role)) {
        throw new DocsError('forbidden', 'You do not have permission to modify this member');
      }
      if (!canAssignSpaceRole(liveActor.role, memberRole, nextRole)) {
        throw new DocsError(
          'forbidden',
          'Only space or site owners can assign "owner" or "admin" space roles',
        );
      }

      // Protect the last active space owner from demotion.
      if (target.role === 'owner' && nextRole !== 'owner') {
        const activeOwners = await countActiveSpaceOwnersTx(tx, space.id);
        if (activeOwners <= 1) {
          throw new DocsError('bad_request', 'Cannot demote the last active owner of this space');
        }
      }

      const [updated] = await tx
        .update(schema.spaceMemberGrants)
        .set({ role: nextRole, source: options.source ?? 'manual', expiresAt: nextExpiry, updatedAt: now })
        .where(
          and(
            eq(schema.spaceMemberGrants.spaceId, space.id),
            eq(schema.spaceMemberGrants.userId, targetUserId),
          ),
        )
        .returning();

      await tx
        .update(schema.spaces)
        .set({
          version: sql`${schema.spaces.version} + 1`,
          updatedAt: now,
        })
        .where(eq(schema.spaces.id, space.id));

      const siteRole: UserRole = isValidUserRole(target.siteRole) ? target.siteRole : 'member';
      return {
        item: {
          userId: target.userId,
          name: target.name,
          email: target.email,
          siteRole,
          role: updated.role,
          isSiteOwner: siteRole === 'owner',
          source: updated.source,
          expiresAt: updated.expiresAt?.toISOString() ?? null,
          expired: isExpired(updated.expiresAt),
          createdAt: target.createdAt.toISOString(),
          updatedAt: updated.updatedAt.toISOString(),
        },
        audit: {
          spaceId: space.id,
          ...principalAuditActor(liveActor),
          eventType: 'member.role_changed',
          targetType: 'user',
          targetId: target.userId,
          metadata: {
            from: target.role,
            to: updated.role,
            source: { from: target.source, to: updated.source },
            expiresAt: {
              from: target.expiresAt?.toISOString() ?? null,
              to: updated.expiresAt?.toISOString() ?? null,
            },
          },
        },
      };
    });
    await recordAuditEventSafe(db, outcome.audit);
    await realtimeAccessChanged(outcome.audit.spaceId);
    return outcome.item;
  } catch (error) {
    mapSpaceDbError(error);
  }
}

export async function removeSpaceMember(
  actor: UserPrincipal,
  slug: string,
  userId: string,
  testHooks?: RemoveSpaceMemberTestHooks,
): Promise<{ removed: true; userId: string }> {
  const db = await ensureDbReady();

  const precheck = await loadReadableSpace(db, actor, slug);
  if (!canManageSpace(actor, precheck.memberRole)) {
    throw new DocsError('forbidden', 'You do not have permission to manage members of this space');
  }

  const targetUserId = validateUserId(userId);
  const now = new Date();

  try {
    const outcome = await db.transaction(async (tx) => {
      const { space, liveActor, memberRole } = await loadLockedSpaceAndActorRoleTx(
        tx,
        actor,
        slug,
        'no key update',
      );
      await testHooks?.onLocked?.();
      if (!canManageSpace(liveActor, memberRole)) {
        throw new DocsError('forbidden', 'You do not have permission to manage members of this space');
      }

      const [target] = await tx
        .select({
          userId: schema.spaceMemberGrants.userId,
          role: schema.spaceMemberGrants.role,
          disabledAt: schema.user.disabledAt,
        })
        .from(schema.spaceMemberGrants)
        .innerJoin(schema.user, eq(schema.spaceMemberGrants.userId, schema.user.id))
        .where(
          and(
            eq(schema.spaceMemberGrants.spaceId, space.id),
            eq(schema.spaceMemberGrants.userId, targetUserId),
          ),
        )
        .limit(1);

      if (!target) {
        throw new DocsError('not_found', 'Space member not found');
      }

      if (!canAssignSpaceRole(liveActor.role, memberRole, target.role)) {
        throw new DocsError('forbidden', 'You do not have permission to remove this member');
      }

      // Protect the last active space owner from removal.
      if (target.role === 'owner' && target.disabledAt === null) {
        const activeOwners = await countActiveSpaceOwnersTx(tx, space.id);
        if (activeOwners <= 1) {
          throw new DocsError('bad_request', 'Cannot remove the last active owner of this space');
        }
      }

      await tx
        .delete(schema.spaceMemberGrants)
        .where(
          and(
            eq(schema.spaceMemberGrants.spaceId, space.id),
            eq(schema.spaceMemberGrants.userId, targetUserId),
          ),
        );

      await tx
        .update(schema.spaces)
        .set({
          version: sql`${schema.spaces.version} + 1`,
          updatedAt: now,
        })
        .where(eq(schema.spaces.id, space.id));

      return {
        result: { removed: true as const, userId: targetUserId },
        audit: {
          spaceId: space.id,
          ...principalAuditActor(liveActor),
          eventType: 'member.removed',
          targetType: 'user',
          targetId: target.userId,
          metadata: { role: target.role },
        },
      };
    });
    await recordAuditEventSafe(db, outcome.audit);
    await realtimeAccessChanged(outcome.audit.spaceId);
    return outcome.result;
  } catch (error) {
    mapSpaceDbError(error);
  }
}
