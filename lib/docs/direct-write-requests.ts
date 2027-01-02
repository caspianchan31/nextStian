import { randomBytes } from 'node:crypto';
import { and, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { principalAuditActor, recordAuditEventSafe } from '../audit/service';
import {
  canWriteSpaceWithRole,
  createApiKeyPrincipal,
  isPathAllowedInSpace,
  isValidScope,
  isValidUserRole,
  type ApiKeyPrincipal,
  type Principal,
  type Scope,
  type UserPrincipal,
} from '../auth/types';
import { notify } from '../collab/store';
import { DEFAULT_SPACE_SLUG, ensureDbReady, schema, type AppDbOrTx, type AppTx } from '../db';
import { DocsError } from '../errors';
import {
  activeEntriesTx,
  credentialAllowsDirectWriteTx,
  credentialOf,
  type DirectWriteCredential,
} from './direct-write';
import { assertPageAccess } from './page-permissions';
import { normalizeFolderPath } from './paths';
import { getMemberRole, lockSpaceForWriteTx, NOT_FOUND_MESSAGE, readDoc, resolveAuthorizedSpace } from './service';
import { assertNoNul } from './validate';

/** Days an approved entry may last. */
export const DIRECT_WRITE_DAYS = [1, 7, 30] as const;
export const DEFAULT_DIRECT_WRITE_DAYS = 7;
/** Open requests one credential may have at a time. */
export const MAX_PENDING_DIRECT_WRITE_REQUESTS = 5;
/** Hours a request waits for a decision before it lapses. */
export const DIRECT_WRITE_REQUEST_HOURS = 24;
/** Hours after a rejection before the same folder or page may be asked for again. */
export const DIRECT_WRITE_REJECTED_HOURS = 24;
const MAX_REASON_LENGTH = 500;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const NOT_FOUND = 'Direct-write entry not found';

export const PROPOSE_ONLY_APP_MESSAGE =
  'This app was authorized for proposals only (it asked with write_mode=propose), so it cannot get a direct-write allowlist. To write directly, authorize the app again without write_mode=propose.';

type EntryRow = typeof schema.directWriteAllowlist.$inferSelect;

export type DirectWriteTargetView =
  | { type: 'folder'; folder: string }
  | { type: 'page'; documentId: string; title: string; path: string };

export interface DirectWriteEntry {
  id: string;
  credential: DirectWriteCredential & { name: string };
  space: { id: string; slug: string; name: string };
  target: DirectWriteTargetView;
  status: 'pending' | 'approved';
  /** Written by the requester; show it as plain text. */
  reason: string;
  requestedByName: string;
  createdAt: string;
  /** Pending only: when the request lapses. */
  requestExpiresAt: string | null;
  /** Approved only: when direct writes stop. */
  expiresAt: string | null;
  decidedByName: string | null;
}

export interface DirectWriteCredentialOption extends DirectWriteCredential {
  name: string;
  /** False for an app authorized for proposals only; it can never get an allowlist. */
  allowlistable: boolean;
  spaces: { id: string; slug: string; name: string }[];
}

const newEntryId = () => `dw_${randomBytes(8).toString('hex')}`;

function requestLapsed(row: Pick<EntryRow, 'createdAt'>, now: Date): boolean {
  return now.getTime() - row.createdAt.getTime() >= DIRECT_WRITE_REQUEST_HOURS * HOUR_MS;
}

function isOpen(row: EntryRow, now: Date): boolean {
  if (row.status === 'pending') return !requestLapsed(row, now);
  return row.status === 'approved' && row.expiresAt !== null && row.expiresAt.getTime() > now.getTime();
}

function parseDays(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_DIRECT_WRITE_DAYS;
  if (!(DIRECT_WRITE_DAYS as readonly unknown[]).includes(value)) {
    throw new DocsError('bad_request', `"days" must be one of ${DIRECT_WRITE_DAYS.join(', ')}`);
  }
  return value as number;
}

function parseId(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 100 || value.includes('\0')) {
    throw new DocsError('bad_request', 'Invalid direct-write entry id');
  }
  return value;
}

function parseReason(value: unknown): string {
  if (typeof value !== 'string') throw new DocsError('bad_request', '"reason" is required');
  assertNoNul(value, 'Reason');
  // Plain text on one screen: control characters other than line breaks are dropped.
  const reason = value.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim();
  if (!reason) throw new DocsError('bad_request', '"reason" is required');
  if (reason.length > MAX_REASON_LENGTH) {
    throw new DocsError('bad_request', `"reason" may have at most ${MAX_REASON_LENGTH} characters`);
  }
  return reason;
}

