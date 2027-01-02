import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, exists, gt, inArray, isNotNull, isNull, max, notExists, or, sql, type SQL } from 'drizzle-orm';
import { ensureDbReady, schema } from '@/lib/db';
import type { AppDbOrTx } from '@/lib/db/types';
import { countActiveDirectWrites } from '@/lib/docs/direct-write';
import { normalizePathPrefix } from '@/lib/docs/paths';
import { DocsError } from '@/lib/errors';
import {
  canReadSpaceWithRole,
  createApiKeyPrincipal,
  intersectSpaceKeyScopes,
  isAdminRole,
  isValidApiKeyWriteMode,
  isValidScope,
  isValidUserRole,
  parseBoundPathPrefix,
  SCOPES,
  type ApiKeyPrincipal,
  type ApiKeyWriteMode,
  type Scope,
  type SpaceRole,
  type SpaceVisibility,
  type UserRole,
  type UserPrincipal,
} from './types';

export const OAUTH_SCOPES = [...SCOPES, 'offline_access'] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];
export const OAUTH_ACCESS_TOKEN_TTL_SECONDS = 3600;
/** Refresh lifetime of grants made before users chose a validity. Each refresh slides it. */
export const OAUTH_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600;
export const OAUTH_GRANT_DAYS = [7, 30, 90] as const;
export type OAuthGrantDays = (typeof OAUTH_GRANT_DAYS)[number];
export const OAUTH_DEFAULT_GRANT_DAYS: OAuthGrantDays = 30;
const MAX_GRANT_PATHS = 10;
const AUTH_CODE_TTL_SECONDS = 5 * 60;

export type OAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'authorization_pending'
  | 'slow_down'
  | 'access_denied'
  | 'expired_token';
export class OAuthError extends Error {
  constructor(readonly oauthCode: OAuthErrorCode, message: string) {
    super(message);
    this.name = 'OAuthError';
  }
}

export const digestHex = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

