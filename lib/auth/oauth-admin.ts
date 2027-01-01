import { and, count, desc, eq, exists, gt, inArray, isNotNull, isNull, lt, max, notExists, or, sql } from 'drizzle-orm';
import { ensureDbReady, schema, type AppDb } from '@/lib/db';
import { DocsError } from '@/lib/errors';
import type { UserPrincipal } from './types';

export const OAUTH_CLIENT_PAGE_SIZE = 50;
export const OAUTH_UNUSED_CLIENT_TTL_SECONDS = 24 * 3600;
export const OAUTH_UNUSED_CLIENT_CAP = 1000;
const OAUTH_UNUSED_CLIENT_GRACE_SECONDS = 3600;
const PRUNE_INTERVAL_MS = 10 * 60 * 1000;

export interface OAuthClientSummary {
  id: string;
  name: string;
  redirectUris: string[];
  allowedScopes: string[];
  registration: 'dynamic' | 'manual';
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  activeGrants: number;
  users: { id: string; name: string; email: string }[];
}

const globalPrune = globalThis as typeof globalThis & { __nextstianOAuthPrunedAt?: number };

export async function listOAuthClients(options: { offset?: number } = {}): Promise<{
  clients: OAuthClientSummary[];
  total: number;
  nextOffset: number | null;
}> {
  const offset = options.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new DocsError('bad_request', 'Invalid offset');
  const db = await ensureDbReady();
  const now = new Date();
  const clients = schema.oauthClients;
  const access = schema.oauthAccessTokens;
  const refresh = schema.oauthRefreshTokens;
  const liveAccess = and(isNull(access.revokedAt), gt(access.expiresAt, now));
  const liveRefresh = and(isNull(refresh.revokedAt), isNull(refresh.usedAt), gt(refresh.expiresAt, now));
  const hasLiveToken = or(
    exists(db.select({ one: sql`1` }).from(access).where(and(eq(access.clientId, clients.id), liveAccess))),
    exists(db.select({ one: sql`1` }).from(refresh).where(and(eq(refresh.clientId, clients.id), liveRefresh))),
  );

  const [{ total }] = await db.select({ total: count() }).from(clients);
  const rows = await db
    .select({
      id: clients.id,
      name: clients.name,
      redirectUris: clients.redirectUris,
      allowedScopes: clients.allowedScopes,
      createdBy: clients.createdBy,
      clientSecretHash: clients.clientSecretHash,
      createdAt: clients.createdAt,
      revokedAt: clients.revokedAt,
    })
    .from(clients)
    .orderBy(sql`(${clients.revokedAt} is not null)`, desc(sql`(${hasLiveToken})`), desc(clients.createdAt), desc(clients.id))
    .limit(OAUTH_CLIENT_PAGE_SIZE)
    .offset(offset);

  const ids = rows.map((row) => row.id);
  const grants = new Map<string, Set<string>>();
  const lastUsed = new Map<string, Date>();
  const users = new Map<string, Map<string, { id: string; name: string; email: string }>>();
  if (ids.length > 0) {
    const usage = await db
      .select({ clientId: access.clientId, lastUsedAt: max(access.lastUsedAt) })
      .from(access)
      .where(inArray(access.clientId, ids))
      .groupBy(access.clientId);
    for (const row of usage) if (row.lastUsedAt) lastUsed.set(row.clientId, row.lastUsedAt);
    const accessRows = await db
      .select({
        clientId: access.clientId,
        familyId: access.familyId,
        userId: schema.user.id,
        userName: schema.user.name,
        userEmail: schema.user.email,
      })
      .from(access)
      .innerJoin(schema.user, eq(access.userId, schema.user.id))
      .where(and(inArray(access.clientId, ids), liveAccess));
    const refreshRows = await db
      .select({
        clientId: refresh.clientId,
        familyId: refresh.familyId,
        userId: schema.user.id,
        userName: schema.user.name,
        userEmail: schema.user.email,
      })
      .from(refresh)
      .innerJoin(schema.user, eq(refresh.userId, schema.user.id))
      .where(and(inArray(refresh.clientId, ids), liveRefresh));

    const addGrant = (row: { clientId: string; familyId: string; userId: string; userName: string; userEmail: string }) => {
      grants.set(row.clientId, (grants.get(row.clientId) ?? new Set()).add(row.familyId));
      const members = users.get(row.clientId) ?? new Map();
      members.set(row.userId, { id: row.userId, name: row.userName, email: row.userEmail });
      users.set(row.clientId, members);
    };
    accessRows.forEach(addGrant);
    refreshRows.forEach(addGrant);
  }

  return {
    clients: rows.map((row) => ({
      id: row.id,
      name: row.name,
      redirectUris: row.redirectUris,
      allowedScopes: row.allowedScopes,
      registration: row.createdBy === null && row.clientSecretHash === null ? 'dynamic' : 'manual',
      createdAt: row.createdAt.toISOString(),
      revokedAt: row.revokedAt?.toISOString() ?? null,
      lastUsedAt: lastUsed.get(row.id)?.toISOString() ?? null,
      activeGrants: row.revokedAt ? 0 : (grants.get(row.id)?.size ?? 0),
      users: row.revokedAt ? [] : Array.from(users.get(row.id)?.values() ?? []),
    })),
    total,
    nextOffset: offset + rows.length < total ? offset + rows.length : null,
  };
}

/**
 * Revokes a client and everything issued to it in one transaction. Token checks also
 * reject any revoked client, which covers tokens inserted by a concurrently running exchange.
 */
