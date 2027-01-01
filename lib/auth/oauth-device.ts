import { randomInt, randomUUID } from 'node:crypto';
import { and, eq, lt } from 'drizzle-orm';
import { pgErrorCode } from '@/lib/collab/store';
import { ensureDbReady, schema } from '@/lib/db';
import { DocsError } from '@/lib/errors';
import {
  choosableScopes,
  constantTimeHexEqual,
  describeAuthorization,
  digestHex,
  grantLimits,
  issuePairingAccessToken,
  OAuthError,
  parseOAuthScopes,
  randomToken,
  readableSpacesFor,
  resolveGrantChoice,
  validateClientName,
  type OAuthGrantChoice,
  type OAuthGrantLimits,
} from './oauth';
import { SCOPES, isValidApiKeyWriteMode, type UserPrincipal } from './types';

export const DEVICE_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
export const DEVICE_CODE_TTL_SECONDS = 600;
export const DEVICE_POLL_INTERVAL_SECONDS = 5;
/** Polls up to this much early still count as on time, so `sleep 5` loops are never told to slow down. */
const POLL_TOLERANCE_MS = 1000;
/** RFC 8628 §6.1: consonants only, so codes spell no words and survive case changes. */
const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const USER_CODE_LENGTH = 8;
const DEFAULT_SCOPE = 'read write tree delete';

function generateUserCode(): string {
  let code = '';
  for (let index = 0; index < USER_CODE_LENGTH; index += 1) code += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  return code;
}

export function formatUserCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** The code as stored, or null when `raw` cannot be a user code. Case, spaces and dashes do not matter. */
export function normalizeUserCode(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 32) return null;
  const code = raw.toUpperCase().replace(/[\s-]/g, '');
  if (code.length !== USER_CODE_LENGTH) return null;
  return [...code].every((char) => USER_CODE_ALPHABET.includes(char)) ? code : null;
}

export interface DeviceAuthorizationInput {
  clientName?: string;
  scope?: string;
  pathPrefixes?: string[];
  writeMode?: string;
  /** Shown on the approval page; null when the source is unknown. */
  requestIp: string | null;
}

/** Every pairing gets a client of its own, so a request can only ever show the name it was sent with. */
async function createPairingClient(clientName: unknown, scopes: string[]): Promise<string> {
  let name: string;
  try {
    name = validateClientName(clientName);
  } catch (error) {
    if (error instanceof DocsError) throw new OAuthError('invalid_request', error.message);
    throw error;
  }
  const db = await ensureDbReady();
  const id = `client_${randomUUID().replaceAll('-', '').slice(0, 24)}`;
  await db.insert(schema.oauthClients).values({
    id,
    name,
    redirectUris: [],
    allowedScopes: scopes,
    clientSecretHash: null,
    createdBy: null,
  });
  return id;
}

/** RFC 8628 §3.2. Returns the device code once; only its hash is stored. */
export async function createDeviceAuthorization(input: DeviceAuthorizationInput) {
  let scopes: string[];
  let limits: OAuthGrantLimits;
  try {
    scopes = parseOAuthScopes(input.scope?.trim() || DEFAULT_SCOPE, SCOPES);
    if (input.writeMode !== undefined && !isValidApiKeyWriteMode(input.writeMode)) throw new DocsError('bad_request', 'write_mode must be direct or propose');
    limits = grantLimits({ scopes, pathPrefixes: input.pathPrefixes, writeMode: input.writeMode });
  } catch (error) {
    if (error instanceof DocsError) throw new OAuthError('invalid_request', error.message);
    throw error;
  }
  const clientId = await createPairingClient(input.clientName, scopes);
  const db = await ensureDbReady();
  const now = new Date();
  await db.delete(schema.oauthDeviceCodes).where(lt(schema.oauthDeviceCodes.expiresAt, new Date(now.getTime() - 86_400_000)));
  const deviceCode = randomToken('nt_odc_');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const userCode = generateUserCode();
    try {
      await db.insert(schema.oauthDeviceCodes).values({
        id: `oauth_device_${randomUUID()}`,
        deviceCodeHash: digestHex(deviceCode),
        userCodeHash: digestHex(userCode),
        clientId,
        requestedScopes: limits.scopes,
        requestedPathPrefixes: limits.pathPrefixes,
        requestedWriteMode: limits.writeMode,
        requestIp: input.requestIp,
        createdAt: now,
        expiresAt: new Date(now.getTime() + DEVICE_CODE_TTL_SECONDS * 1000),
      });
    } catch (error) {
      if (pgErrorCode(error) === '23505') continue;
      throw error;
    }
    return {
      deviceCode,
      userCode: formatUserCode(userCode),
      clientId,
      expiresIn: DEVICE_CODE_TTL_SECONDS,
      interval: DEVICE_POLL_INTERVAL_SECONDS,
    };
  }
  throw new Error('Could not allocate a unique pairing code');
}

