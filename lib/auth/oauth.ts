import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { ensureDbReady, schema } from '@/lib/db';
import type { AppDbOrTx } from '@/lib/db/types';
import { normalizePathPrefix } from '@/lib/docs/paths';
import { DocsError } from '@/lib/errors';
import {
  allowedPathPrefixes,
  canReadSpaceWithRole,
  createApiKeyPrincipal,
  hasScope,
  intersectSpaceKeyScopes,
  isValidApiKeyWriteMode,
  isValidScope,
  isValidUserRole,
  SCOPES,
  type ApiKeyPrincipal,
  type ApiKeyWriteMode,
  type Scope,
  type UserPrincipal,
} from './types';

export const OAUTH_SCOPES = [...SCOPES, 'offline_access'] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];
export const OAUTH_ACCESS_TOKEN_TTL_SECONDS = 3600;
export const OAUTH_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600;
const AUTH_CODE_TTL_SECONDS = 60;

export type OAuthErrorCode = 'invalid_request' | 'invalid_client' | 'invalid_grant';
export class OAuthError extends Error {
  constructor(readonly oauthCode: OAuthErrorCode, message: string) {
    super(message);
    this.name = 'OAuthError';
  }
}

const digestHex = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

function constantTimeHexEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function randomToken(prefix: string): string {
  return `${prefix}${randomBytes(32).toString('base64url')}`;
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

export async function registerOAuthClient(input: {
  name: string;
  redirectUris: unknown;
  allowedScopes?: unknown;
  createdBy?: string;
}): Promise<{ clientId: string; clientSecret?: string; redirectUris: string[]; allowedScopes: string[] }> {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (name.length < 1 || name.length > 120 || /[\u0000-\u001f]/.test(name)) {
    throw new DocsError('bad_request', 'client_name must be 1 to 120 printable characters');
  }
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

async function buildUserGrant(user: UserPrincipal, pathPrefixes: string[] = ['*']) {
  const db = await ensureDbReady();
  const spaces = await db.select().from(schema.spaces);
  const memberships = await db
    .select({ spaceId: schema.spaceMembers.spaceId, role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(eq(schema.spaceMembers.userId, user.userId));
  const roles = new Map(memberships.map((row) => [row.spaceId, row.role]));
  const readable = spaces.filter((space) => canReadSpaceWithRole(user, space, roles.get(space.id) ?? null));
  if (readable.length === 0) throw new DocsError('forbidden', 'No readable knowledge spaces are available');
  const prefixes = pathPrefixes.length > 0 ? pathPrefixes : ['*'];
  const normalized = prefixes.map((raw) => {
    if (raw === '*') return null;
    if (raw.includes('\0')) throw new DocsError('bad_request', 'path_prefix contains NUL bytes');
    return normalizePathPrefix(raw);
  });
  const boundPrefixes: string[] = [];
  for (const space of readable) {
    for (const prefix of normalized) boundPrefixes.push(`space:${space.id}:${prefix ?? ''}`);
  }
  return {
    spaces: readable.map((space) => ({ space, memberRole: roles.get(space.id) ?? null })),
    spaceIds: readable.map((space) => space.id),
    pathPrefixes: boundPrefixes,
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

/** What approving a request would grant. The consent page and the issued code both come from here. */
export async function resolveAuthorization(input: AuthorizationRequest) {
  const client = await getOAuthClient(input.clientId);
  if (!client) throw new DocsError('unauthorized', 'Unknown OAuth client');
  checkClientRedirect(client, input.redirectUri);
  // offline_access grants no permission, and clients such as VS Code add it at this step
  // even when their registration listed only the resource scopes.
  const scopes = normalizeScopes(input.scopes, [...client.allowedScopes, 'offline_access']);
  const grant = await buildUserGrant(input.user, input.pathPrefixes);
  const writeMode = input.writeMode ?? 'direct';
  if (!isValidApiKeyWriteMode(writeMode)) throw new DocsError('bad_request', 'Invalid write mode');
  return { client, scopes, writeMode, ...grant };
}

/** What a token carrying `grant` can do with the user's current roles, using the request-time checks. */
export function describeAuthorization(user: UserPrincipal, grant: Awaited<ReturnType<typeof resolveAuthorization>>) {
  const principal = createApiKeyPrincipal({
    keyId: 'oauth-consent',
    keyName: 'oauth-consent',
    userId: user.userId,
    userRole: user.role,
    scopes: grant.scopes.filter(isValidScope),
    pathPrefixes: grant.pathPrefixes,
    spaceIds: grant.spaceIds,
    writeMode: grant.writeMode,
  });
  return {
    writeMode: grant.writeMode,
    scopes: SCOPES.filter((scope) => hasScope(principal, scope)),
    spaces: grant.spaces.map(({ space, memberRole }) => ({
      name: space.name,
      slug: space.slug,
      allowMcpWrite: space.allowMcpWrite,
      scopes: intersectSpaceKeyScopes(principal, space, memberRole),
      pathPrefixes: allowedPathPrefixes(principal, space.id),
    })),
  };
}

export async function createAuthorizationCode(input: AuthorizationRequest & { codeChallenge: string }): Promise<string> {
  if (!input.codeChallenge || !/^[A-Za-z0-9._~-]{43,128}$/.test(input.codeChallenge)) {
    throw new DocsError('bad_request', 'code_challenge must use PKCE S256');
  }
  const grant = await resolveAuthorization(input);
  const code = randomToken('code_');
  const now = new Date();
  const db = await ensureDbReady();
  await db.insert(schema.oauthAuthorizationCodes).values({
    id: `oauth_code_${randomUUID()}`,
    codeHash: digestHex(code),
    clientId: input.clientId,
    userId: input.user.userId,
    redirectUri: input.redirectUri,
    scopes: grant.scopes,
    spaceIds: grant.spaceIds,
    pathPrefixes: grant.pathPrefixes,
    writeMode: grant.writeMode,
    codeChallenge: input.codeChallenge,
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

async function issueTokenPair(db: AppDbOrTx, input: {
  clientId: string;
  userId: string;
  scopes: string[];
  spaceIds: string[];
  pathPrefixes: string[];
  writeMode: ApiKeyWriteMode;
  familyId?: string;
}) {
  const now = new Date();
  const accessToken = randomToken('nt_oat_');
  const refreshToken = randomToken('nt_ort_');
  const familyId = input.familyId ?? `family_${randomUUID()}`;
  await db.insert(schema.oauthAccessTokens).values({
    id: `oauth_access_${randomUUID()}`,
    tokenHash: digestHex(accessToken),
    tokenPrefix: accessToken.slice(0, 14),
    familyId,
    clientId: input.clientId,
    userId: input.userId,
    scopes: input.scopes,
    spaceIds: input.spaceIds,
    pathPrefixes: input.pathPrefixes,
    writeMode: input.writeMode,
    createdAt: now,
    expiresAt: new Date(now.getTime() + OAUTH_ACCESS_TOKEN_TTL_SECONDS * 1000),
  });
  await db.insert(schema.oauthRefreshTokens).values({
    id: `oauth_refresh_${randomUUID()}`,
    tokenHash: digestHex(refreshToken),
    familyId,
    clientId: input.clientId,
    userId: input.userId,
    scopes: input.scopes,
    spaceIds: input.spaceIds,
    pathPrefixes: input.pathPrefixes,
    writeMode: input.writeMode,
    createdAt: now,
    expiresAt: new Date(now.getTime() + OAUTH_REFRESH_TOKEN_TTL_SECONDS * 1000),
  });
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: OAUTH_ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
    scope: input.scopes.join(' '),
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
    return issueTokenPair(tx, {
      clientId: row.clientId,
      userId: row.userId,
      scopes: row.scopes,
      spaceIds: row.spaceIds,
      pathPrefixes: row.pathPrefixes,
      writeMode: row.writeMode ?? 'direct',
    });
  });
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
    const [used] = await tx
      .update(schema.oauthRefreshTokens)
      .set({ usedAt: new Date() })
      .where(and(eq(schema.oauthRefreshTokens.id, row.id), isNull(schema.oauthRefreshTokens.usedAt)))
      .returning();
    if (!used) {
      return { revokeFamilyId: row.familyId, revokeMessage: 'Refresh token replay detected' } as const;
    }
    return { tokens: await issueTokenPair(tx, { clientId: row.clientId, userId: row.userId, scopes: row.scopes, spaceIds: row.spaceIds, pathPrefixes: row.pathPrefixes, writeMode: row.writeMode ?? 'direct', familyId: row.familyId }) } as const;
  });
  if ('revokeFamilyId' in result) {
    const revokeFamilyId = result.revokeFamilyId as string;
    await db.update(schema.oauthRefreshTokens).set({ revokedAt: new Date() }).where(eq(schema.oauthRefreshTokens.familyId, revokeFamilyId));
    throw new OAuthError('invalid_grant', result.revokeMessage as string);
  }
  return result.tokens;
}

/**
 * Ends every OAuth delegation a user has given: access and refresh tokens and unredeemed codes.
 * Returns the number of tokens revoked.
 */
export async function revokeUserOAuthGrants(db: AppDbOrTx, userId: string, now = new Date()): Promise<number> {
  const access = await db
    .update(schema.oauthAccessTokens)
    .set({ revokedAt: now })
    .where(and(eq(schema.oauthAccessTokens.userId, userId), isNull(schema.oauthAccessTokens.revokedAt)))
    .returning({ id: schema.oauthAccessTokens.id });
  const refresh = await db
    .update(schema.oauthRefreshTokens)
    .set({ revokedAt: now })
    .where(and(eq(schema.oauthRefreshTokens.userId, userId), isNull(schema.oauthRefreshTokens.revokedAt)))
    .returning({ id: schema.oauthRefreshTokens.id });
  await db
    .update(schema.oauthAuthorizationCodes)
    .set({ consumedAt: now })
    .where(and(eq(schema.oauthAuthorizationCodes.userId, userId), isNull(schema.oauthAuthorizationCodes.consumedAt)));
  return access.length + refresh.length;
}

export async function verifyOAuthAccessToken(token: string): Promise<ApiKeyPrincipal | null> {
  if (!token.startsWith('nt_oat_') || token.length > 200 || token.includes('\0')) return null;
  const db = await ensureDbReady();
  const hash = digestHex(token);
  const [row] = await db
    .select({ token: schema.oauthAccessTokens, userId: schema.user.id, userRole: schema.user.role, disabledAt: schema.user.disabledAt, clientRevokedAt: schema.oauthClients.revokedAt })
    .from(schema.oauthAccessTokens)
    .innerJoin(schema.user, eq(schema.oauthAccessTokens.userId, schema.user.id))
    .innerJoin(schema.oauthClients, eq(schema.oauthAccessTokens.clientId, schema.oauthClients.id))
    .where(eq(schema.oauthAccessTokens.tokenHash, hash))
    .limit(1);
  if (!row || !constantTimeHexEqual(row.token.tokenHash, hash) || row.token.revokedAt || row.clientRevokedAt !== null || row.disabledAt !== null || row.token.expiresAt.getTime() <= Date.now()) return null;
  const [revokedFamily] = await db
    .select({ id: schema.oauthRefreshTokens.id })
    .from(schema.oauthRefreshTokens)
    .where(and(eq(schema.oauthRefreshTokens.familyId, row.token.familyId), isNotNull(schema.oauthRefreshTokens.revokedAt)))
    .limit(1);
  if (revokedFamily) return null;
  const role = isValidUserRole(row.userRole) ? row.userRole : 'member';
  const principal = createApiKeyPrincipal({
    keyId: row.token.id,
    keyName: `OAuth · ${row.token.clientId}`,
    userId: row.userId,
    userRole: role,
    pagePermissionSubject: { type: 'user', id: row.userId },
    scopes: row.token.scopes.filter(isValidScope) as Scope[],
    pathPrefixes: row.token.pathPrefixes,
    spaceIds: row.token.spaceIds,
    writeMode: row.token.writeMode ?? 'direct',
  });
  if (!principal.scopes.length || !principal.spaceIds.length) return null;
  if (!row.token.lastUsedAt || Date.now() - row.token.lastUsedAt.getTime() > 60_000) await db.update(schema.oauthAccessTokens).set({ lastUsedAt: new Date() }).where(eq(schema.oauthAccessTokens.id, row.token.id)).catch(() => undefined);
  return principal;
}
