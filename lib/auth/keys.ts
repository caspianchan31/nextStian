import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { principalAuditActor, recordAuditEvent, recordAuditEventSafe } from '../audit/service';
import { DEFAULT_SPACE_ID, ensureDbReady, schema, type AppDbOrTx } from '@/lib/db';
import type { ApiKeyRow } from '@/lib/db/schema';
import { normalizePathPrefix } from '../docs/paths';
import { clearDirectWritesTx, countActiveDirectWrites } from '../docs/direct-write';
import { DocsError } from '../errors';
import { openKeySecret, sealKeySecret } from './key-secret';
import {
  canManageSpace,
  canReadSpaceWithRole,
  createApiKeyPrincipal,
  createUserPrincipal,
  DEFAULT_API_KEY_LIFETIME_DAYS,
  hasScope,
  isAdminRole,
  isOwnerRole,
  isValidApiKeyLifetime,
  isValidApiKeyWriteMode,
  isValidScope,
  isValidUserRole,
  SCOPES,
  type ApiKeyLifetimeDays,
  type ApiKeyPrincipal,
  type ApiKeyWriteMode,
  type Scope,
  type SpaceRole,
  type SpaceVisibility,
  type UserPrincipal,
} from './types';
import { verifyOAuthAccessToken } from './oauth';

const NOT_FOUND_MESSAGE = 'Document or space not found';
const MAX_SPACES_PER_KEY = 50;
const DAY_MS = 86_400_000;
export const API_KEY_EXPIRED_MESSAGE = 'API key has expired';

export interface PublicKey {
  id: string;
  userId: string;
  userName?: string;
  name: string;
  hint: string; // mapped from key_prefix
  scopes: Scope[];
  pathPrefixes: string[];
  spaceIds: string[];
  spaceSlugs: string[];
  writeMode: ApiKeyWriteMode;
  recoverable: boolean; // an encrypted copy exists for the creator to copy again
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
  rotatedAt?: string;
  /** Absent when the key never expires. */
  expiresAt?: string;
  expired: boolean;
  /** Ownership changed and the new owner has not generated a secret yet. */
  pendingRotation: boolean;
  /** Folders and pages a proposal-mode key may write directly right now (key lists only). */
  directWrites?: number;
}

/** Marks a key without a usable secret. A stored digest is hex, so no token can match it. */
const PENDING_HASH_PREFIX = 'pending_';

function newSecret() {
  const token = `sk_doc_${randomBytes(32).toString('base64url')}`;
  return { token, keyPrefix: token.slice(0, 11), keyHash: digestHex(token) };
}

/** Key events are recorded in every space the key is bound to, so each space's managers see them. */
async function recordKeyEvent(
  actor: UserPrincipal,
  keyId: string,
  spaceIds: readonly string[],
  eventType: string,
  metadata: Record<string, unknown> | ((spaceId: string | null) => Record<string, unknown>) = {},
): Promise<void> {
  const db = await ensureDbReady();
  const existing = spaceIds.length
    ? await db.select({ id: schema.spaces.id }).from(schema.spaces).where(inArray(schema.spaces.id, [...spaceIds]))
    : [];
  for (const spaceId of existing.length ? existing.map((space) => space.id) : [null]) {
    await recordAuditEventSafe(db, {
      spaceId,
      ...principalAuditActor(actor),
      eventType,
      targetType: 'api_key',
      targetId: keyId,
      metadata: typeof metadata === 'function' ? metadata(spaceId) : metadata,
    });
  }
}

export interface IssueInput {
  name: string;
  scopes: string[];
  pathPrefixes: string[];
  spaceIds?: string[];
  spaceSlugs?: string[];
  writeMode?: ApiKeyWriteMode;
}

export interface UpdateKeyInput extends IssueInput {
  id: string;
}

export interface NewKeyInput extends IssueInput {
  /** 30, 90 or 365 days, or `null` for a key that never expires. Left out, a key lasts a year. */
  expiresInDays?: ApiKeyLifetimeDays | null;
}

const isExpired = (row: ApiKeyRow, now = Date.now()) => row.expiresAt !== null && row.expiresAt.getTime() <= now;

/** A rotated secret keeps the lifetime the key was issued with, counted from the rotation. */
function rotatedExpiry(row: ApiKeyRow, now: Date): Date | null {
  if (!row.expiresAt) return null;
  const issuedAt = (row.rotatedAt ?? row.createdAt).getTime();
  const days = Math.max(1, Math.round((row.expiresAt.getTime() - issuedAt) / DAY_MS));
  return new Date(now.getTime() + days * DAY_MS);
}

const digestHex = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

function extractSpaceIds(row: ApiKeyRow): string[] {
  if (!Array.isArray(row.spaceIds)) return [DEFAULT_SPACE_ID];
  return row.spaceIds.filter((id): id is string => typeof id === 'string');
}

interface SpaceMeta {
  id: string;
  slug: string;
  visibility: SpaceVisibility;
}