export type DeviceRequestLookup =
  | { state: 'missing' }
  | { state: 'expired' }
  | { state: 'decided' }
  | {
      state: 'pending';
      userCode: string;
      clientName: string;
      requestIp: string | null;
      createdAt: Date;
      expiresAt: Date;
      limits: OAuthGrantLimits;
    };

/** The request behind a user code, as shown on the approval page. */
export async function findDeviceRequest(userCode: string, now = new Date()): Promise<DeviceRequestLookup> {
  const db = await ensureDbReady();
  const hash = digestHex(userCode);
  const [row] = await db
    .select({ code: schema.oauthDeviceCodes, clientName: schema.oauthClients.name, clientRevokedAt: schema.oauthClients.revokedAt })
    .from(schema.oauthDeviceCodes)
    .innerJoin(schema.oauthClients, eq(schema.oauthClients.id, schema.oauthDeviceCodes.clientId))
    .where(eq(schema.oauthDeviceCodes.userCodeHash, hash))
    .limit(1);
  if (!row || !constantTimeHexEqual(row.code.userCodeHash, hash) || row.clientRevokedAt) return { state: 'missing' };
  if (row.code.expiresAt.getTime() <= now.getTime()) return { state: 'expired' };
  if (row.code.status !== 'pending') return { state: 'decided' };
  return {
    state: 'pending',
    userCode: formatUserCode(userCode),
    clientName: row.clientName,
    requestIp: row.code.requestIp,
    createdAt: row.code.createdAt,
    expiresAt: row.code.expiresAt,
    limits: grantLimits({ scopes: row.code.requestedScopes, pathPrefixes: row.code.requestedPathPrefixes, writeMode: row.code.requestedWriteMode }),
  };
}

/** What the approval page offers for a pending request, or null when the user can read no space. */
export async function describeDeviceRequest(user: UserPrincipal, limits: OAuthGrantLimits) {
  const db = await ensureDbReady();
  const spaces = await readableSpacesFor(db, user);
  if (spaces.length === 0) return null;
  return describeAuthorization(user, { limits, spaces, choosableScopes: choosableScopes(limits, user.role) });
}

/**
 * Approves or denies a pending request. An approval is checked like the browser consent page:
 * choice errors carry `details.field`. Throws `not_found` when the code is no longer pending.
 */
export async function decideDeviceRequest(
  user: UserPrincipal,
  userCode: string,
  decision: { approve: true; choice: OAuthGrantChoice } | { approve: false },
): Promise<void> {
  const db = await ensureDbReady();
  await db.transaction(async (tx) => {
    const codes = schema.oauthDeviceCodes;
    const [row] = await tx.select().from(codes).where(eq(codes.userCodeHash, digestHex(userCode))).for('update');
    const now = new Date();
    if (!row || row.status !== 'pending' || row.expiresAt.getTime() <= now.getTime()) {
      throw new DocsError('not_found', 'Pairing code is expired or already used');
    }
    const [client] = await tx.select({ revokedAt: schema.oauthClients.revokedAt }).from(schema.oauthClients).where(eq(schema.oauthClients.id, row.clientId)).limit(1);
    if (!client || client.revokedAt) throw new DocsError('not_found', 'Pairing code is expired or already used');
    if (!decision.approve) {
      await tx.update(codes).set({ status: 'denied', userId: user.userId, decidedAt: now }).where(eq(codes.id, row.id));
      console.info(`[oauth] device_denied client=${row.clientId} by=${user.userId}`);
      return;
    }
    const limits = grantLimits({ scopes: row.requestedScopes, pathPrefixes: row.requestedPathPrefixes, writeMode: row.requestedWriteMode });
    const spaces = await readableSpacesFor(tx, user);
    const grant = resolveGrantChoice(user, limits, spaces, decision.choice, now);
    await tx
      .update(codes)
      .set({
        status: 'approved',
        userId: user.userId,
        scopes: grant.scopes,
        spaceIds: grant.spaceIds,
        pathPrefixes: grant.pathPrefixes,
        writeMode: grant.writeMode,
        grantExpiresAt: grant.expiresAt,
        decidedAt: now,
      })
      .where(eq(codes.id, row.id));
    console.info(`[oauth] device_approved client=${row.clientId} by=${user.userId}`);
  });
}