export async function revokeOAuthClient(admin: UserPrincipal, clientId: string) {
  if (!clientId || clientId.length > 200 || clientId.includes('\0')) {
    throw new DocsError('bad_request', 'Invalid OAuth client id');
  }
  const db = await ensureDbReady();
  const result = await db.transaction(async (tx) => {
    const [client] = await tx
      .select({ id: schema.oauthClients.id, revokedAt: schema.oauthClients.revokedAt })
      .from(schema.oauthClients)
      .where(eq(schema.oauthClients.id, clientId))
      .for('no key update');
    if (!client) throw new DocsError('not_found', 'OAuth client not found');
    const now = new Date();
    const revokedAt = client.revokedAt ?? now;
    if (!client.revokedAt) {
      await tx.update(schema.oauthClients).set({ revokedAt }).where(eq(schema.oauthClients.id, clientId));
    }
    // Codes go first: this waits for an in-flight exchange, so the updates below see its tokens.
    await tx.delete(schema.oauthAuthorizationCodes).where(eq(schema.oauthAuthorizationCodes.clientId, clientId));
    await tx
      .update(schema.oauthGrants)
      .set({ revokedAt: now })
      .where(and(eq(schema.oauthGrants.clientId, clientId), isNull(schema.oauthGrants.revokedAt)));
    const accessTokens = await tx
      .update(schema.oauthAccessTokens)
      .set({ revokedAt: now })
      .where(and(eq(schema.oauthAccessTokens.clientId, clientId), isNull(schema.oauthAccessTokens.revokedAt)))
      .returning({ id: schema.oauthAccessTokens.id });
    const refreshTokens = await tx
      .update(schema.oauthRefreshTokens)
      .set({ revokedAt: now })
      .where(and(eq(schema.oauthRefreshTokens.clientId, clientId), isNull(schema.oauthRefreshTokens.revokedAt)))
      .returning({ id: schema.oauthRefreshTokens.id });
    return {
      id: clientId,
      revokedAt: revokedAt.toISOString(),
      revokedAccessTokens: accessTokens.length,
      revokedRefreshTokens: refreshTokens.length,
    };
  });
  console.info(`[oauth] client_revoked client=${result.id} by=${admin.userId}`);
  return result;
}

/** A dynamic client older than `minAgeSeconds` with no token history and no authorization in progress. */
function unusedDynamicClient(db: AppDb, now: Date, minAgeSeconds: number) {
  const clients = schema.oauthClients;
  const access = schema.oauthAccessTokens;
  const refresh = schema.oauthRefreshTokens;
  const codes = schema.oauthAuthorizationCodes;
  return and(
    isNull(clients.createdBy),
    isNull(clients.clientSecretHash),
    isNull(clients.revokedAt),
    lt(clients.createdAt, new Date(now.getTime() - minAgeSeconds * 1000)),
    notExists(db.select({ one: sql`1` }).from(access).where(eq(access.clientId, clients.id))),
    notExists(db.select({ one: sql`1` }).from(refresh).where(eq(refresh.clientId, clients.id))),
    notExists(
      db
        .select({ one: sql`1` })
        .from(codes)
        .where(and(eq(codes.clientId, clients.id), or(isNotNull(codes.consumedAt), gt(codes.expiresAt, now)))),
    ),
  );
}

/**
 * Deletes dynamically registered clients that never received a token and have no
 * authorization in progress. Clients that ever held tokens are kept, because MCP
 * clients cache their client_id and reuse it when they re-authorize.
 */
export async function pruneUnusedOAuthClients(now = new Date()): Promise<number> {
  const db = await ensureDbReady();
  const removed = await db
    .delete(schema.oauthClients)
    .where(unusedDynamicClient(db, now, OAUTH_UNUSED_CLIENT_TTL_SECONDS))
    .returning({ id: schema.oauthClients.id });
  return removed.length;
}

/**
 * Bounds stored unused registrations by evicting the oldest ones past a grace period,
 * so a flood cannot grow the table or lock new clients out for the whole TTL.
 */
export async function capUnusedOAuthClients(now = new Date(), cap = OAUTH_UNUSED_CLIENT_CAP): Promise<number> {
  const db = await ensureDbReady();
  const clients = schema.oauthClients;
  const [{ total }] = await db.select({ total: count() }).from(clients).where(unusedDynamicClient(db, now, 0));
  const overflow = total - cap + 1;
  if (overflow <= 0) return 0;
  const evictable = unusedDynamicClient(db, now, OAUTH_UNUSED_CLIENT_GRACE_SECONDS);
  const oldest = await db.select({ id: clients.id }).from(clients).where(evictable).orderBy(clients.createdAt).limit(overflow);
  if (oldest.length === 0) return 0;
  const removed = await db
    .delete(clients)
    .where(and(inArray(clients.id, oldest.map((row) => row.id)), evictable))
    .returning({ id: clients.id });
  return removed.length;
}

export async function pruneUnusedOAuthClientsIfDue(now = Date.now()): Promise<void> {
  if (now - (globalPrune.__nextstianOAuthPrunedAt ?? 0) < PRUNE_INTERVAL_MS) return;
  globalPrune.__nextstianOAuthPrunedAt = now;
  await pruneUnusedOAuthClients(new Date(now));
}

export function resetOAuthPruneScheduleForTests(): void {
  delete globalPrune.__nextstianOAuthPrunedAt;
}