function extractBoundPrefixSpaceIds(prefixes: readonly string[]): string[] {
  const ids: string[] = [];
  for (const entry of prefixes) {
    if (typeof entry !== 'string' || !entry.startsWith('space:')) continue;
    const rest = entry.slice('space:'.length);
    const sep = rest.indexOf(':');
    if (sep > 0) ids.push(rest.slice(0, sep));
  }
  return ids;
}

function formatPublicPathPrefixes(
  storedPrefixes: readonly string[],
  spaceIds: readonly string[],
  spaceSlugById: ReadonlyMap<string, string>,
): string[] {
  const isSingleMain = spaceIds.length === 1 && spaceIds[0] === DEFAULT_SPACE_ID;
  return storedPrefixes.map((entry) => {
    if (!entry.startsWith('space:')) return entry;
    const rest = entry.slice('space:'.length);
    const sep = rest.indexOf(':');
    if (sep <= 0) return entry;
    const spaceId = rest.slice(0, sep);
    const rel = rest.slice(sep + 1);
    if (isSingleMain && spaceId === DEFAULT_SPACE_ID) {
      if (rel === '') return 'main';
      const lowerRel = rel.toLowerCase();
      if (lowerRel === 'main' || lowerRel.startsWith('main/')) {
        return `main/${rel}`;
      }
      return rel;
    }
    const slug = spaceSlugById.get(spaceId);
    if (!slug) return entry;
    return rel === '' ? slug : `${slug}/${rel}`;
  });
}

function bindPathPrefixes(
  rawPrefixes: readonly string[],
  orderedTargetSpaces: readonly SpaceMeta[],
): string[] {
  const spaceById = new Map(orderedTargetSpaces.map((s) => [s.id, s]));
  const spaceBySlug = new Map(orderedTargetSpaces.map((s) => [s.slug.toLowerCase(), s]));
  const bound: string[] = [];
  const seen = new Set<string>();

  const addBound = (entry: string) => {
    if (!seen.has(entry)) {
      seen.add(entry);
      bound.push(entry);
    }
  };

  for (const raw of rawPrefixes) {
    if (typeof raw !== 'string' || raw.includes('\0') || raw.trim() === '') {
      throw new DocsError('bad_request', 'A path prefix cannot be blank or contain NUL bytes');
    }
    const trimmed = raw.trim();

    if (trimmed.startsWith('space:')) {
      const rest = trimmed.slice('space:'.length);
      const sep = rest.indexOf(':');
      if (sep <= 0) {
        throw new DocsError(
          'bad_request',
          `Invalid bound path prefix "${raw}": expected "space:<spaceId>:<relPrefix>"`,
        );
      }
      const boundSpaceId = rest.slice(0, sep).trim();
      const rawRel = rest.slice(sep + 1);
      if (!boundSpaceId || !spaceById.has(boundSpaceId)) {
        throw new DocsError(
          'bad_request',
          `Path prefix "${raw}" references a space not bound to this key`,
        );
      }
      const normRel = rawRel.trim() === '' ? '' : normalizePathPrefix(rawRel);
      addBound(`space:${boundSpaceId}:${normRel}`);
      continue;
    }

    const clean = normalizePathPrefix(trimmed);
    if (clean === '') {
      // Explicit full wildcard (`*`, `content/docs/*`, `/`): bind to all target spaces.
      for (const space of orderedTargetSpaces) {
        addBound(`space:${space.id}:`);
      }
      continue;
    }

    const slash = clean.indexOf('/');
    const head = (slash === -1 ? clean : clean.slice(0, slash)).toLowerCase();
    const matchedSpace = spaceBySlug.get(head);
    if (matchedSpace) {
      const rel = slash === -1 ? '' : clean.slice(slash + 1);
      addBound(`space:${matchedSpace.id}:${rel}`);
    } else if (orderedTargetSpaces.length === 1) {
      addBound(`space:${orderedTargetSpaces[0].id}:${clean}`);
    } else {
      throw new DocsError(
        'bad_request',
        `Ambiguous path prefix "${raw}" for multi-space key; prefix with a bound space slug (e.g. "${orderedTargetSpaces[0].slug}/${clean}") or "space:<spaceId>:<relPrefix>"`,
      );
    }
  }

  return bound;
}

const sameEntries = (left: readonly string[], right: readonly string[]) =>
  JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

/** A selected space without a bound prefix would be a key that reads nothing there. */
function assertEverySpaceHasPath(boundPrefixes: readonly string[], spaces: readonly SpaceMeta[]): void {
  const uncovered = spaces
    .filter((space) => !boundPrefixes.some((entry) => entry.startsWith(`space:${space.id}:`)))
    .map((space) => space.slug);
  if (uncovered.length === 0) return;
  const named = uncovered.map((slug) => `"${slug}"`).join(', ');
  const examples = uncovered.map((slug) => `"${slug}/*"`).join(', ');
  throw new DocsError(
    'bad_request',
    `No path prefix covers space ${named}, so the key could not read any page there. Add ${examples}, use "*" for all paths of every selected space, or unselect the space.`,
    { spacesWithoutPaths: uncovered },
  );
}