function parseFolder(value: string): string {
  assertNoNul(value, 'Folder');
  const folder = normalizeFolderPath(value.replace(/\/?\*+$/, ''));
  if (!folder) {
    throw new DocsError(
      'bad_request',
      'Ask for a folder or a single page, not a whole space. To write directly everywhere, the user can change the write mode on /keys.',
    );
  }
  return folder;
}

async function lockCredentialRequestsTx(tx: AppTx, credential: DirectWriteCredential): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`direct-write:${credential.type}:${credential.id}`}))`);
}

/** The credential as the principal it acts as, loaded live, or `not_found` unless `user` owns it. */
async function credentialPrincipalTx(
  tx: AppDbOrTx,
  user: UserPrincipal,
  credential: DirectWriteCredential,
): Promise<{ principal: ApiKeyPrincipal; name: string }> {
  const now = Date.now();
  if (credential.type === 'api_key') {
    const [row] = await tx
      .select({ key: schema.apiKeys, userRole: schema.user.role })
      .from(schema.apiKeys)
      .innerJoin(schema.user, eq(schema.apiKeys.userId, schema.user.id))
      .where(eq(schema.apiKeys.id, credential.id))
      .limit(1);
    if (!row || row.key.userId !== user.userId || row.key.revokedAt) throw new DocsError('not_found', NOT_FOUND);
    if (row.key.expiresAt && row.key.expiresAt.getTime() <= now) {
      throw new DocsError('bad_request', 'This API key has expired');
    }
    if (row.key.writeMode !== 'propose') {
      throw new DocsError('bad_request', 'This API key already writes directly; an allowlist only applies to proposal mode');
    }
    return {
      name: row.key.name,
      principal: createApiKeyPrincipal({
        keyId: row.key.id,
        keyName: row.key.name,
        userId: row.key.userId,
        userRole: isValidUserRole(row.userRole) ? row.userRole : 'member',
        scopes: row.key.scopes,
        pathPrefixes: row.key.pathPrefixes,
        spaceIds: row.key.spaceIds,
        writeMode: row.key.writeMode,
      }),
    };
  }
  const [row] = await tx
    .select({ grant: schema.oauthGrants, clientName: schema.oauthClients.name, clientRevokedAt: schema.oauthClients.revokedAt })
    .from(schema.oauthGrants)
    .innerJoin(schema.oauthClients, eq(schema.oauthGrants.clientId, schema.oauthClients.id))
    .where(eq(schema.oauthGrants.id, credential.id))
    .limit(1);
  if (!row || row.grant.userId !== user.userId || row.grant.revokedAt || row.clientRevokedAt) {
    throw new DocsError('not_found', NOT_FOUND);
  }
  if (row.grant.expiresAt && row.grant.expiresAt.getTime() <= now) {
    throw new DocsError('bad_request', 'This app authorization has expired');
  }
  if (row.grant.requestedWriteMode === 'propose') throw new DocsError('forbidden', PROPOSE_ONLY_APP_MESSAGE);
  if (row.grant.writeMode !== 'propose') {
    throw new DocsError('bad_request', 'This app authorization already writes directly; an allowlist only applies to proposal mode');
  }
  return {
    name: row.clientName,
    principal: createApiKeyPrincipal({
      keyId: `oauth-grant:${row.grant.id}`,
      keyName: `OAuth · ${row.grant.clientId}`,
      userId: user.userId,
      userRole: user.role,
      pagePermissionSubject: { type: 'user', id: user.userId },
      scopes: row.grant.scopes.filter(isValidScope) as Scope[],
      pathPrefixes: row.grant.pathPrefixes,
      spaceIds: row.grant.spaceIds,
      writeMode: 'propose',
      grantFamilyId: row.grant.id,
    }),
  };
}

/**
 * Checks, for the owner approving or adding an entry, that it stays inside what the credential may
 * already reach (space, write scope, path scope, page permissions) and that the owner may edit it.
 */
async function assertEntryWithinReachTx(
  tx: AppDbOrTx,
  user: UserPrincipal,
  credential: ApiKeyPrincipal,
  spaceId: string,
  target: { folder: string } | { documentId: string },
): Promise<void> {
  const [space] = await tx.select().from(schema.spaces).where(eq(schema.spaces.id, spaceId)).limit(1);
  if (!space) throw new DocsError('not_found', NOT_FOUND);
  const memberRole = await getMemberRole(tx, space.id, user.userId);
  if (!canWriteSpaceWithRole(credential, space, 'write', memberRole, true)) {
    throw new DocsError('forbidden', 'This credential cannot write in that space, so it cannot write there directly either');
  }
  if (!canWriteSpaceWithRole(user, space, 'write', memberRole)) {
    throw new DocsError('forbidden', 'You need edit permission in that space to allow direct writes there');
  }
  if ('folder' in target) {
    if (!isPathAllowedInSpace(credential, space.id, target.folder)) {
      throw new DocsError('forbidden', 'That folder is outside the pages this credential may reach');
    }
    return;
  }
  const [page] = await tx
    .select({
      id: schema.documents.id,
      spaceId: schema.documents.spaceId,
      parentId: schema.documents.parentId,
      path: schema.documents.path,
      accessMode: schema.documents.accessMode,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.id, target.documentId), eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)))
    .limit(1);
  if (!page) throw new DocsError('not_found', 'Page not found');
  if (!isPathAllowedInSpace(credential, space.id, page.path)) {
    throw new DocsError('forbidden', 'That page is outside the pages this credential may reach');
  }
  await assertPageAccess(tx, credential, space, memberRole, page, 'edit', page.path).catch(() => {
    throw new DocsError('forbidden', 'This credential cannot edit that page');
  });
  await assertPageAccess(tx, user, space, memberRole, page, 'edit', page.path).catch(() => {
    throw new DocsError('forbidden', 'You need edit permission on that page to allow direct writes there');
  });
}

function sameTarget(row: EntryRow, target: { folder: string } | { documentId: string }): boolean {
  return 'folder' in target
    ? row.targetType === 'folder' && row.folder === target.folder
    : row.targetType === 'page' && row.documentId === target.documentId;
}

async function entriesForTargetTx(
  tx: AppDbOrTx,
  credential: DirectWriteCredential,
  spaceId: string,
  target: { folder: string } | { documentId: string },
): Promise<EntryRow[]> {
  const table = schema.directWriteAllowlist;
  const rows = await tx
    .select()
    .from(table)
    .where(and(eq(table.credentialType, credential.type), eq(table.credentialId, credential.id), eq(table.spaceId, spaceId)))
    .orderBy(desc(table.createdAt), desc(table.id));
  return rows.filter((row) => sameTarget(row, target));
}

export interface DirectWriteRequestResult {
  id: string;
  status: 'pending' | 'approved';
  space: string;
  folder?: string;
  page?: { id: string; path: string };
  requestExpiresAt?: string;
  expiresAt?: string;
  message: string;
}

/**
 * MCP `request_direct_write`: asks the credential owner to let this proposal-mode key or grant
 * write one folder or page directly. Asking again for the same folder or page returns the open
 * entry, so the caller can see whether it was approved.
 */
export async function requestDirectWrite(
  principal: Principal,
  input: { space?: unknown; folder?: unknown; path?: unknown; reason?: unknown },
): Promise<DirectWriteRequestResult | { status: 'not_needed'; message: string }> {
  if (principal.kind !== 'api_key') {
    throw new DocsError('forbidden', 'Only API keys and app authorizations can ask for direct writes');
  }
  if (principal.writeMode !== 'propose') {
    return { status: 'not_needed', message: 'This credential already writes directly; no allowlist is needed.' };
  }
  const hasFolder = typeof input.folder === 'string' && input.folder.trim() !== '';
  const hasPath = typeof input.path === 'string' && input.path.trim() !== '';
  if (hasFolder === hasPath) throw new DocsError('bad_request', 'Pass exactly one of "folder" or "path"');
  if (input.space !== undefined && typeof input.space !== 'string') throw new DocsError('bad_request', '"space" must be a string');
  assertNoNul(input.space as string | undefined, 'Space');
  const reason = parseReason(input.reason);
  const credential = credentialOf(principal);
  const db = await ensureDbReady();

  if (credential.type === 'oauth_grant') {
    const [grant] = await db
      .select({ requestedWriteMode: schema.oauthGrants.requestedWriteMode })
      .from(schema.oauthGrants)
      .where(eq(schema.oauthGrants.id, credential.id))
      .limit(1);
    if (!grant) throw new DocsError('forbidden', 'This app authorization must be renewed before it can ask for direct writes');
    if (grant.requestedWriteMode === 'propose') throw new DocsError('forbidden', PROPOSE_ONLY_APP_MESSAGE);
  }

  const slug = (input.space as string | undefined)?.trim() || DEFAULT_SPACE_SLUG;
  const space = await resolveAuthorizedSpace(db, principal, slug, 'write', { viaMcp: true });
  let target: { folder: string } | { documentId: string };
  let page: { id: string; path: string } | undefined;
  if (hasFolder) {
    const folder = parseFolder(input.folder as string);
    if (!isPathAllowedInSpace(principal, space.id, folder)) {
      throw new DocsError('forbidden', `Folder is outside the allowed prefixes of this credential: ${space.slug}/${folder}`);
    }
    target = { folder };
  } else {
    const doc = await readDoc(principal, input.path as string, space.slug);
    const [row] = await db
      .select({ id: schema.documents.id, spaceId: schema.documents.spaceId, parentId: schema.documents.parentId, accessMode: schema.documents.accessMode, path: schema.documents.path })
      .from(schema.documents)
      .where(and(eq(schema.documents.id, doc.docId), isNull(schema.documents.deletedAt)))
      .limit(1);
    if (!row) throw new DocsError('not_found', 'Document or space not found');
    await assertPageAccess(db, principal, space, await getMemberRole(db, space.id, principal.userId), row, 'edit', row.path);
    target = { documentId: row.id };
    page = { id: row.id, path: row.path };
  }

  const now = new Date();
  const outcome = await db.transaction(async (tx) => {
    await lockCredentialRequestsTx(tx, credential);
    const existing = await entriesForTargetTx(tx, credential, space.id, target);
    const open = existing.find((row) => isOpen(row, now) && row.ownerUserId === principal.userId);
    if (open) return { row: open, created: false };
    const rejected = existing.find(
      (row) => row.status === 'rejected' && row.decidedAt && now.getTime() - row.decidedAt.getTime() < DIRECT_WRITE_REJECTED_HOURS * HOUR_MS,
    );
    if (rejected) {
      const retryAt = new Date(rejected.decidedAt!.getTime() + DIRECT_WRITE_REJECTED_HOURS * HOUR_MS);
      throw new DocsError('forbidden', `The user rejected this request. Do not ask again for the same folder or page before ${retryAt.toISOString()}.`, {
        retryAfter: retryAt.toISOString(),
      });
    }
    const table = schema.directWriteAllowlist;
    const [pending] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(table)
      .where(
        and(
          eq(table.credentialType, credential.type),
          eq(table.credentialId, credential.id),
          eq(table.status, 'pending'),
          gt(table.createdAt, new Date(now.getTime() - DIRECT_WRITE_REQUEST_HOURS * HOUR_MS)),
        ),
      );
    if (Number(pending?.total ?? 0) >= MAX_PENDING_DIRECT_WRITE_REQUESTS) {
      throw new DocsError(
        'bad_request',
        `At most ${MAX_PENDING_DIRECT_WRITE_REQUESTS} direct-write requests may wait at once; wait until the user decides them`,
      );
    }
    const [row] = await tx
      .insert(table)
      .values({
        id: newEntryId(),
        credentialType: credential.type,
        credentialId: credential.id,
        ownerUserId: principal.userId,
        spaceId: space.id,
        targetType: 'folder' in target ? 'folder' : 'page',
        folder: 'folder' in target ? target.folder : null,
        documentId: 'documentId' in target ? target.documentId : null,
        status: 'pending',
        reason,
        requestedByName: principal.keyName,
        createdAt: now,
      })
      .returning();
    await notify(tx, {
      userIds: [principal.userId],
      spaceId: space.id,
      type: 'direct_write_request',
      sourceId: row.id,
      actorName: principal.keyName,
      dedupeKey: `direct-write:${row.id}`,
    });
    return { row, created: true };
  });

  const { row } = outcome;
  if (outcome.created) {
    await recordAuditEventSafe(db, {
      spaceId: space.id,
      ...principalAuditActor(principal),
      eventType: 'direct_write.requested',
      targetType: 'direct_write',
      targetId: row.id,
      metadata: auditTarget(row),
    });
  }
  const approved = row.status === 'approved';
  return {
    id: row.id,
    status: approved ? 'approved' : 'pending',
    space: space.slug,
    ...('folder' in target ? { folder: target.folder } : { page }),
    ...(approved
      ? { expiresAt: row.expiresAt!.toISOString() }
      : { requestExpiresAt: new Date(row.createdAt.getTime() + DIRECT_WRITE_REQUEST_HOURS * HOUR_MS).toISOString() }),
    message: approved
      ? 'Approved: create, replace, patch_section, update_frontmatter and batch_write calls in this folder or page now write directly until expiresAt. Moving, reordering, deleting and restoring still need a direct-write credential.'
      : 'Waiting for the user, who decides in the NextStian inbox or on /keys. Writes there stay proposals until it is approved. Call request_direct_write again with the same folder or page to see its status.',
  };
}

function auditTarget(row: EntryRow): Record<string, unknown> {
  return {
    credentialType: row.credentialType,
    credentialId: row.credentialId,
    ...(row.targetType === 'folder' ? { folder: row.folder } : { documentId: row.documentId }),
  };
}

function credentialFromInput(type: unknown, id: unknown): DirectWriteCredential {
  if (type !== 'api_key' && type !== 'oauth_grant') {
    throw new DocsError('bad_request', '"credentialType" must be api_key or oauth_grant');
  }
  return { type, id: parseId(id) };
}

/** An entry of `user` locked for a decision, after the locks a direct write takes first. */
async function lockOwnEntryTx(tx: AppTx, user: UserPrincipal, id: string): Promise<EntryRow> {
  const table = schema.directWriteAllowlist;
  const [peek] = await tx.select().from(table).where(eq(table.id, id)).limit(1);
  if (!peek || peek.ownerUserId !== user.userId) throw new DocsError('not_found', NOT_FOUND);
  // Same order as a write: space, then credential, then the entry.
  await lockSpaceForWriteTx(tx, peek.spaceId);
  await credentialAllowsDirectWriteTx(tx, { type: peek.credentialType, id: peek.credentialId }, user.userId, true);
  const [row] = await tx.select().from(table).where(eq(table.id, id)).for('update').limit(1);
  if (!row || row.ownerUserId !== user.userId) throw new DocsError('not_found', NOT_FOUND);
  return row;
}

export async function approveDirectWrite(user: UserPrincipal, rawId: unknown, rawDays?: unknown): Promise<DirectWriteEntry> {
  const id = parseId(rawId);
  const days = parseDays(rawDays);
  const db = await ensureDbReady();
  const now = new Date();
  const row = await db.transaction(async (tx) => {
    const entry = await lockOwnEntryTx(tx, user, id);
    if (entry.status !== 'pending' || requestLapsed(entry, now)) {
      throw new DocsError('bad_request', 'This request was already decided or has lapsed');
    }
    const { principal } = await credentialPrincipalTx(tx, user, { type: entry.credentialType, id: entry.credentialId });
    await assertEntryWithinReachTx(
      tx,
      user,
      principal,
      entry.spaceId,
      entry.targetType === 'folder' ? { folder: entry.folder! } : { documentId: entry.documentId! },
    );
    const [updated] = await tx
      .update(schema.directWriteAllowlist)
      .set({ status: 'approved', decidedAt: now, decidedById: user.userId, decidedByName: user.name, expiresAt: new Date(now.getTime() + days * DAY_MS) })
      .where(eq(schema.directWriteAllowlist.id, id))
      .returning();
    return updated;
  });
  await recordDecision(db, user, row, 'direct_write.approved', { days });
  return describeOne(db, row);
}

export async function rejectDirectWrite(user: UserPrincipal, rawId: unknown): Promise<{ id: string; status: 'rejected' }> {
  const id = parseId(rawId);
  const db = await ensureDbReady();
  const now = new Date();
  const row = await db.transaction(async (tx) => {
    const entry = await lockOwnEntryTx(tx, user, id);
    if (entry.status !== 'pending' || requestLapsed(entry, now)) {
      throw new DocsError('bad_request', 'This request was already decided or has lapsed');
    }
    const [updated] = await tx
      .update(schema.directWriteAllowlist)
      .set({ status: 'rejected', decidedAt: now, decidedById: user.userId, decidedByName: user.name })
      .where(eq(schema.directWriteAllowlist.id, id))
      .returning();
    return updated;
  });
  await recordDecision(db, user, row, 'direct_write.rejected');
  return { id, status: 'rejected' };
}

/** Removes an entry. Writes that start afterwards are proposals again. */
export async function revokeDirectWrite(user: UserPrincipal, rawId: unknown): Promise<{ id: string; status: 'revoked' }> {
  const id = parseId(rawId);
  const db = await ensureDbReady();
  const now = new Date();
  const row = await db.transaction(async (tx) => {
    const entry = await lockOwnEntryTx(tx, user, id);
    if (entry.status !== 'pending' && entry.status !== 'approved') throw new DocsError('not_found', NOT_FOUND);
    const [updated] = await tx
      .update(schema.directWriteAllowlist)
      .set({ status: 'revoked', decidedAt: now, decidedById: user.userId, decidedByName: user.name })
      .where(eq(schema.directWriteAllowlist.id, id))
      .returning();
    return updated;
  });
  await recordDecision(db, user, row, 'direct_write.revoked');
  return { id, status: 'revoked' };
}

/** The owner adds an entry without waiting for a request. An open request for it is approved. */
export async function addDirectWrite(
  user: UserPrincipal,
  input: { credentialType?: unknown; credentialId?: unknown; space?: unknown; folder?: unknown; path?: unknown; days?: unknown },
): Promise<DirectWriteEntry> {
  const credential = credentialFromInput(input.credentialType, input.credentialId);
  const days = parseDays(input.days);
  if (typeof input.space !== 'string' || !input.space.trim()) throw new DocsError('bad_request', '"space" is required');
  assertNoNul(input.space, 'Space');
  const hasFolder = typeof input.folder === 'string' && input.folder.trim() !== '';
  const hasPath = typeof input.path === 'string' && input.path.trim() !== '';
  if (hasFolder === hasPath) throw new DocsError('bad_request', 'Pass exactly one of "folder" or "path"');
  const db = await ensureDbReady();
  const space = await resolveAuthorizedSpace(db, user, input.space.trim().toLowerCase(), 'write');

  const now = new Date();
  const row = await db.transaction(async (tx) => {
    await lockSpaceForWriteTx(tx, space.id);
    await credentialAllowsDirectWriteTx(tx, credential, user.userId, true);
    const { principal } = await credentialPrincipalTx(tx, user, credential);
    let target: { folder: string } | { documentId: string };
    if (hasFolder) {
      target = { folder: parseFolder(input.folder as string) };
    } else {
      assertNoNul(input.path as string, 'Path');
      const wanted = (input.path as string).trim().replace(/^\/+/, '');
      const [page] = await tx
        .select({
          id: schema.documents.id,
          spaceId: schema.documents.spaceId,
          parentId: schema.documents.parentId,
          path: schema.documents.path,
          accessMode: schema.documents.accessMode,
        })
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.spaceId, space.id),
            isNull(schema.documents.deletedAt),
            or(
              sql`lower(${schema.documents.path}) = lower(${wanted})`,
              sql`lower(${schema.documents.path}) = lower(${`${wanted}.mdx`})`,
              sql`lower(${schema.documents.path}) = lower(${`${wanted}.md`})`,
            ),
          ),
        )
        .limit(1);
      if (!page) throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      await assertPageAccess(tx, user, space, await getMemberRole(tx, space.id, user.userId), page, 'read', page.path);
      target = { documentId: page.id };
    }
    await assertEntryWithinReachTx(tx, user, principal, space.id, target);
    await lockCredentialRequestsTx(tx, credential);
    const existing = (await entriesForTargetTx(tx, credential, space.id, target)).filter(
      (entry) => isOpen(entry, now) && entry.ownerUserId === user.userId,
    );
    if (existing.some((entry) => entry.status === 'approved')) {
      throw new DocsError('already_exists', 'That folder or page is already on the allowlist');
    }
    const values = {
      status: 'approved' as const,
      decidedAt: now,
      decidedById: user.userId,
      decidedByName: user.name,
      expiresAt: new Date(now.getTime() + days * DAY_MS),
    };
    const pending = existing.find((entry) => entry.status === 'pending');
    if (pending) {
      const [updated] = await tx
        .update(schema.directWriteAllowlist)
        .set(values)
        .where(eq(schema.directWriteAllowlist.id, pending.id))
        .returning();
      return updated;
    }
    const [inserted] = await tx
      .insert(schema.directWriteAllowlist)
      .values({
        id: newEntryId(),
        credentialType: credential.type,
        credentialId: credential.id,
        ownerUserId: user.userId,
        spaceId: space.id,
        targetType: 'folder' in target ? 'folder' : 'page',
        folder: 'folder' in target ? target.folder : null,
        documentId: 'documentId' in target ? target.documentId : null,
        requestedByName: user.name,
        createdAt: now,
        ...values,
      })
      .returning();
    return inserted;
  });
  await recordDecision(db, user, row, 'direct_write.approved', { days, addedByOwner: true });
  return describeOne(db, row);
}

async function recordDecision(
  db: AppDbOrTx,
  user: UserPrincipal,
  row: EntryRow,
  eventType: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await recordAuditEventSafe(db, {
    spaceId: row.spaceId,
    ...principalAuditActor(user),
    eventType,
    targetType: 'direct_write',
    targetId: row.id,
    metadata: { ...auditTarget(row), ...extra },
  });
}

async function describeRows(db: AppDbOrTx, rows: readonly EntryRow[]): Promise<DirectWriteEntry[]> {
  if (rows.length === 0) return [];
  const spaceIds = [...new Set(rows.map((row) => row.spaceId))];
  const documentIds = [...new Set(rows.flatMap((row) => (row.documentId ? [row.documentId] : [])))];
  const keyIds = [...new Set(rows.filter((row) => row.credentialType === 'api_key').map((row) => row.credentialId))];
  const grantIds = [...new Set(rows.filter((row) => row.credentialType === 'oauth_grant').map((row) => row.credentialId))];
  const [spaces, documents, keys, grants] = await Promise.all([
    db.select({ id: schema.spaces.id, slug: schema.spaces.slug, name: schema.spaces.name }).from(schema.spaces).where(inArray(schema.spaces.id, spaceIds)),
    documentIds.length
      ? db
          .select({ id: schema.documents.id, title: schema.documents.title, path: schema.documents.path })
          .from(schema.documents)
          .where(and(inArray(schema.documents.id, documentIds), isNull(schema.documents.deletedAt)))
      : Promise.resolve([]),
    keyIds.length
      ? db.select({ id: schema.apiKeys.id, name: schema.apiKeys.name }).from(schema.apiKeys).where(inArray(schema.apiKeys.id, keyIds))
      : Promise.resolve([]),
    grantIds.length
      ? db
          .select({ id: schema.oauthGrants.id, name: schema.oauthClients.name })
          .from(schema.oauthGrants)
          .innerJoin(schema.oauthClients, eq(schema.oauthGrants.clientId, schema.oauthClients.id))
          .where(inArray(schema.oauthGrants.id, grantIds))
      : Promise.resolve([]),
  ]);
  const names = new Map<string, string>([
    ...keys.map((key) => [`api_key:${key.id}`, key.name] as const),
    ...grants.map((grant) => [`oauth_grant:${grant.id}`, grant.name] as const),
  ]);
  return rows.flatMap((row) => {
    const space = spaces.find((entry) => entry.id === row.spaceId);
    if (!space) return [];
    let target: DirectWriteTargetView;
    if (row.targetType === 'folder') {
      target = { type: 'folder', folder: row.folder ?? '' };
    } else {
      const page = documents.find((entry) => entry.id === row.documentId);
      if (!page) return [];
      target = { type: 'page', documentId: page.id, title: page.title, path: page.path };
    }
    const pending = row.status === 'pending';
    return [
      {
        id: row.id,
        credential: {
          type: row.credentialType,
          id: row.credentialId,
          name: names.get(`${row.credentialType}:${row.credentialId}`) ?? row.requestedByName,
        },
        space,
        target,
        status: pending ? 'pending' : 'approved',
        reason: row.reason,
        requestedByName: row.requestedByName,
        createdAt: row.createdAt.toISOString(),
        requestExpiresAt: pending ? new Date(row.createdAt.getTime() + DIRECT_WRITE_REQUEST_HOURS * HOUR_MS).toISOString() : null,
        expiresAt: pending ? null : (row.expiresAt?.toISOString() ?? null),
        decidedByName: row.decidedByName,
      } satisfies DirectWriteEntry,
    ];
  });
}

async function describeOne(db: AppDbOrTx, row: EntryRow): Promise<DirectWriteEntry> {
  const [entry] = await describeRows(db, [row]);
  if (!entry) throw new DocsError('not_found', NOT_FOUND);
  return entry;
}

/**
 * What `/keys` shows: the open entries of the user's own keys and app authorizations, and the
 * credentials they may add entries to.
 */
export async function listDirectWrites(
  user: UserPrincipal,
): Promise<{ entries: DirectWriteEntry[]; credentials: DirectWriteCredentialOption[]; days: readonly number[]; defaultDays: number }> {
  const db = await ensureDbReady();
  const now = new Date();
  const table = schema.directWriteAllowlist;
  const rows = await db
    .select()
    .from(table)
    .where(and(eq(table.ownerUserId, user.userId), inArray(table.status, ['pending', 'approved'])))
    .orderBy(desc(table.createdAt), desc(table.id));

  const keys = await db
    .select({ id: schema.apiKeys.id, name: schema.apiKeys.name, spaceIds: schema.apiKeys.spaceIds, expiresAt: schema.apiKeys.expiresAt })
    .from(schema.apiKeys)
    .where(and(eq(schema.apiKeys.userId, user.userId), isNull(schema.apiKeys.revokedAt), eq(schema.apiKeys.writeMode, 'propose')));
  const grants = await db
    .select({
      id: schema.oauthGrants.id,
      name: schema.oauthClients.name,
      spaceIds: schema.oauthGrants.spaceIds,
      expiresAt: schema.oauthGrants.expiresAt,
      requestedWriteMode: schema.oauthGrants.requestedWriteMode,
    })
    .from(schema.oauthGrants)
    .innerJoin(schema.oauthClients, eq(schema.oauthGrants.clientId, schema.oauthClients.id))
    .where(
      and(
        eq(schema.oauthGrants.userId, user.userId),
        isNull(schema.oauthGrants.revokedAt),
        isNull(schema.oauthClients.revokedAt),
        eq(schema.oauthGrants.writeMode, 'propose'),
      ),
    );
  const live = (expiresAt: Date | null) => !expiresAt || expiresAt.getTime() > now.getTime();
  const liveCredentials = new Set([
    ...keys.filter((key) => live(key.expiresAt)).map((key) => `api_key:${key.id}`),
    ...grants.filter((grant) => live(grant.expiresAt) && grant.requestedWriteMode !== 'propose').map((grant) => `oauth_grant:${grant.id}`),
  ]);
  const spaces = await db.select({ id: schema.spaces.id, slug: schema.spaces.slug, name: schema.spaces.name }).from(schema.spaces);
  const spacesOf = (ids: readonly string[]) => spaces.filter((space) => ids.includes(space.id));

  const entries = await describeRows(
    db,
    rows.filter((row) => isOpen(row, now) && liveCredentials.has(`${row.credentialType}:${row.credentialId}`)),
  );
  const credentials: DirectWriteCredentialOption[] = [
    ...keys
      .filter((key) => live(key.expiresAt))
      .map((key) => ({ type: 'api_key' as const, id: key.id, name: key.name, allowlistable: true, spaces: spacesOf(key.spaceIds) })),
    ...grants
      .filter((grant) => live(grant.expiresAt))
      .map((grant) => ({
        type: 'oauth_grant' as const,
        id: grant.id,
        name: grant.name,
        allowlistable: grant.requestedWriteMode !== 'propose',
        spaces: spacesOf(grant.spaceIds),
      })),
  ];
  return { entries, credentials, days: DIRECT_WRITE_DAYS, defaultDays: DEFAULT_DIRECT_WRITE_DAYS };
}

/**
 * The sentence an MCP write receipt carries when the write became a proposal, so the agent knows
 * which credential decided it and what the user can change.
 */
export async function proposalNote(principal: Principal): Promise<string | null> {
  if (principal.kind !== 'api_key' || principal.writeMode !== 'propose') return null;
  const credential = credentialOf(principal);
  if (credential.type === 'api_key') {
    return `Filed as a proposal for review: API key "${principal.keyName}" (${principal.keyId}) is set to submit proposals. To write directly, the user can switch it to direct writes on /keys, or you can call request_direct_write for this folder or page.`;
  }
  const db = await ensureDbReady();
  const [grant] = await db
    .select({ requestedWriteMode: schema.oauthGrants.requestedWriteMode, clientName: schema.oauthClients.name })
    .from(schema.oauthGrants)
    .innerJoin(schema.oauthClients, eq(schema.oauthGrants.clientId, schema.oauthClients.id))
    .where(eq(schema.oauthGrants.id, credential.id))
    .limit(1);
  const label = `app authorization "${grant?.clientName ?? principal.keyName}" (${credential.id})`;
  if (grant?.requestedWriteMode === 'propose') {
    return `Filed as a proposal for review: the ${label} was authorized for proposals only (write_mode=propose). To write directly, authorize the app again without write_mode=propose.`;
  }
  return `Filed as a proposal for review: the ${label} is set to submit proposals. To write directly, the user can change its write mode on /keys, or you can call request_direct_write for this folder or page.`;
}

