import { and, eq, gt, isNull, or } from 'drizzle-orm';
import {
  createApiKeyPrincipal,
  isValidScope,
  isValidSpaceRole,
  isValidUserRole,
  type ApiKeyPrincipal,
  type SpaceRole,
} from '../auth/types';
import { schema, type AppTx } from '../db';
import type { SpaceRow } from '../db/schema';
import {
  canReadPageChain,
  type PagePermissionDocument,
  type PagePermissionGrant,
} from './page-permissions';

export type WiderAccessReason = 'restricted_ancestor' | 'api_key_access';

function restrictedChain(
  documentId: string,
  documents: ReadonlyMap<string, PagePermissionDocument>,
): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let current = documents.get(documentId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    if (current.accessMode === 'restricted') chain.push(current.id);
    current = current.parentId ? documents.get(current.parentId) : undefined;
  }
  return chain;
}

/** True when the move drops a restriction that the remaining restricted chain does not already imply. */
function leavesRestriction(
  documentId: string,
  before: ReadonlyMap<string, PagePermissionDocument>,
  after: ReadonlyMap<string, PagePermissionDocument>,
  grants: ReadonlyMap<string, readonly PagePermissionGrant[]>,
): boolean {
  const remaining = restrictedChain(documentId, after);
  const lost = restrictedChain(documentId, before).filter((id) => !remaining.includes(id));
  if (lost.length === 0) return false;
  if (remaining.length === 0) return true;
  const subjects = (id: string) =>
    new Set((grants.get(id) ?? []).map((grant) => `${grant.subjectType}:${grant.subjectId}`));
  const stillAllowed = remaining
    .map(subjects)
    .reduce((shared, next) => new Set([...shared].filter((subject) => next.has(subject))));
  return lost.some((id) => {
    const previouslyAllowed = subjects(id);
    return [...stillAllowed].some((subject) => !previouslyAllowed.has(subject));
  });
}

/** API keys and OAuth grants that can currently authenticate, as principals. */
async function liveCredentialsTx(tx: AppTx, now: Date): Promise<ApiKeyPrincipal[]> {
  const keys = await tx
    .select({ key: schema.apiKeys, userRole: schema.user.role })
    .from(schema.apiKeys)
    .innerJoin(schema.user, eq(schema.apiKeys.userId, schema.user.id))
    .where(
      and(
        isNull(schema.apiKeys.revokedAt),
        or(isNull(schema.apiKeys.expiresAt), gt(schema.apiKeys.expiresAt, now)),
        isNull(schema.user.disabledAt),
      ),
    );
  const accessTokens = await tx
    .select({ token: schema.oauthAccessTokens, userRole: schema.user.role })
    .from(schema.oauthAccessTokens)
    .innerJoin(schema.user, eq(schema.oauthAccessTokens.userId, schema.user.id))
    .innerJoin(schema.oauthClients, eq(schema.oauthAccessTokens.clientId, schema.oauthClients.id))
    .where(
      and(
        isNull(schema.oauthAccessTokens.revokedAt),
        gt(schema.oauthAccessTokens.expiresAt, now),
        isNull(schema.oauthClients.revokedAt),
        isNull(schema.user.disabledAt),
      ),
    );
  const refreshTokens = await tx
    .select({ token: schema.oauthRefreshTokens, userRole: schema.user.role })
    .from(schema.oauthRefreshTokens)
    .innerJoin(schema.user, eq(schema.oauthRefreshTokens.userId, schema.user.id))
    .innerJoin(schema.oauthClients, eq(schema.oauthRefreshTokens.clientId, schema.oauthClients.id))
    .where(
      and(
        isNull(schema.oauthRefreshTokens.revokedAt),
        isNull(schema.oauthRefreshTokens.usedAt),
        gt(schema.oauthRefreshTokens.expiresAt, now),
        isNull(schema.oauthClients.revokedAt),
        isNull(schema.user.disabledAt),
      ),
    );

  const role = (value: string) => (isValidUserRole(value) ? value : 'member');
  return [
    ...keys.map(({ key, userRole }) =>
      createApiKeyPrincipal({
        keyId: key.id,
        keyName: key.name,
        userId: key.userId,
        userRole: role(userRole),
        scopes: key.scopes,
        pathPrefixes: key.pathPrefixes,
        spaceIds: key.spaceIds,
      }),
    ),
    ...[...accessTokens, ...refreshTokens].map(({ token, userRole }) =>
      createApiKeyPrincipal({
        keyId: token.id,
        keyName: token.clientId,
        userId: token.userId,
        userRole: role(userRole),
        pagePermissionSubject: { type: 'user', id: token.userId },
        scopes: token.scopes.filter(isValidScope),
        pathPrefixes: token.pathPrefixes,
        spaceIds: token.spaceIds,
      }),
    ),
  ];
}

/** Explains why a pending move would let someone read a page they cannot read today. */
export async function findWiderAccessReasonsTx(
  tx: AppTx,
  input: {
    space: SpaceRow;
    rootId: string;
    movedIds: readonly string[];
    before: ReadonlyMap<string, PagePermissionDocument>;
    after: ReadonlyMap<string, PagePermissionDocument>;
    grants: ReadonlyMap<string, readonly PagePermissionGrant[]>;
  },
): Promise<WiderAccessReason[]> {
  const { space, rootId, movedIds, before, after, grants } = input;
  const reasons: WiderAccessReason[] = [];
  if (leavesRestriction(rootId, before, after, grants)) reasons.push('restricted_ancestor');

  const memberRows = await tx
    .select({ userId: schema.spaceMembers.userId, role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(eq(schema.spaceMembers.spaceId, space.id));
  const memberRoles = new Map<string, SpaceRole>();
  for (const member of memberRows) {
    if (isValidSpaceRole(member.role)) memberRoles.set(member.userId, member.role);
  }
  const credentialGains = (await liveCredentialsTx(tx, new Date())).some((credential) => {
    const memberRole = memberRoles.get(credential.userId) ?? null;
    const reads = (documents: ReadonlyMap<string, PagePermissionDocument>, id: string) => {
      const document = documents.get(id)!;
      return canReadPageChain(credential, space, memberRole, document, grants, documents, document.path);
    };
    return movedIds.some((id) => !reads(before, id) && reads(after, id));
  });
  if (credentialGains) reasons.push('api_key_access');
  return reasons;
}