async function resolveSpaceMetaMap(
  db: AppDbOrTx,
  spaceIds: readonly string[],
): Promise<Map<string, SpaceMeta>> {
  const uniqueIds = Array.from(new Set(spaceIds));
  if (uniqueIds.length === 0) return new Map();
  const rows = await db
    .select({
      id: schema.spaces.id,
      slug: schema.spaces.slug,
      visibility: schema.spaces.visibility,
    })
    .from(schema.spaces)
    .where(inArray(schema.spaces.id, uniqueIds));
  return new Map(rows.map((row) => [row.id, row]));
}

async function loadMemberRolesForUser(
  db: AppDbOrTx,
  userId: string,
): Promise<Map<string, SpaceRole>> {
  const rows = await db
    .select({
      spaceId: schema.spaceMembers.spaceId,
      role: schema.spaceMembers.role,
    })
    .from(schema.spaceMembers)
    .where(eq(schema.spaceMembers.userId, userId));
  return new Map(rows.map((row) => [row.spaceId, row.role]));
}

function evaluateAdminKeyAccess(
  actor: UserPrincipal,
  key: ApiKeyRow,
  spaceById: ReadonlyMap<string, SpaceMeta>,
  memberRoleBySpaceId: ReadonlyMap<string, SpaceRole>,
): { canList: boolean; canRevoke: boolean; denyReason?: 'not_found' | 'forbidden' } {
  if (isOwnerRole(actor.role)) {
    return { canList: true, canRevoke: true };
  }
  const isOwn = key.userId === actor.userId;
  if (!isAdminRole(actor.role)) {
    return { canList: isOwn, canRevoke: isOwn, denyReason: isOwn ? undefined : 'forbidden' };
  }

  // Non-owner site admin: strictly filter out any key touching an unreadable private space,
  // and only allow listing/revoking other users' keys when ALL bound spaces are manageable.
  const keySpaceIds = extractSpaceIds(key);
  const hasUnreadablePrivateSpace = keySpaceIds.some((sid) => {
    const space = spaceById.get(sid);
    if (!space) return false;
    return !canReadSpaceWithRole(actor, space, memberRoleBySpaceId.get(sid) ?? null);
  });

  if (hasUnreadablePrivateSpace) {
    return { canList: false, canRevoke: false, denyReason: 'not_found' };
  }

  if (isOwn) {
    return { canList: true, canRevoke: true };
  }

  if (keySpaceIds.length === 0) {
    return { canList: false, canRevoke: false, denyReason: 'not_found' };
  }

  const allManageable = keySpaceIds.every((sid) => {
    if (!spaceById.has(sid)) return false;
    return canManageSpace(actor, memberRoleBySpaceId.get(sid) ?? null);
  });

  if (allManageable) {
    return { canList: true, canRevoke: true };
  }

  return { canList: false, canRevoke: false, denyReason: 'forbidden' };
}

function toPublicKey(
  row: ApiKeyRow,
  userName?: string,
  spaceSlugById: ReadonlyMap<string, string> = new Map(),
): PublicKey {
  const spaceIds = extractSpaceIds(row);
  const spaceSlugs = spaceIds
    .map((id) => spaceSlugById.get(id))
    .filter((slug): slug is string => typeof slug === 'string');

  return {
    id: row.id,
    userId: row.userId,
    userName,
    name: row.name,
    hint: row.keyPrefix,
    scopes: row.scopes.filter(isValidScope),
    pathPrefixes: formatPublicPathPrefixes(row.pathPrefixes, spaceIds, spaceSlugById),
    spaceIds,
    spaceSlugs,
    writeMode: isValidApiKeyWriteMode(row.writeMode) ? row.writeMode : 'direct',
    recoverable: row.secretCiphertext !== null,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : undefined,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : undefined,
    rotatedAt: row.rotatedAt ? row.rotatedAt.toISOString() : undefined,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : undefined,
    expired: isExpired(row),
    pendingRotation: row.keyHash.startsWith(PENDING_HASH_PREFIX),
  };
}

function dedupeCleanStrings(values: readonly string[], fieldName: string): string[] {
  if (!Array.isArray(values) || values.length === 0) {
    throw new DocsError('bad_request', `"${fieldName}" must be a non-empty list of strings`);
  }
  if (values.length > MAX_SPACES_PER_KEY) {
    throw new DocsError('bad_request', `"${fieldName}" cannot contain more than ${MAX_SPACES_PER_KEY} entries`);
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string' || raw.includes('\0') || raw.trim() === '') {
      throw new DocsError('bad_request', `"${fieldName}" entries cannot be blank or contain NUL bytes`);
    }
    const cleaned = raw.trim();
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      result.push(cleaned);
    }
  }
  return result;
}