type RedeemOutcome =
  | { tokens: Awaited<ReturnType<typeof issuePairingAccessToken>> }
  | { error: OAuthError };

/** A poll with a device code that does not exist, or that belongs to another client. */
export class UnknownDeviceCodeError extends OAuthError {
  constructor() {
    super('invalid_grant', 'Invalid device code');
  }
}

/** Whether `deviceCode` was issued to `clientId`. One indexed lookup, no locks. */
export async function isKnownDeviceCode(input: { deviceCode: string; clientId: string }): Promise<boolean> {
  const db = await ensureDbReady();
  const hash = digestHex(input.deviceCode);
  const [row] = await db
    .select({ hash: schema.oauthDeviceCodes.deviceCodeHash, clientId: schema.oauthDeviceCodes.clientId })
    .from(schema.oauthDeviceCodes)
    .where(eq(schema.oauthDeviceCodes.deviceCodeHash, hash))
    .limit(1);
  return Boolean(row && constantTimeHexEqual(row.hash, hash) && row.clientId === input.clientId);
}

/**
 * RFC 8628 §3.4–3.5. Each poll is recorded, so errors are returned from the transaction and
 * thrown after it commits. An approved code is redeemed once into a grant and one access token.
 */
export async function redeemDeviceCode(input: { deviceCode: string; clientId: string }, now = new Date()) {
  const db = await ensureDbReady();
  const codes = schema.oauthDeviceCodes;
  const outcome = await db.transaction(async (tx): Promise<RedeemOutcome> => {
    const hash = digestHex(input.deviceCode);
    const [row] = await tx.select().from(codes).where(eq(codes.deviceCodeHash, hash)).for('update');
    if (!row || !constantTimeHexEqual(row.deviceCodeHash, hash) || row.clientId !== input.clientId) {
      return { error: new UnknownDeviceCodeError() };
    }
    const [client] = await tx.select({ revokedAt: schema.oauthClients.revokedAt }).from(schema.oauthClients).where(eq(schema.oauthClients.id, row.clientId)).limit(1);
    if (!client || client.revokedAt) return { error: new OAuthError('invalid_client', 'Invalid OAuth client') };
    if (row.status === 'redeemed') return { error: new OAuthError('invalid_grant', 'Device code was already used') };
    if (row.expiresAt.getTime() <= now.getTime()) return { error: new OAuthError('expired_token', 'Pairing code expired, start pairing again') };
    if (row.lastPolledAt && now.getTime() - row.lastPolledAt.getTime() < DEVICE_POLL_INTERVAL_SECONDS * 1000 - POLL_TOLERANCE_MS) {
      return { error: new OAuthError('slow_down', `Poll at most every ${DEVICE_POLL_INTERVAL_SECONDS} seconds`) };
    }
    await tx.update(codes).set({ lastPolledAt: now }).where(eq(codes.id, row.id));
    if (row.status === 'pending') return { error: new OAuthError('authorization_pending', 'Waiting for the user to approve') };
    if (row.status !== 'approved' || !row.userId || !row.scopes || !row.spaceIds || !row.pathPrefixes || !row.grantExpiresAt) {
      return { error: new OAuthError('access_denied', 'The user denied the request') };
    }
    const [owner] = await tx.select({ disabledAt: schema.user.disabledAt }).from(schema.user).where(eq(schema.user.id, row.userId)).limit(1);
    const [redeemed] = await tx
      .update(codes)
      .set({ status: 'redeemed' })
      .where(and(eq(codes.id, row.id), eq(codes.status, 'approved')))
      .returning({ id: codes.id });
    if (!redeemed) return { error: new OAuthError('invalid_grant', 'Device code was already used') };
    if (!owner || owner.disabledAt !== null) return { error: new OAuthError('access_denied', 'The approving account is disabled') };
    const [grant] = await tx
      .insert(schema.oauthGrants)
      .values({
        id: `family_${randomUUID()}`,
        clientId: row.clientId,
        userId: row.userId,
        requestedScopes: row.requestedScopes,
        requestedPathPrefixes: row.requestedPathPrefixes,
        requestedWriteMode: row.requestedWriteMode,
        scopes: row.scopes,
        spaceIds: row.spaceIds,
        pathPrefixes: row.pathPrefixes,
        writeMode: row.writeMode ?? 'propose',
        expiresAt: row.grantExpiresAt,
      })
      .returning();
    const tokens = await issuePairingAccessToken(tx, { ...grant, expiresAt: row.grantExpiresAt });
    console.info(`[oauth] device_redeemed client=${row.clientId} grant=${grant.id}`);
    return { tokens };
  });
  if ('error' in outcome) throw outcome.error;
  return outcome.tokens;
}
