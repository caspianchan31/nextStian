import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { DEFAULT_SPACE_ID, ensureDbReady, schema, type AppDbOrTx } from '@/lib/db';
import type { ApiKeyRow } from '@/lib/db/schema';
import { normalizePathPrefix } from '../docs/paths';
import { DocsError } from '../errors';
import {
  canReadSpaceWithRole,
  createApiKeyPrincipal,
  hasScope,
  isAdminRole,
  isValidScope,
  isValidUserRole,
  SCOPES,
  type ApiKeyPrincipal,
  type Scope,
  type SpaceRole,
  type UserPrincipal,
} from './types';

const NOT_FOUND_MESSAGE = 'Document or space not found';
const MAX_SPACES_PER_KEY = 50;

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
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export interface IssueInput {
  name: string;
  scopes: string[];
  pathPrefixes: string[];
  spaceIds?: string[];
  spaceSlugs?: string[];
}

const digestHex = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

function extractSpaceIds(row: ApiKeyRow): string[] {
  if (!Array.isArray(row.spaceIds)) return [DEFAULT_SPACE_ID];
  return row.spaceIds.filter((id): id is string => typeof id === 'string');
}

async function resolveSpaceSlugMap(
  db: AppDbOrTx,
  spaceIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueIds = Array.from(new Set(spaceIds));
  if (uniqueIds.length === 0) return new Map();
  const rows = await db
    .select({ id: schema.spaces.id, slug: schema.spaces.slug })
    .from(schema.spaces)
    .where(inArray(schema.spaces.id, uniqueIds));
  return new Map(rows.map((row) => [row.id, row.slug]));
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
    pathPrefixes: [...row.pathPrefixes],
    spaceIds,
    spaceSlugs,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : undefined,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : undefined,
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

  const allSpaceIds = rows.flatMap((row) => extractSpaceIds(row.key));
  const spaceSlugById = await resolveSpaceSlugMap(db, allSpaceIds);

  return rows.map((row) => toPublicKey(row.key, row.userName ?? undefined, spaceSlugById));
}

export async function issueKey(
  creator: UserPrincipal,
  input: IssueInput,
): Promise<{ token: string; key: PublicKey }> {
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

  // Enforce role ceiling at issuance time (effective intersection is also enforced on verifyToken).
  for (const scope of scopes) {
    if (!hasScope(creator, scope)) {
      throw new DocsError('forbidden', `Your role (${creator.role}) cannot issue keys with "${scope}" scope`);
    }
  }

  if (input.pathPrefixes.length === 0 || input.pathPrefixes.length > 20) {
    throw new DocsError('bad_request', 'Give 1 to 20 path prefixes, e.g. content/docs/* or main/mcp/*');
  }
  const pathPrefixes = input.pathPrefixes.map((prefix) => {
    if (typeof prefix !== 'string' || prefix.includes('\0') || prefix.trim() === '') {
      throw new DocsError('bad_request', 'A path prefix cannot be blank or contain NUL bytes');
    }
    return normalizePathPrefix(prefix);
  });

  const db = await ensureDbReady();

  // Resolve and authorize target spaces. Default strictly to ['space_main'].
  const requestedIds: string[] = [];
  if (input.spaceIds !== undefined) {
    requestedIds.push(...dedupeCleanStrings(input.spaceIds, 'spaceIds'));
  }

  const slugMap = new Map<string, string>();
  if (input.spaceSlugs !== undefined) {
    const cleanedSlugs = dedupeCleanStrings(input.spaceSlugs, 'spaceSlugs').map((s) => s.toLowerCase());
    const slugRows = await db
      .select({
        id: schema.spaces.id,
        slug: schema.spaces.slug,
        visibility: schema.spaces.visibility,
      })
      .from(schema.spaces)
      .where(inArray(schema.spaces.slug, cleanedSlugs));

    const bySlug = new Map(slugRows.map((row) => [row.slug, row]));
    for (const slug of cleanedSlugs) {
      const found = bySlug.get(slug);
      if (!found) {
        throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      }
      requestedIds.push(found.id);
      slugMap.set(found.id, found.slug);
    }
  }

  const dedupedSpaceIds =
    input.spaceIds === undefined && input.spaceSlugs === undefined
      ? [DEFAULT_SPACE_ID]
      : Array.from(new Set(requestedIds));

  if (dedupedSpaceIds.length === 0 || dedupedSpaceIds.length > MAX_SPACES_PER_KEY) {
    throw new DocsError('bad_request', '"spaceIds" must contain 1 to 50 spaces');
  }

  const targetSpaces = await db
    .select({
      id: schema.spaces.id,
      slug: schema.spaces.slug,
      visibility: schema.spaces.visibility,
    })
    .from(schema.spaces)
    .where(inArray(schema.spaces.id, dedupedSpaceIds));

  const spaceById = new Map(targetSpaces.map((space) => [space.id, space]));

  const membershipRows = await db
    .select({
      spaceId: schema.spaceMembers.spaceId,
      role: schema.spaceMembers.role,
    })
    .from(schema.spaceMembers)
    .where(
      and(
        eq(schema.spaceMembers.userId, creator.userId),
        inArray(schema.spaceMembers.spaceId, dedupedSpaceIds),
      ),
    );
  const memberRoleBySpaceId = new Map<string, SpaceRole>(
    membershipRows.map((row) => [row.spaceId, row.role]),
  );

  for (const spaceId of dedupedSpaceIds) {
    const space = spaceById.get(spaceId);
    if (!space) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    const memberRole = memberRoleBySpaceId.get(space.id) ?? null;
    if (!canReadSpaceWithRole(creator, space, memberRole)) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }
    slugMap.set(space.id, space.slug);
  }

  const token = `sk_doc_${randomBytes(32).toString('base64url')}`;
  const id = `key_${randomBytes(6).toString('hex')}`;
  const keyPrefix = token.slice(0, 11);
  const keyHash = digestHex(token);
  const now = new Date();

  const [inserted] = await db
    .insert(schema.apiKeys)
    .values({
      id,
      userId: creator.userId,
      name,
      keyPrefix,
      keyHash,
      scopes,
      pathPrefixes,
      spaceIds: dedupedSpaceIds,
      createdAt: now,
    })
    .returning();

  return {
    token,
    key: toPublicKey(inserted, creator.name, slugMap),
  };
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

  if (!isAdminRole(actor.role) && found.key.userId !== actor.userId) {
    throw new DocsError('forbidden', 'You can only revoke your own API keys');
  }

  const revokedAt = found.key.revokedAt ?? new Date();
  const [updated] = await db
    .update(schema.apiKeys)
    .set({ revokedAt })
    .where(eq(schema.apiKeys.id, id))
    .returning();

  const spaceSlugById = await resolveSpaceSlugMap(db, extractSpaceIds(updated));
  return toPublicKey(updated, found.userName ?? undefined, spaceSlugById);
}

/**
 * Verifies a Bearer `sk_doc_...` token against DB `api_keys` joined with its owning `user`.
 * Returns `null` immediately if the key is missing, revoked, or its owner no longer exists.
 * Effective scopes are always `Key grants ∩ Creator's current role permissions`.
 */
export async function verifyToken(token: string): Promise<ApiKeyPrincipal | null> {
  if (!token.startsWith('sk_doc_') || token.length > 200 || token.includes('\0')) return null;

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