interface PreparedKeyGrant {
  name: string;
  scopes: Scope[];
  writeMode: ApiKeyWriteMode;
  spaceIds: string[];
  boundPathPrefixes: string[];
  spaceSlugById: Map<string, string>;
}

/** Validate and resolve a key grant before either creating or updating a key. */
async function prepareKeyGrant(
  actor: UserPrincipal,
  input: IssueInput,
  options: { requireManageableSpaces?: boolean; current?: ApiKeyRow } = {},
): Promise<PreparedKeyGrant> {
  if (typeof input.name !== 'string' || input.name.includes('\0')) {
    throw new DocsError('bad_request', 'Key name must be 1 to 60 printable characters');
  }
  const name = input.name.trim();
  if (name.length < 1 || name.length > 60 || /[\u0000-\u001f]/.test(name)) {
    throw new DocsError('bad_request', 'Key name must be 1 to 60 printable characters');
  }
  const scopes = SCOPES.filter((scope) => input.scopes.includes(scope));
  if (scopes.length === 0 || input.scopes.some((scope) => !isValidScope(scope))) {
    throw new DocsError('bad_request', `Pick scopes from: ${SCOPES.join(', ')}`);
  }
  // New keys queue their writes as proposals; an edit that leaves the mode out keeps the current one.
  const writeMode: ApiKeyWriteMode = input.writeMode ?? options.current?.writeMode ?? 'propose';
  if (!isValidApiKeyWriteMode(writeMode)) {
    throw new DocsError('bad_request', 'Invalid "writeMode": expected "direct" or "propose"');
  }
  for (const scope of scopes) {
    if (!hasScope(actor, scope)) {
      throw new DocsError('forbidden', `Your role (${actor.role}) cannot issue keys with "${scope}" scope`);
    }
  }
  if (input.pathPrefixes.length === 0 || input.pathPrefixes.length > 20) {
    throw new DocsError('bad_request', 'Give 1 to 20 path prefixes, e.g. content/docs/* or main/mcp/*');
  }
  for (const prefix of input.pathPrefixes) {
    if (typeof prefix !== 'string' || prefix.includes('\0') || prefix.trim() === '') {
      throw new DocsError('bad_request', 'A path prefix cannot be blank or contain NUL bytes');
    }
  }

  const db = await ensureDbReady();
  const requestedIds: string[] = [];
  if (input.spaceIds !== undefined) requestedIds.push(...dedupeCleanStrings(input.spaceIds, 'spaceIds'));
  if (input.spaceSlugs !== undefined) {
    const cleanedSlugs = dedupeCleanStrings(input.spaceSlugs, 'spaceSlugs').map((s) => s.toLowerCase());
    const slugRows = await db
      .select({ id: schema.spaces.id, slug: schema.spaces.slug })
      .from(schema.spaces)
      .where(inArray(schema.spaces.slug, cleanedSlugs));
    const bySlug = new Map(slugRows.map((row) => [row.slug, row]));
    for (const slug of cleanedSlugs) {
      const found = bySlug.get(slug);
      if (!found) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      requestedIds.push(found.id);
    }
  }
  const spaceIds =
    input.spaceIds === undefined && input.spaceSlugs === undefined
      ? [DEFAULT_SPACE_ID]
      : Array.from(new Set(requestedIds));
  if (spaceIds.length === 0 || spaceIds.length > MAX_SPACES_PER_KEY) {
    throw new DocsError('bad_request', '"spaceIds" must contain 1 to 50 spaces');
  }
  const targetSpaces = await db
    .select({ id: schema.spaces.id, slug: schema.spaces.slug, visibility: schema.spaces.visibility })
    .from(schema.spaces)
    .where(inArray(schema.spaces.id, spaceIds));
  const spaceById = new Map(targetSpaces.map((space) => [space.id, space]));
  const membershipRows = await db
    .select({ spaceId: schema.spaceMembers.spaceId, role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(and(eq(schema.spaceMembers.userId, actor.userId), inArray(schema.spaceMembers.spaceId, spaceIds)));
  const memberRoleBySpaceId = new Map<string, SpaceRole>(membershipRows.map((row) => [row.spaceId, row.role]));
  const orderedTargetSpaces: SpaceMeta[] = [];
  const spaceSlugById = new Map<string, string>();
  for (const spaceId of spaceIds) {
    const space = spaceById.get(spaceId);
    if (!space) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    const memberRole = memberRoleBySpaceId.get(space.id) ?? null;
    if (!canReadSpaceWithRole(actor, space, memberRole)) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    if (options.requireManageableSpaces && !isOwnerRole(actor.role) && !canManageSpace(actor, memberRole)) {
      throw new DocsError('forbidden', 'You can only edit API keys within spaces you manage');
    }
    spaceSlugById.set(space.id, space.slug);
    orderedTargetSpaces.push(space);
  }
  const boundPathPrefixes = bindPathPrefixes(input.pathPrefixes, orderedTargetSpaces);
  // Keys saved before this check must stay renameable while their reach is left as it is.
  const reachUnchanged =
    options.current !== undefined &&
    sameEntries(extractSpaceIds(options.current), spaceIds) &&
    sameEntries(options.current.pathPrefixes, boundPathPrefixes);
  if (!reachUnchanged) assertEverySpaceHasPath(boundPathPrefixes, orderedTargetSpaces);
  return {
    name,
    scopes,
    writeMode,
    spaceIds,
    boundPathPrefixes,
    spaceSlugById,
  };
}

export async function listKeys(user?: UserPrincipal): Promise<PublicKey[]> {
  const db = await ensureDbReady();
  const baseQuery = db
    .select({
      key: schema.apiKeys,
      userName: schema.user.name,
    })
    .from(schema.apiKeys)
    .leftJoin(schema.user, eq(schema.apiKeys.userId, schema.user.id));

  const rows =
    user && !isAdminRole(user.role)
      ? await baseQuery
          .where(eq(schema.apiKeys.userId, user.userId))
          .orderBy(desc(schema.apiKeys.createdAt))
      : await baseQuery.orderBy(desc(schema.apiKeys.createdAt));

  const allReferencedSpaceIds = rows.flatMap((row) => [
    ...extractSpaceIds(row.key),
    ...extractBoundPrefixSpaceIds(row.key.pathPrefixes),
  ]);
  const spaceById = await resolveSpaceMetaMap(db, allReferencedSpaceIds);

  let visibleRows = rows;
  if (user && isAdminRole(user.role) && !isOwnerRole(user.role)) {
    const memberRoleBySpaceId = await loadMemberRolesForUser(db, user.userId);
    visibleRows = rows.filter(
      (row) => evaluateAdminKeyAccess(user, row.key, spaceById, memberRoleBySpaceId).canList,
    );
  }

  const spaceSlugById = new Map<string, string>();
  for (const [id, meta] of spaceById) {
    spaceSlugById.set(id, meta.slug);
  }

  const directWrites = await countActiveDirectWrites(
    db,
    'api_key',
    visibleRows.filter((row) => row.key.writeMode === 'propose' && !row.key.revokedAt).map((row) => row.key.id),
  );
  return visibleRows.map((row) => ({
    ...toPublicKey(row.key, row.userName ?? undefined, spaceSlugById),
    directWrites: directWrites.get(row.key.id) ?? 0,
  }));
}

export async function issueKey(
  creator: UserPrincipal,
  input: NewKeyInput,
): Promise<{ token: string; key: PublicKey }> {
  const lifetime = input.expiresInDays === undefined ? DEFAULT_API_KEY_LIFETIME_DAYS : input.expiresInDays;
  if (!isValidApiKeyLifetime(lifetime)) {
    throw new DocsError('bad_request', 'Invalid "expiresInDays": expected 30, 90, 365 or null for no expiry');
  }
  const grant = await prepareKeyGrant(creator, input);
  const db = await ensureDbReady();
  const { token, keyPrefix, keyHash } = newSecret();
  const id = `key_${randomBytes(6).toString('hex')}`;
  const now = new Date();
  const [inserted] = await db
    .insert(schema.apiKeys)
    .values({
      id,
      userId: creator.userId,
      name: grant.name,
      keyPrefix,
      keyHash,
      secretCiphertext: sealKeySecret(id, token),
      scopes: grant.scopes,
      pathPrefixes: grant.boundPathPrefixes,
      spaceIds: grant.spaceIds,
      writeMode: grant.writeMode,
      createdAt: now,
      expiresAt: lifetime === null ? null : new Date(now.getTime() + lifetime * DAY_MS),
    })
    .returning();
  await recordKeyEvent(creator, id, grant.spaceIds, 'key.issued', {
    scopes: grant.scopes,
    writeMode: grant.writeMode,
    expiresAt: inserted.expiresAt?.toISOString() ?? null,
  });
  return { token, key: toPublicKey(inserted, creator.name, grant.spaceSlugById) };
}

/** Update a key's grant in place. The opaque secret and key id remain unchanged. */
export async function updateKey(actor: UserPrincipal, input: UpdateKeyInput): Promise<PublicKey> {
  const db = await ensureDbReady();
  const rows = await db
    .select({ key: schema.apiKeys, userName: schema.user.name })
    .from(schema.apiKeys)
    .leftJoin(schema.user, eq(schema.apiKeys.userId, schema.user.id))
    .where(eq(schema.apiKeys.id, input.id))
    .limit(1);
  const found = rows[0];
  if (!found || found.key.revokedAt) throw new DocsError('not_found', 'Unknown key');

  const referencedSpaceIds = [...extractSpaceIds(found.key), ...extractBoundPrefixSpaceIds(found.key.pathPrefixes)];
  const existingSpaces = await resolveSpaceMetaMap(db, referencedSpaceIds);
  const memberRoleBySpaceId = isAdminRole(actor.role)
    ? await loadMemberRolesForUser(db, actor.userId)
    : new Map<string, SpaceRole>();
  const access = evaluateAdminKeyAccess(actor, found.key, existingSpaces, memberRoleBySpaceId);
  if (!access.canRevoke) {
    if (access.denyReason === 'not_found') throw new DocsError('not_found', 'Unknown key');
    throw new DocsError('forbidden', 'You do not have permission to edit this API key');
  }

  const grant = await prepareKeyGrant(actor, input, {
    requireManageableSpaces: found.key.userId !== actor.userId,
    current: found.key,
  });
  const [updated] = await db
    .update(schema.apiKeys)
    .set({
      name: grant.name,
      scopes: grant.scopes,
      pathPrefixes: grant.boundPathPrefixes,
      spaceIds: grant.spaceIds,
      writeMode: grant.writeMode,
    })
    .where(and(eq(schema.apiKeys.id, input.id), isNull(schema.apiKeys.revokedAt)))
    .returning();
  if (!updated) throw new DocsError('not_found', 'Unknown key');
  const previousSpaceIds = extractSpaceIds(found.key);
  await recordKeyEvent(actor, updated.id, [...new Set([...previousSpaceIds, ...grant.spaceIds])], 'key.updated', (spaceId) => ({
    scopes: { from: found.key.scopes, to: grant.scopes },
    writeMode: { from: found.key.writeMode, to: grant.writeMode },
    // Each space's log says whether the key was bound to that space, never which others it has.
    spaceIds: {
      from: previousSpaceIds.filter((id) => id === spaceId),
      to: grant.spaceIds.filter((id) => id === spaceId),
    },
  }));
  return toPublicKey(updated, found.userName ?? undefined, grant.spaceSlugById);
}

export async function revokeKey(actor: UserPrincipal, id: string): Promise<PublicKey> {
  const db = await ensureDbReady();
  const rows = await db
    .select({
      key: schema.apiKeys,
      userName: schema.user.name,
    })
    .from(schema.apiKeys)
    .leftJoin(schema.user, eq(schema.apiKeys.userId, schema.user.id))
    .where(eq(schema.apiKeys.id, id))
    .limit(1);

  const found = rows[0];
  if (!found) {
    throw new DocsError('not_found', 'Unknown key');
  }

  const referencedSpaceIds = [
    ...extractSpaceIds(found.key),
    ...extractBoundPrefixSpaceIds(found.key.pathPrefixes),
  ];
  const spaceById = await resolveSpaceMetaMap(db, referencedSpaceIds);

  if (!isOwnerRole(actor.role)) {
    const memberRoleBySpaceId = isAdminRole(actor.role)
      ? await loadMemberRolesForUser(db, actor.userId)
      : new Map<string, SpaceRole>();
    const access = evaluateAdminKeyAccess(actor, found.key, spaceById, memberRoleBySpaceId);
    if (!access.canRevoke) {
      if (access.denyReason === 'not_found') {
        throw new DocsError('not_found', 'Unknown key');
      }
      throw new DocsError(
        'forbidden',
        isAdminRole(actor.role)
          ? 'You do not have permission to revoke API keys outside your manageable spaces'
          : 'You can only revoke your own API keys',
      );
    }
  }

  const revokedAt = found.key.revokedAt ?? new Date();
  const [updated] = await db
    .update(schema.apiKeys)
    .set({ revokedAt })
    .where(eq(schema.apiKeys.id, id))
    .returning();

  if (!found.key.revokedAt) await recordKeyEvent(actor, id, extractSpaceIds(found.key), 'key.revoked');
  const spaceSlugById = new Map<string, string>();
  for (const [spaceId, meta] of spaceById) {
    spaceSlugById.set(spaceId, meta.slug);
  }
  return toPublicKey(updated, found.userName ?? undefined, spaceSlugById);
}

/** A live key plus what `actor` may do with it, hiding keys the actor cannot see. */
async function loadActiveKey(actor: UserPrincipal, id: string) {
  const db = await ensureDbReady();
  const [found] = await db
    .select({ key: schema.apiKeys, userName: schema.user.name, userRole: schema.user.role })
    .from(schema.apiKeys)
    .innerJoin(schema.user, eq(schema.apiKeys.userId, schema.user.id))
    .where(and(eq(schema.apiKeys.id, id), isNull(schema.apiKeys.revokedAt)))
    .limit(1);
  if (!found) throw new DocsError('not_found', 'Unknown key');
  const spaceById = await resolveSpaceMetaMap(db, [
    ...extractSpaceIds(found.key),
    ...extractBoundPrefixSpaceIds(found.key.pathPrefixes),
  ]);
  const memberRoles = isAdminRole(actor.role)
    ? await loadMemberRolesForUser(db, actor.userId)
    : new Map<string, SpaceRole>();
  const access = evaluateAdminKeyAccess(actor, found.key, spaceById, memberRoles);
  const spaceSlugById = new Map([...spaceById].map(([spaceId, meta]) => [spaceId, meta.slug]));
  return { db, ...found, access, spaceById, spaceSlugById };
}

/**
 * Replaces the secret and keeps the key id, so grants and page permissions stay. The old secret
 * stops working as soon as this commits. Only the accountable owner ever sees the new one.
 */
export async function rotateKey(actor: UserPrincipal, id: string): Promise<{ token: string; key: PublicKey }> {
  const { db, key, userName, access, spaceSlugById } = await loadActiveKey(actor, id);
  if (key.userId !== actor.userId) {
    if (!access.canList) throw new DocsError('not_found', 'Unknown key');
    throw new DocsError('forbidden', 'Only the key owner can rotate it. Revoke it instead in an emergency');
  }
  const { token, keyPrefix, keyHash } = newSecret();
  const now = new Date();
  const [updated] = await db
    .update(schema.apiKeys)
    .set({
      keyPrefix,
      keyHash,
      secretCiphertext: sealKeySecret(id, token),
      rotatedAt: now,
      expiresAt: rotatedExpiry(key, now),
      lastUsedAt: null,
    })
    .where(and(eq(schema.apiKeys.id, id), eq(schema.apiKeys.userId, actor.userId), isNull(schema.apiKeys.revokedAt)))
    .returning();
  if (!updated) throw new DocsError('not_found', 'Unknown key');
  await recordKeyEvent(actor, id, extractSpaceIds(key), 'key.rotated', {
    expiresAt: updated.expiresAt?.toISOString() ?? null,
  });
  return { token, key: toPublicKey(updated, userName, spaceSlugById) };
}

/**
 * Hands a service account to another accountable owner. The old secret dies here, because the
 * previous owner knows it; the new owner generates one with `rotateKey`.
 */
export async function transferKey(actor: UserPrincipal, id: string, userId: string): Promise<PublicKey> {
  if (!isAdminRole(actor.role)) throw new DocsError('forbidden', 'Only administrators can change a key owner');
  const { db, key, userRole, access, spaceById, spaceSlugById } = await loadActiveKey(actor, id);
  if (!access.canRevoke) {
    if (access.denyReason === 'not_found') throw new DocsError('not_found', 'Unknown key');
    throw new DocsError('forbidden', 'You do not have permission to change the owner of this key');
  }
  if (isOwnerRole(userRole) && !isOwnerRole(actor.role)) {
    throw new DocsError('forbidden', 'Only a site owner can move a site owner key');
  }
  const [target] = await db
    .select({
      id: schema.user.id,
      name: schema.user.name,
      email: schema.user.email,
      role: schema.user.role,
      disabledAt: schema.user.disabledAt,
    })
    .from(schema.user)
    .where(eq(schema.user.id, userId))
    .limit(1);
  if (!target || target.disabledAt !== null) throw new DocsError('bad_request', 'The new owner must be an active user');
  if (target.id === key.userId) throw new DocsError('bad_request', 'That user already owns this key');
  const role = isValidUserRole(target.role) ? target.role : 'member';
  const targetRoles = await loadMemberRolesForUser(db, target.id);
  const owner = createUserPrincipal({ ...target, role });
  const readsAll = extractSpaceIds(key).every((spaceId) => {
    const space = spaceById.get(spaceId);
    return space && canReadSpaceWithRole(owner, space, targetRoles.get(spaceId) ?? null);
  });
  if (!readsAll) throw new DocsError('bad_request', 'The new owner cannot read every space this key is bound to');

  // The direct-write allowlist was the previous owner's choice, so it ends with the handover.
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(schema.apiKeys)
      .set({
        userId: target.id,
        keyPrefix: 'pending',
        keyHash: `${PENDING_HASH_PREFIX}${randomBytes(32).toString('hex')}`,
        secretCiphertext: null,
        lastUsedAt: null,
      })
      .where(and(eq(schema.apiKeys.id, id), eq(schema.apiKeys.userId, key.userId), isNull(schema.apiKeys.revokedAt)))
      .returning();
    if (row) await clearDirectWritesTx(tx, { type: 'api_key', id }, { actorName: actor.name, actorId: actor.userId });
    return row;
  });
  if (!updated) throw new DocsError('not_found', 'Unknown key');
  await recordKeyEvent(actor, id, extractSpaceIds(key), 'key.transferred', { from: key.userId, to: target.id });
  return toPublicKey(updated, target.name, spaceSlugById);
}