export function constantTimeHexEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function randomToken(prefix: string): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`;
}

/** A client made by the pairing-code flow. It has no redirect URI, so the browser flow cannot use it. */
export function isPairingClient(client: { redirectUris: readonly string[] }): boolean {
  return client.redirectUris.length === 0;
}

function normalizeRedirectUri(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length < 8 || raw.length > 2048 || /[\u0000-\u001f]/.test(raw)) {
    throw new DocsError('bad_request', 'redirect_uri must be a valid absolute URL');
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new DocsError('bad_request', 'redirect_uri must be a valid absolute URL');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new DocsError('bad_request', 'redirect_uri must use http (localhost only) or https; custom URI schemes are not supported');
  }
  if (url.hash || url.username || url.password) {
    throw new DocsError('bad_request', 'redirect_uri must not contain credentials or a fragment');
  }
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new DocsError('bad_request', 'HTTP redirect_uri is only allowed for localhost clients');
  }
  if (url.protocol === 'https:') {
    const allowed = (process.env.NEXTSTIAN_OAUTH_ALLOWED_REDIRECT_URIS ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    if (!allowed.includes(url.toString())) {
      throw new DocsError('bad_request', 'HTTPS redirect_uri is not registered by the administrator');
    }
  }
  return url.toString();
}

export function validateRedirectUris(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10) {
    throw new DocsError('bad_request', 'redirect_uris must contain 1 to 10 URLs');
  }
  const accepted = new Set<string>();
  let rejection: unknown;
  // RFC 7591 §3.2.1 lets the server replace submitted metadata. VS Code and Cursor send
  // loopback callbacks together with hosted or custom-scheme ones, so keep the usable ones.
  for (const raw of value) {
    try {
      accepted.add(normalizeRedirectUri(raw));
    } catch (error) {
      rejection ??= error;
    }
  }
  if (accepted.size === 0) throw rejection;
  return Array.from(accepted);
}

function normalizeScopes(value: unknown, allowed: readonly string[] = OAUTH_SCOPES): string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\s,]+/)
      : [];
  const scopes = Array.from(new Set(raw.filter((scope): scope is string => typeof scope === 'string' && scope.trim().length > 0).map((scope) => scope.trim())));
  if (scopes.length === 0 || scopes.some((scope) => !allowed.includes(scope) || (scope !== 'offline_access' && !isValidScope(scope)))) {
    throw new DocsError('bad_request', `scope must use: ${allowed.join(' ')}`);
  }
  if (!scopes.includes('read')) throw new DocsError('bad_request', 'scope must include read');
  return scopes;
}

export function parseOAuthScopes(value: unknown, allowed: readonly string[] = OAUTH_SCOPES): string[] {
  return normalizeScopes(value, allowed);
}

export function validateClientName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (name.length < 1 || name.length > 120 || /[\u0000-\u001f]/.test(name)) {
    throw new DocsError('bad_request', 'client_name must be 1 to 120 printable characters');
  }
  return name;
}

export async function registerOAuthClient(input: {
  name: string;
  redirectUris: unknown;
  allowedScopes?: unknown;
  createdBy?: string;
}): Promise<{ clientId: string; clientSecret?: string; redirectUris: string[]; allowedScopes: string[] }> {
  const name = validateClientName(input.name);
  const redirectUris = validateRedirectUris(input.redirectUris);
  const allowedScopes = normalizeScopes(input.allowedScopes ?? ['read', 'write', 'tree', 'delete', 'offline_access']);
  const db = await ensureDbReady();
  const clientId = `client_${randomBytes(12).toString('hex')}`;
  const clientSecret = input.createdBy ? randomToken('secret_') : undefined;
  await db.insert(schema.oauthClients).values({
    id: clientId,
    name,
    redirectUris,
    allowedScopes,
    clientSecretHash: clientSecret ? digestHex(clientSecret) : null,
    createdBy: input.createdBy ?? null,
  });
  return { clientId, clientSecret, redirectUris, allowedScopes };
}

export async function getOAuthClient(clientId: string) {
  const db = await ensureDbReady();
  const [client] = await db
    .select()
    .from(schema.oauthClients)
    .where(and(eq(schema.oauthClients.id, clientId), isNull(schema.oauthClients.revokedAt)))
    .limit(1);
  return client ?? null;
}

function checkClientRedirect(client: { redirectUris: string[] }, redirectUri: string): void {
  if (!client.redirectUris.includes(redirectUri)) {
    throw new DocsError('bad_request', 'redirect_uri does not match the registered client');
  }
}

export interface OAuthSpaceOption {
  space: { id: string; slug: string; name: string; visibility: SpaceVisibility; allowMcpWrite: boolean };
  memberRole: SpaceRole | null;
}

/** Spaces `user` can read right now, in a stable order. These are the spaces a grant may name. */
export async function readableSpacesFor(db: AppDbOrTx, user: UserPrincipal): Promise<OAuthSpaceOption[]> {
  const spaces = await db.select().from(schema.spaces).orderBy(schema.spaces.slug);
  const memberships = await db
    .select({ spaceId: schema.spaceMembers.spaceId, role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(eq(schema.spaceMembers.userId, user.userId));
  const roles = new Map(memberships.map((row) => [row.spaceId, row.role]));
  return spaces
    .filter((space) => canReadSpaceWithRole(user, space, roles.get(space.id) ?? null))
    .map((space) => ({
      space: { id: space.id, slug: space.slug, name: space.name, visibility: space.visibility, allowMcpWrite: space.allowMcpWrite },
      memberRole: roles.get(space.id) ?? null,
    }));
}

/** What the app asked for. A grant can never go beyond it. */
export interface OAuthGrantLimits {
  /** Permission scopes the app asked for; `admin` stands for all of them. */
  scopes: Scope[];
  /** Directories the app limited itself to; empty means every page. */
  pathPrefixes: string[];
  /** `propose` when the app asked to submit proposals only. */
  writeMode: ApiKeyWriteMode;
}

/** The options a user picks on the consent page or on `/keys`. */
export interface OAuthGrantChoice {
  spaceIds: readonly string[];
  /** `read` is always included. */
  scopes: readonly string[];
  writeMode?: string;
  /** Directories to limit the grant to; empty means everything the app asked for. */
  pathPrefixes?: readonly string[];
  expiresInDays?: number;
}

export interface ResolvedOAuthGrant {
  scopes: Scope[];
  spaceIds: string[];
  /** Space-bound entries, `space:<id>:<directory>`, as stored on tokens. */
  pathPrefixes: string[];
  /** The chosen directories; `['']` means every page. */
  directories: string[];
  writeMode: ApiKeyWriteMode;
  expiresAt: Date;
}

function choiceError(field: string, code: 'bad_request' | 'forbidden', message: string): DocsError {
  return new DocsError(code, message, { field });
}

/** `exact` is for what a user types: a directory is then kept as written, and forms the path rules would rewrite are refused. */
function normalizeGrantPath(raw: unknown, exact = false): string {
  if (typeof raw !== 'string' || raw.length > 512 || raw.includes('\0')) {
    throw choiceError('pathPrefixes', 'bad_request', 'path_prefix must be a directory path');
  }
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '*') return '';
  let normalized: string;
  try {
    normalized = normalizePathPrefix(trimmed);
  } catch {
    throw choiceError('pathPrefixes', 'bad_request', 'path_prefix must be a directory path');
  }
  if (!exact) return normalized;
  const written = trimmed.normalize('NFC').replace(/\/?\*+$/, '').replace(/^\/+|\/+$/g, '');
  if (normalized === '' || normalized !== written) {
    throw choiceError('pathPrefixes', 'bad_request', 'path_prefix must be a directory inside the space, such as guides/api');
  }
  return normalized;
}

/** The directories in space-bound prefixes; empty when any of them covers every page. */
export function directoriesOf(boundPrefixes: readonly string[]): string[] {
  const directories = new Set<string>();
  for (const entry of boundPrefixes) {
    const parsed = parseBoundPathPrefix(entry);
    if (parsed.kind === 'invalid') continue;
    if (parsed.prefix === '') return [];
    directories.add(parsed.prefix);
  }
  return [...directories];
}

export function grantLimits(input: { scopes: readonly string[]; pathPrefixes?: readonly string[] | null; writeMode?: string | null }): OAuthGrantLimits {
  const directories = [...new Set((input.pathPrefixes ?? []).map((path) => normalizeGrantPath(path)))];
  return {
    scopes: SCOPES.filter((scope) => input.scopes.includes(scope)),
    pathPrefixes: directories.includes('') ? [] : directories,
    writeMode: input.writeMode === 'propose' ? 'propose' : 'direct',
  };
}

/** Scopes a user may tick: those the app asked for, and `admin` only for site admins. */
export function choosableScopes(limits: OAuthGrantLimits, userRole: UserRole): Scope[] {
  const asked = limits.scopes.includes('admin') ? SCOPES : limits.scopes;
  return SCOPES.filter((scope) => asked.includes(scope) && (scope !== 'admin' || isAdminRole(userRole)));
}

function withinDirectories(directory: string, limits: readonly string[]): boolean {
  return limits.length === 0 || limits.some((limit) => directory === limit || directory.startsWith(`${limit}/`));
}

/**
 * Checks what a user picked against what the app asked for and what the user can read now.
 * Used for both the consent page and later edits on `/keys`.
 */
export function resolveGrantChoice(
  user: UserPrincipal,
  limits: OAuthGrantLimits,
  spaces: readonly OAuthSpaceOption[],
  choice: OAuthGrantChoice,
  now = new Date(),
): ResolvedOAuthGrant {
  if (!Array.isArray(choice.spaceIds) || choice.spaceIds.some((id) => typeof id !== 'string')) {
    throw choiceError('spaceIds', 'bad_request', 'spaceIds must be a list of space ids');
  }
  const chosenSpaces = new Set(choice.spaceIds);
  if (chosenSpaces.size === 0) throw choiceError('spaceIds', 'bad_request', 'Choose at least one space');
  const readable = new Set(spaces.map((option) => option.space.id));
  if ([...chosenSpaces].some((id) => !readable.has(id))) {
    throw choiceError('spaceIds', 'forbidden', 'A chosen space is not readable by this account');
  }
  const spaceIds = spaces.map((option) => option.space.id).filter((id) => chosenSpaces.has(id));

  if (!Array.isArray(choice.scopes) || choice.scopes.some((scope) => !isValidScope(scope))) {
    throw choiceError('scopes', 'bad_request', `scopes must use: ${SCOPES.join(' ')}`);
  }
  const allowed = choosableScopes(limits, user.role);
  const chosenScopes = new Set<string>(['read', ...choice.scopes]);
  if ([...chosenScopes].some((scope) => !allowed.includes(scope as Scope))) {
    throw choiceError('scopes', 'forbidden', 'A chosen permission exceeds what the app asked for or your role allows');
  }
  const scopes = SCOPES.filter((scope) => chosenScopes.has(scope));

  const writeMode = choice.writeMode ?? 'propose';
  if (!isValidApiKeyWriteMode(writeMode)) throw choiceError('writeMode', 'bad_request', 'writeMode must be direct or propose');
  if (limits.writeMode === 'propose' && writeMode !== 'propose') {
    throw choiceError('writeMode', 'forbidden', 'The app asked to submit proposals only');
  }

  const rawPaths = choice.pathPrefixes ?? [];
  if (!Array.isArray(rawPaths) || rawPaths.length > MAX_GRANT_PATHS) {
    throw choiceError('pathPrefixes', 'bad_request', `pathPrefixes must list at most ${MAX_GRANT_PATHS} directories`);
  }
  const picked = [...new Set(rawPaths.map((path) => normalizeGrantPath(path, true)))];
  const directories = picked.length === 0 || picked.includes('')
    ? (limits.pathPrefixes.length > 0 ? [...limits.pathPrefixes] : [''])
    : picked;
  if (directories.some((directory) => directory !== '' && !withinDirectories(directory, limits.pathPrefixes))) {
    throw choiceError('pathPrefixes', 'forbidden', 'A chosen directory is outside what the app asked for');
  }

  const days = choice.expiresInDays ?? OAUTH_DEFAULT_GRANT_DAYS;
  if (!(OAUTH_GRANT_DAYS as readonly number[]).includes(days)) {
    throw choiceError('expiresInDays', 'bad_request', `expiresInDays must be one of ${OAUTH_GRANT_DAYS.join(', ')}`);
  }

  return {
    scopes,
    spaceIds,
    pathPrefixes: spaceIds.flatMap((id) => directories.map((directory) => `space:${id}:${directory}`)),
    directories,
    writeMode,
    expiresAt: new Date(now.getTime() + days * 86_400_000),
  };
}

export interface AuthorizationRequest {
  clientId: string;
  user: UserPrincipal;
  redirectUri: string;
  scopes: string[];
  pathPrefixes?: string[];
  writeMode?: ApiKeyWriteMode;
}

/** The app's request checked against its registration, with the spaces the user could grant. */
export async function resolveAuthorization(input: AuthorizationRequest) {
  const client = await getOAuthClient(input.clientId);
  if (!client) throw new DocsError('unauthorized', 'Unknown OAuth client');
  checkClientRedirect(client, input.redirectUri);
  // offline_access grants no permission, and clients such as VS Code add it at this step
  // even when their registration listed only the resource scopes.
  const scopes = normalizeScopes(input.scopes, [...client.allowedScopes, 'offline_access']);
  if (input.writeMode !== undefined && !isValidApiKeyWriteMode(input.writeMode)) throw new DocsError('bad_request', 'Invalid write mode');
  const limits = grantLimits({ scopes, pathPrefixes: input.pathPrefixes, writeMode: input.writeMode });
  const db = await ensureDbReady();
  const spaces = await readableSpacesFor(db, input.user);
  if (spaces.length === 0) throw new DocsError('forbidden', 'No readable knowledge spaces are available');
  return { client, scopes, limits, spaces, choosableScopes: choosableScopes(limits, input.user.role) };
}

/** What the consent page offers: the choosable scopes and whether each space would allow writes. */
export function describeAuthorization(
  user: UserPrincipal,
  request: { choosableScopes: Scope[]; limits: OAuthGrantLimits; spaces: OAuthSpaceOption[] },
) {
  const principal = createApiKeyPrincipal({
    keyId: 'oauth-consent',
    keyName: 'oauth-consent',
    userId: user.userId,
    userRole: user.role,
    scopes: request.choosableScopes,
    pathPrefixes: [],
    spaceIds: request.spaces.map((option) => option.space.id),
  });
  return {
    scopes: request.choosableScopes,
    limits: request.limits,
    spaces: request.spaces.map(({ space, memberRole }) => ({
      id: space.id,
      name: space.name,
      slug: space.slug,
      allowMcpWrite: space.allowMcpWrite,
      writable: intersectSpaceKeyScopes(principal, space, memberRole).some((scope) => scope !== 'read'),
    })),
  };
}

/**
 * Records an approved request. The route always passes the user's `choice`; without one the
 * grant covers everything the request allows, which internal callers and tests rely on.
 */
export async function createAuthorizationCode(input: AuthorizationRequest & { codeChallenge: string; choice?: OAuthGrantChoice }): Promise<string> {
  if (!input.codeChallenge || !/^[A-Za-z0-9._~-]{43,128}$/.test(input.codeChallenge)) {
    throw new DocsError('bad_request', 'code_challenge must use PKCE S256');
  }
  const request = await resolveAuthorization(input);
  const choice: OAuthGrantChoice = input.choice ?? {
    spaceIds: request.spaces.map((option) => option.space.id),
    scopes: request.choosableScopes,
    writeMode: request.limits.writeMode,
  };
  const now = new Date();
  const grant = resolveGrantChoice(input.user, request.limits, request.spaces, choice, now);
  const code = randomToken('code_');
  const db = await ensureDbReady();
  await db.insert(schema.oauthAuthorizationCodes).values({
    id: `oauth_code_${randomUUID()}`,
    codeHash: digestHex(code),
    clientId: input.clientId,
    userId: input.user.userId,
    redirectUri: input.redirectUri,
    scopes: request.scopes.includes('offline_access') ? [...grant.scopes, 'offline_access'] : grant.scopes,
    spaceIds: grant.spaceIds,
    pathPrefixes: grant.pathPrefixes,
    writeMode: grant.writeMode,
    codeChallenge: input.codeChallenge,
    requestedScopes: request.scopes,
    requestedPathPrefixes: request.limits.pathPrefixes,
    requestedWriteMode: request.limits.writeMode,
    grantExpiresAt: grant.expiresAt,
    createdAt: now,
    expiresAt: new Date(now.getTime() + AUTH_CODE_TTL_SECONDS * 1000),
  });
  return code;
}

function verifyPkce(codeVerifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) return false;
  const computed = createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');
  return computed === challenge;
}

interface IssuableGrant {
  id: string;
  clientId: string;
  userId: string;
  scopes: string[];
  spaceIds: string[];
  pathPrefixes: string[];
  writeMode: ApiKeyWriteMode;
  expiresAt: Date | null;
}

function grantCopy(grant: IssuableGrant, now: Date) {
  return { familyId: grant.id, clientId: grant.clientId, userId: grant.userId, scopes: grant.scopes, spaceIds: grant.spaceIds, pathPrefixes: grant.pathPrefixes, writeMode: grant.writeMode, createdAt: now };
}

async function insertAccessToken(db: AppDbOrTx, grant: IssuableGrant, expiresAt: Date, now: Date): Promise<string> {
  const accessToken = randomToken('nt_oat_');
  await db.insert(schema.oauthAccessTokens).values({
    id: `oauth_access_${randomUUID()}`,
    tokenHash: digestHex(accessToken),
    tokenPrefix: accessToken.slice(0, 14),
    ...grantCopy(grant, now),
    expiresAt,
  });
  return accessToken;
}

/** Issues a token pair for `grant`. A database trigger also copies the grant onto both rows. */
async function issueTokenPair(db: AppDbOrTx, grant: IssuableGrant) {
  const now = new Date();
  const refreshToken = randomToken('nt_ort_');
  const accessExpiresAt = new Date(Math.min(now.getTime() + OAUTH_ACCESS_TOKEN_TTL_SECONDS * 1000, grant.expiresAt?.getTime() ?? Infinity));
  const refreshExpiresAt = grant.expiresAt ?? new Date(now.getTime() + OAUTH_REFRESH_TOKEN_TTL_SECONDS * 1000);
  const accessToken = await insertAccessToken(db, grant, accessExpiresAt, now);
  await db.insert(schema.oauthRefreshTokens).values({
    id: `oauth_refresh_${randomUUID()}`,
    tokenHash: digestHex(refreshToken),
    ...grantCopy(grant, now),
    expiresAt: refreshExpiresAt,
  });
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: Math.max(1, Math.floor((accessExpiresAt.getTime() - now.getTime()) / 1000)),
    refresh_token: refreshToken,
    scope: grant.scopes.join(' '),
  };
}

/**
 * Issues the one access token of a pairing-code grant. It lives until the grant expires and has no
 * refresh token: the agent pairs again afterwards.
 */
export async function issuePairingAccessToken(db: AppDbOrTx, grant: IssuableGrant & { expiresAt: Date }) {
  const now = new Date();
  const accessToken = await insertAccessToken(db, grant, grant.expiresAt, now);
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: Math.max(1, Math.floor((grant.expiresAt.getTime() - now.getTime()) / 1000)),
    scope: grant.scopes.join(' '),
  };
}

function assertClientCredentials(
  client: { id: string; clientSecretHash: string | null },
  clientId: string,
  clientSecret?: string,
): void {
  if (client.id !== clientId) throw new OAuthError('invalid_client', 'Invalid OAuth client');
  if (client.clientSecretHash && (!clientSecret || !constantTimeHexEqual(client.clientSecretHash, digestHex(clientSecret)))) {
    throw new OAuthError('invalid_client', 'Invalid OAuth client');
  }
}

export async function redeemAuthorizationCode(input: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  clientSecret?: string;
}) {
  const db = await ensureDbReady();
  return db.transaction(async (tx) => {
    const [client] = await tx
      .select({ id: schema.oauthClients.id, clientSecretHash: schema.oauthClients.clientSecretHash })
      .from(schema.oauthClients)
      .where(and(eq(schema.oauthClients.id, input.clientId), isNull(schema.oauthClients.revokedAt)))
      .limit(1);
    if (!client) throw new OAuthError('invalid_client', 'Invalid OAuth client');
    assertClientCredentials(client, input.clientId, input.clientSecret);

    const codeHash = digestHex(input.code);
    const [row] = await tx
      .select()
      .from(schema.oauthAuthorizationCodes)
      .where(eq(schema.oauthAuthorizationCodes.codeHash, codeHash))
      .limit(1);
    if (!row || !constantTimeHexEqual(row.codeHash, codeHash)) throw new OAuthError('invalid_grant', 'Invalid authorization code');
    if (row.clientId !== input.clientId || row.redirectUri !== input.redirectUri) {
      throw new OAuthError('invalid_grant', 'Authorization code is invalid or expired');
    }
    if (row.consumedAt) throw new OAuthError('invalid_grant', 'Authorization code was already consumed');
    if (row.expiresAt.getTime() <= Date.now()) throw new OAuthError('invalid_grant', 'Authorization code is invalid or expired');
    if (!verifyPkce(input.codeVerifier, row.codeChallenge)) throw new OAuthError('invalid_grant', 'PKCE verification failed');
    const [consumed] = await tx
      .update(schema.oauthAuthorizationCodes)
      .set({ consumedAt: new Date() })
      .where(and(eq(schema.oauthAuthorizationCodes.id, row.id), isNull(schema.oauthAuthorizationCodes.consumedAt)))
      .returning();
    if (!consumed) throw new OAuthError('invalid_grant', 'Authorization code was already consumed');
    // A code without the requested columns came from a version before grant choices; it keeps the old rules.
    const [grant] = await tx
      .insert(schema.oauthGrants)
      .values({
        id: `family_${randomUUID()}`,
        clientId: row.clientId,
        userId: row.userId,
        requestedScopes: row.requestedScopes ?? row.scopes,
        requestedPathPrefixes: row.requestedPathPrefixes ?? directoriesOf(row.pathPrefixes),
        requestedWriteMode: row.requestedWriteMode ?? row.writeMode ?? 'direct',
        scopes: row.scopes,
        spaceIds: row.spaceIds,
        pathPrefixes: row.pathPrefixes,
        writeMode: row.writeMode ?? 'direct',
        expiresAt: row.requestedScopes ? row.grantExpiresAt : null,
      })
      .returning();
    return issueTokenPair(tx, grant);
  });
}

/** Grant row for a token family issued before grants were stored, copied from its newest refresh token. */
async function ensureLegacyGrant(db: AppDbOrTx, row: typeof schema.oauthRefreshTokens.$inferSelect): Promise<void> {
  await db
    .insert(schema.oauthGrants)
    .values({
      id: row.familyId,
      clientId: row.clientId,
      userId: row.userId,
      requestedScopes: row.scopes,
      requestedPathPrefixes: directoriesOf(row.pathPrefixes),
      requestedWriteMode: row.writeMode ?? 'direct',
      scopes: row.scopes,
      spaceIds: row.spaceIds,
      pathPrefixes: row.pathPrefixes,
      writeMode: row.writeMode ?? 'direct',
      expiresAt: null,
      createdAt: row.createdAt,
    })
    .onConflictDoNothing();
}

async function lockGrant(db: AppDbOrTx, id: string) {
  const [grant] = await db.select().from(schema.oauthGrants).where(eq(schema.oauthGrants.id, id)).for('update');
  return grant ?? null;
}

/**
 * Updates refresh tokens after their grant has been locked. A row held by a rotation in progress is skipped: that
 * token is being spent, and the tokens replacing it copy the grant when they are written.
 */
export async function updateRefreshTokens(
  db: AppDbOrTx,
  where: SQL | undefined,
  values: Partial<typeof schema.oauthRefreshTokens.$inferInsert>,
): Promise<{ id: string }[]> {
  const refresh = schema.oauthRefreshTokens;
  const rows = await db.select({ id: refresh.id }).from(refresh).where(where).for('update', { skipLocked: true });
  if (rows.length === 0) return [];
  return db.update(refresh).set(values).where(inArray(refresh.id, rows.map((row) => row.id))).returning({ id: refresh.id });
}

export async function refreshOAuthToken(input: { refreshToken: string; clientId: string; clientSecret?: string }) {
  const db = await ensureDbReady();
  const result = await db.transaction(async (tx) => {
    const [client] = await tx
      .select({ id: schema.oauthClients.id, clientSecretHash: schema.oauthClients.clientSecretHash })
      .from(schema.oauthClients)
      .where(and(eq(schema.oauthClients.id, input.clientId), isNull(schema.oauthClients.revokedAt)))
      .limit(1);
    if (!client) throw new OAuthError('invalid_client', 'Invalid OAuth client');
    assertClientCredentials(client, input.clientId, input.clientSecret);

    const tokenHash = digestHex(input.refreshToken);
    const [row] = await tx
      .select()
      .from(schema.oauthRefreshTokens)
      .where(eq(schema.oauthRefreshTokens.tokenHash, tokenHash))
      .limit(1);
    if (!row || !constantTimeHexEqual(row.tokenHash, tokenHash)) throw new OAuthError('invalid_grant', 'Invalid refresh token');
    if (row.clientId !== input.clientId) throw new OAuthError('invalid_client', 'Invalid OAuth client');
    const [owner] = await tx
      .select({ disabledAt: schema.user.disabledAt })
      .from(schema.user)
      .where(eq(schema.user.id, row.userId))
      .limit(1);
    if (!owner || owner.disabledAt !== null) {
      return { revokeFamilyId: row.familyId, revokeMessage: 'OAuth user is disabled' } as const;
    }
    if (row.revokedAt || row.expiresAt.getTime() <= Date.now()) throw new OAuthError('invalid_grant', 'Refresh token is expired or revoked');
    if (row.usedAt) {
      return { revokeFamilyId: row.familyId, revokeMessage: 'Refresh token replay detected' } as const;
    }
    // The grant is locked before its tokens, the same order as revoking or editing it.
    let grant = await lockGrant(tx, row.familyId);
    if (!grant) {
      await ensureLegacyGrant(tx, row);
      grant = await lockGrant(tx, row.familyId);
    }
    const [used] = await tx
      .update(schema.oauthRefreshTokens)
      .set({ usedAt: new Date() })
      .where(and(eq(schema.oauthRefreshTokens.id, row.id), isNull(schema.oauthRefreshTokens.usedAt)))
      .returning();
    if (!used) {
      return { revokeFamilyId: row.familyId, revokeMessage: 'Refresh token replay detected' } as const;
    }
    if (!grant || grant.revokedAt) throw new OAuthError('invalid_grant', 'Refresh token is expired or revoked');
    if (grant.expiresAt && grant.expiresAt.getTime() <= Date.now()) {
      throw new OAuthError('invalid_grant', 'Authorization expired, authorize the app again');
    }
    return { tokens: await issueTokenPair(tx, grant) } as const;
  });
  if ('revokeFamilyId' in result) {
    const revokeFamilyId = result.revokeFamilyId as string;
    await db.update(schema.oauthRefreshTokens).set({ revokedAt: new Date() }).where(eq(schema.oauthRefreshTokens.familyId, revokeFamilyId));
    throw new OAuthError('invalid_grant', result.revokeMessage as string);
  }
  return result.tokens;
}

/**
 * Ends every OAuth delegation a user has given: grants, access and refresh tokens, unredeemed codes
 * and approved pairing requests the agent has not picked up yet.
 * Returns the number of tokens revoked.
 */
export async function revokeUserOAuthGrants(db: AppDbOrTx, userId: string, now = new Date()): Promise<number> {
  await db
    .update(schema.oauthGrants)
    .set({ revokedAt: now })
    .where(and(eq(schema.oauthGrants.userId, userId), isNull(schema.oauthGrants.revokedAt)));
  const access = await db
    .update(schema.oauthAccessTokens)
    .set({ revokedAt: now })
    .where(and(eq(schema.oauthAccessTokens.userId, userId), isNull(schema.oauthAccessTokens.revokedAt)))
    .returning({ id: schema.oauthAccessTokens.id });
  const refresh = await updateRefreshTokens(
    db,
    and(eq(schema.oauthRefreshTokens.userId, userId), isNull(schema.oauthRefreshTokens.revokedAt)),
    { revokedAt: now },
  );
  await db
    .update(schema.oauthAuthorizationCodes)
    .set({ consumedAt: now })
    .where(and(eq(schema.oauthAuthorizationCodes.userId, userId), isNull(schema.oauthAuthorizationCodes.consumedAt)));
  await db
    .update(schema.oauthDeviceCodes)
    .set({ status: 'denied', decidedAt: now })
    .where(and(eq(schema.oauthDeviceCodes.userId, userId), eq(schema.oauthDeviceCodes.status, 'approved')));
  return access.length + refresh.length;
}

export async function verifyOAuthAccessToken(token: string): Promise<ApiKeyPrincipal | null> {
  if (!token.startsWith('nt_oat_') || token.length > 200 || token.includes('\0')) return null;
  const hash = digestHex(token);
  const loaded = await loadOAuthPrincipal(eq(schema.oauthAccessTokens.tokenHash, hash), hash);
  if (!loaded) return null;
  const db = await ensureDbReady();
  const { principal, lastUsedAt } = loaded;
  if (!lastUsedAt || Date.now() - lastUsedAt.getTime() > 60_000) await db.update(schema.oauthAccessTokens).set({ lastUsedAt: new Date() }).where(eq(schema.oauthAccessTokens.id, principal.keyId)).catch(() => undefined);
  return principal;
}

/**
 * The live principal behind an access token ID, or null when the token, its grant, client or
 * user no longer allows access. Used to re-check work started with the token, like uploads.
 */
export async function loadOAuthPrincipalByTokenId(tokenId: string): Promise<ApiKeyPrincipal | null> {
  if (!tokenId.startsWith('oauth_access_') || tokenId.length > 200 || tokenId.includes('\0')) return null;
  return (await loadOAuthPrincipal(eq(schema.oauthAccessTokens.id, tokenId)))?.principal ?? null;
}

async function loadOAuthPrincipal(
  where: SQL,
  hash?: string,
): Promise<{ principal: ApiKeyPrincipal; lastUsedAt: Date | null } | null> {
  const db = await ensureDbReady();
  const [row] = await db
    .select({ token: schema.oauthAccessTokens, grant: schema.oauthGrants, userId: schema.user.id, userRole: schema.user.role, disabledAt: schema.user.disabledAt, clientRevokedAt: schema.oauthClients.revokedAt })
    .from(schema.oauthAccessTokens)
    .innerJoin(schema.user, eq(schema.oauthAccessTokens.userId, schema.user.id))
    .innerJoin(schema.oauthClients, eq(schema.oauthAccessTokens.clientId, schema.oauthClients.id))
    .leftJoin(schema.oauthGrants, eq(schema.oauthGrants.id, schema.oauthAccessTokens.familyId))
    .where(where)
    .limit(1);
  if (!row || (hash !== undefined && !constantTimeHexEqual(row.token.tokenHash, hash)) || row.token.revokedAt || row.clientRevokedAt !== null || row.disabledAt !== null || row.token.expiresAt.getTime() <= Date.now()) return null;
  if (row.grant && (row.grant.revokedAt || (row.grant.expiresAt && row.grant.expiresAt.getTime() <= Date.now()))) return null;
  const [revokedFamily] = await db
    .select({ id: schema.oauthRefreshTokens.id })
    .from(schema.oauthRefreshTokens)
    .where(and(eq(schema.oauthRefreshTokens.familyId, row.token.familyId), isNotNull(schema.oauthRefreshTokens.revokedAt)))
    .limit(1);
  if (revokedFamily) return null;
  // The grant row is the current choice; the copy on the token is kept for families without one.
  const scope = row.grant ?? row.token;
  const role = isValidUserRole(row.userRole) ? row.userRole : 'member';
  const principal = createApiKeyPrincipal({
    keyId: row.token.id,
    keyName: `OAuth · ${row.token.clientId}`,
    userId: row.userId,
    userRole: role,
    pagePermissionSubject: { type: 'user', id: row.userId },
    scopes: scope.scopes.filter(isValidScope) as Scope[],
    pathPrefixes: scope.pathPrefixes,
    spaceIds: scope.spaceIds,
    writeMode: scope.writeMode ?? 'direct',
    grantFamilyId: row.token.familyId,
  });
  if (!principal.scopes.length || !principal.spaceIds.length) return null;
  return { principal, lastUsedAt: row.token.lastUsedAt };
}

export interface OAuthGrantSummary {
  id: string;
  client: { id: string; name: string; redirectUris: string[] };
  createdAt: string;
  updatedAt: string;
  /** `null` for a grant made before validity could be chosen; it renews on refresh until edited. */
  expiresAt: string | null;
  lastUsedAt: string | null;
  requested: OAuthGrantLimits;
  spaceIds: string[];
  scopes: Scope[];
  writeMode: ApiKeyWriteMode;
  /** Chosen directories; `[]` means every page. */
  pathPrefixes: string[];
  /** Folders and pages a proposal-mode grant may write directly right now (grant lists only). */
  directWrites?: number;
  /** What the user may pick when editing. */
  options: {
    scopes: Scope[];
    spaces: { id: string; slug: string; name: string; writable: boolean }[];
    expiresInDays: readonly number[];
  };
}

/** The grant still has a token the app can use. */
function liveFamily(db: AppDbOrTx, now: Date) {
  const grants = schema.oauthGrants;
  const access = schema.oauthAccessTokens;
  const refresh = schema.oauthRefreshTokens;
  return or(
    exists(db.select({ one: sql`1` }).from(refresh).where(and(eq(refresh.familyId, grants.id), isNull(refresh.revokedAt), isNull(refresh.usedAt), gt(refresh.expiresAt, now)))),
    exists(db.select({ one: sql`1` }).from(access).where(and(eq(access.familyId, grants.id), isNull(access.revokedAt), gt(access.expiresAt, now)))),
  );
}

async function backfillUserGrants(db: AppDbOrTx, userId: string): Promise<void> {
  const refresh = schema.oauthRefreshTokens;
  const rows = await db
    .select()
    .from(refresh)
    .where(and(
      eq(refresh.userId, userId),
      notExists(db.select({ one: sql`1` }).from(schema.oauthGrants).where(eq(schema.oauthGrants.id, refresh.familyId))),
    ))
    .orderBy(desc(refresh.createdAt));
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.familyId)) continue;
    seen.add(row.familyId);
    await ensureLegacyGrant(db, row);
  }
}

function summarize(
  user: UserPrincipal,
  row: { grant: typeof schema.oauthGrants.$inferSelect; client: { id: string; name: string; redirectUris: string[] } },
  spaces: OAuthSpaceOption[],
  lastUsedAt: Date | null,
): OAuthGrantSummary {
  const requested = grantLimits({ scopes: row.grant.requestedScopes, pathPrefixes: row.grant.requestedPathPrefixes, writeMode: row.grant.requestedWriteMode });
  const scopes = choosableScopes(requested, user.role);
  const probe = createApiKeyPrincipal({ keyId: 'oauth-grant', keyName: 'oauth-grant', userId: user.userId, userRole: user.role, scopes, pathPrefixes: [], spaceIds: spaces.map((option) => option.space.id) });
  return {
    id: row.grant.id,
    client: row.client,
    createdAt: row.grant.createdAt.toISOString(),
    updatedAt: row.grant.updatedAt.toISOString(),
    expiresAt: row.grant.expiresAt?.toISOString() ?? null,
    lastUsedAt: lastUsedAt?.toISOString() ?? null,
    requested,
    spaceIds: row.grant.spaceIds,
    scopes: SCOPES.filter((scope) => row.grant.scopes.includes(scope)),
    writeMode: row.grant.writeMode,
    pathPrefixes: directoriesOf(row.grant.pathPrefixes),
    options: {
      scopes,
      spaces: spaces.map(({ space, memberRole }) => ({
        id: space.id,
        slug: space.slug,
        name: space.name,
        writable: intersectSpaceKeyScopes(probe, space, memberRole).some((scope) => scope !== 'read'),
      })),
      expiresInDays: OAUTH_GRANT_DAYS,
    },
  };
}

async function loadGrantSummaries(db: AppDbOrTx, user: UserPrincipal, grantId?: string): Promise<OAuthGrantSummary[]> {
  const now = new Date();
  const grants = schema.oauthGrants;
  const rows = await db
    .select({ grant: grants, client: { id: schema.oauthClients.id, name: schema.oauthClients.name, redirectUris: schema.oauthClients.redirectUris } })
    .from(grants)
    .innerJoin(schema.oauthClients, eq(grants.clientId, schema.oauthClients.id))
    .where(and(
      eq(grants.userId, user.userId),
      grantId ? eq(grants.id, grantId) : undefined,
      isNull(grants.revokedAt),
      isNull(schema.oauthClients.revokedAt),
      or(isNull(grants.expiresAt), gt(grants.expiresAt, now)),
      liveFamily(db, now),
    ))
    .orderBy(desc(grants.createdAt), desc(grants.id));
  if (rows.length === 0) return [];
  const usage = await db
    .select({ familyId: schema.oauthAccessTokens.familyId, lastUsedAt: max(schema.oauthAccessTokens.lastUsedAt) })
    .from(schema.oauthAccessTokens)
    .where(inArray(schema.oauthAccessTokens.familyId, rows.map((row) => row.grant.id)))
    .groupBy(schema.oauthAccessTokens.familyId);
  const lastUsed = new Map(usage.map((row) => [row.familyId, row.lastUsedAt]));
  const spaces = await readableSpacesFor(db, user);
  return rows.map((row) => summarize(user, row, spaces, lastUsed.get(row.grant.id) ?? null));
}

/** Apps the signed-in user has authorized and can still use. */
export async function listUserOAuthGrants(user: UserPrincipal): Promise<{ grants: OAuthGrantSummary[] }> {
  const db = await ensureDbReady();
  await backfillUserGrants(db, user.userId);
  const grants = await loadGrantSummaries(db, user);
  const directWrites = await countActiveDirectWrites(
    db,
    'oauth_grant',
    grants.filter((grant) => grant.writeMode === 'propose' && grant.requested.writeMode !== 'propose').map((grant) => grant.id),
  );
  return { grants: grants.map((grant) => ({ ...grant, directWrites: directWrites.get(grant.id) ?? 0 })) };
}

function assertGrantId(id: unknown): string {
  if (typeof id !== 'string' || id.length < 1 || id.length > 200 || id.includes('\0')) {
    throw new DocsError('bad_request', 'Invalid OAuth grant id');
  }
  return id;
}

/**
 * Replaces what a grant allows. The app's next request uses the new choice. The same values are
 * written onto the family's tokens so that a version without the grant table enforces them too.
 */
/** A field left out of `choice` keeps its current value; `pathPrefixes: []` still means everything the app asked for. */
export async function updateOAuthGrant(user: UserPrincipal, rawId: unknown, choice: Partial<OAuthGrantChoice>): Promise<OAuthGrantSummary> {
  const id = assertGrantId(rawId);
  const db = await ensureDbReady();
  await backfillUserGrants(db, user.userId);
  return db.transaction(async (tx) => {
    const grant = await lockGrant(tx, id);
    const now = new Date();
    if (!grant || grant.userId !== user.userId || grant.revokedAt || (grant.expiresAt && grant.expiresAt.getTime() <= now.getTime())) {
      throw new DocsError('not_found', 'OAuth grant not found');
    }
    const limits = grantLimits({ scopes: grant.requestedScopes, pathPrefixes: grant.requestedPathPrefixes, writeMode: grant.requestedWriteMode });
    const spaces = await readableSpacesFor(tx, user);
    const keepExpiry = choice.expiresInDays === undefined && grant.expiresAt !== null;
    const readable = new Set(spaces.map((option) => option.space.id));
    const choosable = choosableScopes(limits, user.role);
    const next = resolveGrantChoice(user, limits, spaces, {
      spaceIds: choice.spaceIds ?? grant.spaceIds.filter((spaceId) => readable.has(spaceId)),
      scopes: choice.scopes ?? grant.scopes.filter((scope) => choosable.includes(scope as Scope)),
      writeMode: choice.writeMode ?? grant.writeMode ?? undefined,
      pathPrefixes: choice.pathPrefixes ?? directoriesOf(grant.pathPrefixes),
      expiresInDays: choice.expiresInDays,
    }, now);
    const expiresAt = keepExpiry ? grant.expiresAt! : next.expiresAt;
    const offline = grant.scopes.includes('offline_access') || grant.requestedScopes.includes('offline_access');
    const values = {
      scopes: offline ? [...next.scopes, 'offline_access'] : next.scopes,
      spaceIds: next.spaceIds,
      pathPrefixes: next.pathPrefixes,
      writeMode: next.writeMode,
    };
    await tx.update(schema.oauthGrants).set({ ...values, expiresAt, updatedAt: now }).where(eq(schema.oauthGrants.id, id));
    const access = schema.oauthAccessTokens;
    const refresh = schema.oauthRefreshTokens;
    const cap = expiresAt.toISOString();
    const [client] = await tx.select({ redirectUris: schema.oauthClients.redirectUris }).from(schema.oauthClients).where(eq(schema.oauthClients.id, grant.clientId)).limit(1);
    // A pairing token has no refresh, so it follows the new validity either way; other access tokens only shorten.
    const accessExpiresAt = client && isPairingClient(client) ? expiresAt : sql`least(${access.expiresAt}, ${cap}::timestamptz)`;
    await tx.update(access).set({ ...values, expiresAt: accessExpiresAt }).where(eq(access.familyId, id));
    await updateRefreshTokens(tx, eq(refresh.familyId, id), { ...values, expiresAt });
    console.info(`[oauth] grant_updated grant=${id} by=${user.userId}`);
    const [summary] = await loadGrantSummaries(tx, user, id);
    if (!summary) throw new DocsError('not_found', 'OAuth grant not found');
    return summary;
  });
}

/** Ends one app authorization of the signed-in user; its tokens stop working at once. */
export async function revokeOAuthGrant(user: UserPrincipal, rawId: unknown): Promise<{ id: string; revokedAt: string }> {
  const id = assertGrantId(rawId);
  const db = await ensureDbReady();
  await backfillUserGrants(db, user.userId);
  return db.transaction(async (tx) => {
    const grant = await lockGrant(tx, id);
    if (!grant || grant.userId !== user.userId) throw new DocsError('not_found', 'OAuth grant not found');
    const now = new Date();
    const revokedAt = grant.revokedAt ?? now;
    if (!grant.revokedAt) await tx.update(schema.oauthGrants).set({ revokedAt, updatedAt: now }).where(eq(schema.oauthGrants.id, id));
    const access = schema.oauthAccessTokens;
    const refresh = schema.oauthRefreshTokens;
    await tx.update(access).set({ revokedAt: now }).where(and(eq(access.familyId, id), isNull(access.revokedAt)));
    await updateRefreshTokens(tx, and(eq(refresh.familyId, id), isNull(refresh.revokedAt)), { revokedAt: now });
    console.info(`[oauth] grant_revoked grant=${id} by=${user.userId}`);
    return { id, revokedAt: revokedAt.toISOString() };
  });
}
