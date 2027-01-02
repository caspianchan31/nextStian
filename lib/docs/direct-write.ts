import { and, eq, gt, inArray, sql } from 'drizzle-orm';
import type { ApiKeyPrincipal, Principal } from '../auth/types';
import { schema, type AppDbOrTx } from '../db';
import { isWithinPrefixes } from './paths';

/** What a direct-write entry belongs to: an API key, or an OAuth grant family (pairing codes included). */
export interface DirectWriteCredential {
  type: 'api_key' | 'oauth_grant';
  id: string;
}

/** A page a write is aimed at. `documentId` is null for a page that does not exist yet. */
export interface DirectWriteTarget {
  documentId: string | null;
  path: string;
}

type EntryRow = typeof schema.directWriteAllowlist.$inferSelect;

export function credentialOf(principal: ApiKeyPrincipal): DirectWriteCredential {
  return principal.grantFamilyId
    ? { type: 'oauth_grant', id: principal.grantFamilyId }
    : { type: 'api_key', id: principal.keyId };
}

export function isProposeModePrincipal(principal: Principal): principal is ApiKeyPrincipal {
  return principal.kind === 'api_key' && principal.writeMode === 'propose';
}

export function entryCovers(
  entry: Pick<EntryRow, 'targetType' | 'folder' | 'documentId'>,
  target: DirectWriteTarget,
): boolean {
  if (entry.targetType === 'page') return Boolean(target.documentId) && entry.documentId === target.documentId;
  // Same matching as key path prefixes: the folder, pages inside it, and its own `<folder>.mdx`.
  return Boolean(entry.folder) && isWithinPrefixes(target.path, [entry.folder!]);
}

/**
 * Whether the credential behind `principal` still exists, belongs to the same person and was not
 * limited to proposals by the app that asked for it. With `lock`, the row is held in share mode
 * until the transaction ends, so revoking or handing over the credential waits for the write.
 */
export async function credentialAllowsDirectWriteTx(
  tx: AppDbOrTx,
  credential: DirectWriteCredential,
  ownerUserId: string,
  lock: boolean,
  now = new Date(),
): Promise<boolean> {
  if (credential.type === 'api_key') {
    const query = tx
      .select({
        userId: schema.apiKeys.userId,
        revokedAt: schema.apiKeys.revokedAt,
        expiresAt: schema.apiKeys.expiresAt,
        writeMode: schema.apiKeys.writeMode,
      })
      .from(schema.apiKeys)
      .where(eq(schema.apiKeys.id, credential.id))
      .limit(1);
    const [row] = lock ? await query.for('share') : await query;
    return Boolean(
      row &&
        row.userId === ownerUserId &&
        !row.revokedAt &&
        row.writeMode === 'propose' &&
        !(row.expiresAt && row.expiresAt.getTime() <= now.getTime()),
    );
  }
  const query = tx
    .select({
      userId: schema.oauthGrants.userId,
      revokedAt: schema.oauthGrants.revokedAt,
      expiresAt: schema.oauthGrants.expiresAt,
      writeMode: schema.oauthGrants.writeMode,
      requestedWriteMode: schema.oauthGrants.requestedWriteMode,
    })
    .from(schema.oauthGrants)
    .where(eq(schema.oauthGrants.id, credential.id))
    .limit(1);
  const [row] = lock ? await query.for('share') : await query;
  return Boolean(
    row &&
      row.userId === ownerUserId &&
      !row.revokedAt &&
      row.writeMode === 'propose' &&
      row.requestedWriteMode !== 'propose' &&
      !(row.expiresAt && row.expiresAt.getTime() <= now.getTime()),
  );
}

/** Approved, unexpired entries of one credential in the given spaces. */
export async function activeEntriesTx(
  tx: AppDbOrTx,
  credential: DirectWriteCredential,
  ownerUserId: string,
  spaceIds: readonly string[],
  lock: boolean,
  now = new Date(),
): Promise<EntryRow[]> {
  if (spaceIds.length === 0) return [];
  const table = schema.directWriteAllowlist;
  const query = tx
    .select()
    .from(table)
    .where(
      and(
        eq(table.credentialType, credential.type),
        eq(table.credentialId, credential.id),
        eq(table.ownerUserId, ownerUserId),
        inArray(table.spaceId, [...spaceIds]),
        eq(table.status, 'approved'),
        gt(table.expiresAt, now),
      ),
    )
    .orderBy(table.id);
  return lock ? query.for('share') : query;
}

/**
 * Whether every target may be written directly by a proposal-mode principal. Call it inside the
 * write transaction with `lock`, after the space lock, so approving or removing an entry, or
 * revoking the credential, is ordered against the write. Only MCP writes use the allowlist.
 */
export async function directWriteAllowedTx(
  tx: AppDbOrTx,
  principal: Principal,
  targets: ReadonlyArray<DirectWriteTarget & { spaceId: string }>,
  options: { viaMcp?: boolean; lock: boolean },
): Promise<boolean> {
  if (!isProposeModePrincipal(principal) || options.viaMcp !== true || targets.length === 0) return false;
  const credential = credentialOf(principal);
  const now = new Date();
  if (!(await credentialAllowsDirectWriteTx(tx, credential, principal.userId, options.lock, now))) return false;
  const spaceIds = [...new Set(targets.map((target) => target.spaceId))];
  const entries = await activeEntriesTx(tx, credential, principal.userId, spaceIds, options.lock, now);
  return targets.every((target) =>
    entries.some((entry) => entry.spaceId === target.spaceId && entryCovers(entry, target)),
  );
}

/** Ends every open entry of a credential, for example when an API key gets a new owner. */
export async function clearDirectWritesTx(
  tx: AppDbOrTx,
  credential: DirectWriteCredential,
  options: { spaceId?: string; actorName: string; actorId?: string | null },
): Promise<number> {
  const table = schema.directWriteAllowlist;
  const rows = await tx
    .update(table)
    .set({ status: 'revoked', decidedAt: new Date(), decidedById: options.actorId ?? null, decidedByName: options.actorName })
    .where(
      and(
        eq(table.credentialType, credential.type),
        eq(table.credentialId, credential.id),
        options.spaceId ? eq(table.spaceId, options.spaceId) : undefined,
        inArray(table.status, ['pending', 'approved']),
      ),
    )
    .returning({ id: table.id });
  return rows.length;
}

/** Counts of live approved entries per API key id, for key lists. */
export async function countActiveDirectWrites(
  db: AppDbOrTx,
  type: DirectWriteCredential['type'],
  ids: readonly string[],
): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map();
  const table = schema.directWriteAllowlist;
  const rows = await db
    .select({ credentialId: table.credentialId, total: sql<number>`count(*)::int` })
    .from(table)
    .where(
      and(
        eq(table.credentialType, type),
        inArray(table.credentialId, [...ids]),
        eq(table.status, 'approved'),
        gt(table.expiresAt, new Date()),
      ),
    )
    .groupBy(table.credentialId);
  return new Map(rows.map((row) => [row.credentialId, Number(row.total)]));
}

/** Open entries of one API key in one space, for the access review and page access views. */
export async function activeEntriesForKeys(
  db: AppDbOrTx,
  keys: ReadonlyArray<{ id: string; userId: string }>,
  spaceId: string,
): Promise<Map<string, EntryRow[]>> {
  const result = new Map<string, EntryRow[]>();
  for (const key of keys) {
    result.set(key.id, await activeEntriesTx(db, { type: 'api_key', id: key.id }, key.userId, [spaceId], false));
  }
  return result;
}