/** Only the creator may touch a key's secret; everyone else sees the same answer as for a missing key. */
async function findOwnKey(actor: UserPrincipal, id: string): Promise<ApiKeyRow> {
  const db = await ensureDbReady();
  const [row] = await db
    .select()
    .from(schema.apiKeys)
    .where(and(eq(schema.apiKeys.id, id), eq(schema.apiKeys.userId, actor.userId)))
    .limit(1);
  if (!row) throw new DocsError('not_found', 'Unknown key');
  return row;
}

const matchesKeyHash = (row: ApiKeyRow, token: string) =>
  !row.keyHash.startsWith(PENDING_HASH_PREFIX) &&
  timingSafeEqual(Buffer.from(digestHex(token), 'hex'), Buffer.from(row.keyHash, 'hex'));

/** Returns the plaintext of the actor's own key, after writing an audit event in each bound space. */
export async function revealKeySecret(actor: UserPrincipal, id: string): Promise<string> {
  const row = await findOwnKey(actor, id);
  if (row.revokedAt) throw new DocsError('not_found', 'Unknown key');
  if (row.secretCiphertext === null) {
    throw new DocsError('not_found', 'This key was issued by an older version and cannot be recovered');
  }
  const token = openKeySecret(row.id, row.secretCiphertext);
  if (token === null || !matchesKeyHash(row, token)) {
    throw new DocsError(
      'invalid_content',
      'The stored copy cannot be decrypted, BETTER_AUTH_SECRET may have changed. The key still works.',
    );
  }

  const db = await ensureDbReady();
  const spaces = await resolveSpaceMetaMap(db, extractSpaceIds(row));
  for (const spaceId of spaces.size > 0 ? spaces.keys() : [DEFAULT_SPACE_ID]) {
    await recordAuditEvent(db, {
      spaceId,
      actorType: 'user',
      actorId: actor.userId,
      actorName: actor.name,
      eventType: 'api_key.secret_revealed',
      targetType: 'api_key',
      targetId: row.id,
      metadata: { keyName: row.name },
    });
  }
  return token;
}

/**
 * Stores a recovery copy supplied by the creator, for keys whose plaintext only lived in a browser.
 * `bad_request` tells the browser its copy is useless; any other error means it should keep it.
 */
export async function storeKeySecret(actor: UserPrincipal, id: string, token: string): Promise<void> {
  const row = await findOwnKey(actor, id);
  if (row.revokedAt) throw new DocsError('bad_request', 'This key is revoked');
  if (!matchesKeyHash(row, token)) {
    throw new DocsError('bad_request', 'Token does not match this key');
  }
  const db = await ensureDbReady();
  await db
    .update(schema.apiKeys)
    .set({ secretCiphertext: sealKeySecret(row.id, token) })
    .where(and(eq(schema.apiKeys.id, row.id), isNull(schema.apiKeys.revokedAt)));
}

/**
 * Verifies a Bearer `sk_doc_...` token against DB `api_keys` joined with its owning `user`.
 * Returns `null` immediately if the key is missing, revoked, or its owner no longer exists.
 * Throws `unauthorized` for a matching key past its expiry, so callers can say why.
 * Effective scopes are always `Key grants ∩ Creator's current role permissions`.
 */
export async function verifyToken(token: string): Promise<ApiKeyPrincipal | null> {
  if (!token.startsWith('sk_doc_')) return verifyOAuthAccessToken(token);
  if (token.length > 200 || token.includes('\0')) return null;

  const candidateHex = digestHex(token);
  const candidateBuf = Buffer.from(candidateHex, 'hex');

  const db = await ensureDbReady();
  const rows = await db
    .select({
      key: schema.apiKeys,
      ownerId: schema.user.id,
      ownerRole: schema.user.role,
      ownerDisabledAt: schema.user.disabledAt,
    })
    .from(schema.apiKeys)
    .innerJoin(schema.user, eq(schema.apiKeys.userId, schema.user.id))
    .where(eq(schema.apiKeys.keyHash, candidateHex))
    .limit(1);

  const found = rows[0];
  if (!found) return null;

  const storedBuf = Buffer.from(found.key.keyHash, 'hex');
  if (storedBuf.length !== candidateBuf.length || !timingSafeEqual(storedBuf, candidateBuf)) {
    return null;
  }

  if (found.key.revokedAt || found.ownerDisabledAt !== null) return null;
  if (isExpired(found.key)) throw new DocsError('unauthorized', API_KEY_EXPIRED_MESSAGE);

  const ownerRole = isValidUserRole(found.ownerRole) ? found.ownerRole : 'member';
  const spaceIds = Array.isArray(found.key.spaceIds)
    ? found.key.spaceIds.filter((id): id is string => typeof id === 'string')
    : ['space_main'];
  const principal = createApiKeyPrincipal({
    keyId: found.key.id,
    keyName: found.key.name,
    userId: found.ownerId,
    userRole: ownerRole,
    scopes: found.key.scopes,
    pathPrefixes: found.key.pathPrefixes,
    spaceIds,
    writeMode: found.key.writeMode ?? 'direct',
  });

  if (principal.scopes.length === 0 || principal.spaceIds.length === 0) return null;

  const now = Date.now();
  if (!found.key.lastUsedAt || now - found.key.lastUsedAt.getTime() > 60_000) {
    await db
      .update(schema.apiKeys)
      .set({ lastUsedAt: new Date(now) })
      .where(eq(schema.apiKeys.id, found.key.id))
      .catch(() => undefined);
  }

  return principal;
}
