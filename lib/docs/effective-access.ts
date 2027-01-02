import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import {
  createApiKeyPrincipal,
  createUserPrincipal,
  effectiveSpaceRole,
  isValidSpaceRole,
  isValidUserRole,
  type PagePermissionSubjectType,
  type Principal,
  type SpaceRole,
  type SpaceVisibility,
} from '../auth/types';
import { schema } from '../db';
import type { AppDbOrTx } from '../db/types';
import { activeEntriesForKeys, entryCovers } from './direct-write';
import {
  canAccessPage,
  canReadPageChain,
  listPagePermissionsForSpace,
  type PagePermissionDocument,
  type PagePermissionGrant,
} from './page-permissions';

export type AccessLevel = 'none' | 'viewer' | 'editor' | 'manager';
export type AccessReason = 'space_admin' | 'space_role' | 'page_grant' | 'blocked';

export interface AccessRestriction {
  documentId: string;
  title: string;
  self: boolean;
}

export interface AccessSubject {
  subjectType: PagePermissionSubjectType;
  subjectId: string;
  name: string;
  /** Effective space role of the user, or of the API key's creator. */
  spaceRole: SpaceRole | null;
  level: AccessLevel;
  reason: AccessReason;
  blockedBy: AccessRestriction | null;
  /**
   * API keys only: how a write by the key lands on this page. `allowlist` is a proposal-mode key
   * whose direct-write allowlist covers the page.
   */
  writeMode?: 'direct' | 'propose' | 'allowlist';
}

export interface EffectiveAccess {
  viewer: { level: AccessLevel };
  /** Restricted pages on the ancestor chain, this page included, root first. */
  restrictions: AccessRestriction[];
  /** Null unless the requester can manage the page. */
  subjects: AccessSubject[] | null;
}

interface ChainPage extends PagePermissionDocument {
  title: string;
}

/** Describes who can do what on a live page, using the same checks that guard reads and writes. */
export async function describeEffectiveAccess(
  db: AppDbOrTx,
  input: {
    principal: Principal;
    space: { id: string; visibility: SpaceVisibility; allowMcpWrite: boolean };
    memberRole: SpaceRole | null;
    documentId: string;
  },
): Promise<EffectiveAccess> {
  const { principal, space, memberRole, documentId } = input;
  const rows = await db
    .select({
      id: schema.documents.id,
      spaceId: schema.documents.spaceId,
      parentId: schema.documents.parentId,
      path: schema.documents.path,
      accessMode: schema.documents.accessMode,
      title: schema.documents.title,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)));
  const documentsById = new Map<string, ChainPage>(rows.map((row) => [row.id, row]));
  const document = documentsById.get(documentId);
  if (!document) return { viewer: { level: 'none' }, restrictions: [], subjects: null };
  const grants = await listPagePermissionsForSpace(db, space.id);

  const chain: ChainPage[] = [];
  const seen = new Set<string>();
  let current: ChainPage | undefined = document;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.unshift(current);
    current = current.parentId ? documentsById.get(current.parentId) : undefined;
  }
  const restriction = (page: ChainPage): AccessRestriction => ({
    documentId: page.id,
    title: page.title,
    self: page.id === document.id,
  });
  const restrictions = chain.filter((page) => page.accessMode === 'restricted').map(restriction);

  const levelOf = (subject: Principal, role: SpaceRole | null): AccessLevel => {
    const can = (action: 'read' | 'edit' | 'manage') =>
      canReadPageChain(subject, space, role, document, grants, documentsById, document.path, action);
    if (can('manage')) return 'manager';
    if (can('edit')) return 'editor';
    return can('read') ? 'viewer' : 'none';
  };
  const viewer = { level: levelOf(principal, memberRole) };
  if (viewer.level !== 'manager') return { viewer, restrictions, subjects: null };

  const describe = (
    subject: Principal,
    role: SpaceRole | null,
    identity: Pick<AccessSubject, 'subjectType' | 'subjectId' | 'name' | 'spaceRole'>,
  ): AccessSubject => {
    const level = levelOf(subject, role);
    const reads = (page: PagePermissionDocument, pageGrants: readonly PagePermissionGrant[]) =>
      canAccessPage(subject, space, role, page, pageGrants, 'read', page.path);
    if (level === 'none') {
      const blocker = chain.find(
        (page) => !reads(page, grants.get(page.id) ?? []) && reads({ ...page, accessMode: 'inherit' }, []),
      );
      return { ...identity, level, reason: 'blocked', blockedBy: blocker ? restriction(blocker) : null };
    }
    // Only a space admin passes a restricted page that has no grants.
    const bypasses = reads({ ...document, accessMode: 'restricted' }, []);
    const granted =
      document.accessMode === 'restricted' &&
      (grants.get(document.id) ?? []).some(
        (grant) => grant.subjectType === identity.subjectType && grant.subjectId === identity.subjectId,
      );
    const reason = bypasses ? 'space_admin' : granted ? 'page_grant' : 'space_role';
    return { ...identity, level, reason, blockedBy: null };
  };

  const memberRows = await db
    .select({ userId: schema.spaceMembers.userId, role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(eq(schema.spaceMembers.spaceId, space.id));
  const memberRoles = new Map<string, SpaceRole>();
  for (const member of memberRows) {
    if (isValidSpaceRole(member.role)) memberRoles.set(member.userId, member.role);
  }
  const pageGrants = grants.get(document.id) ?? [];
  const grantedIds = (type: PagePermissionSubjectType) =>
    pageGrants.filter((grant) => grant.subjectType === type).map((grant) => grant.subjectId);
  const listedUserIds = new Set([...memberRoles.keys(), ...grantedIds('user')]);

  const users = await db
    .select({ id: schema.user.id, email: schema.user.email, name: schema.user.name, role: schema.user.role })
    .from(schema.user)
    .where(
      and(
        isNull(schema.user.disabledAt),
        or(inArray(schema.user.id, [...listedUserIds]), inArray(schema.user.role, ['owner', 'admin'])),
      ),
    );
  const userSubjects = users.flatMap((row) => {
    const siteRole = isValidUserRole(row.role) ? row.role : 'member';
    const role = memberRoles.get(row.id) ?? null;
    const listed = listedUserIds.has(row.id) || siteRole === 'owner';
    // A site admin outside the space still reads through page restrictions.
    if (!listed && restrictions.length === 0) return [];
    const described = describe(createUserPrincipal({ ...row, role: siteRole }), role, {
      subjectType: 'user',
      subjectId: row.id,
      name: row.name,
      spaceRole: effectiveSpaceRole(siteRole, role),
    });
    return listed || described.level !== 'none' ? [described] : [];
  });

  const keys = await db
    .select({ key: schema.apiKeys, userRole: schema.user.role })
    .from(schema.apiKeys)
    .innerJoin(schema.user, eq(schema.apiKeys.userId, schema.user.id))
    .where(
      and(
        inArray(schema.apiKeys.id, grantedIds('api_key')),
        isNull(schema.apiKeys.revokedAt),
        isNull(schema.user.disabledAt),
      ),
    );
  const allowlists = await activeEntriesForKeys(
    db,
    keys.filter(({ key }) => key.writeMode === 'propose').map(({ key }) => key),
    space.id,
  );
  const keySubjects = keys.map(({ key, userRole }) => {
    const siteRole = isValidUserRole(userRole) ? userRole : 'member';
    const role = memberRoles.get(key.userId) ?? null;
    const subject = createApiKeyPrincipal({
      keyId: key.id,
      keyName: key.name,
      userId: key.userId,
      userRole: siteRole,
      scopes: key.scopes,
      pathPrefixes: key.pathPrefixes,
      spaceIds: key.spaceIds,
      writeMode: key.writeMode,
    });
    const covered = (allowlists.get(key.id) ?? []).some((entry) =>
      entryCovers(entry, { documentId: document.id, path: document.path ?? '' }),
    );
    const described = describe(subject, role, {
      subjectType: 'api_key',
      subjectId: key.id,
      name: key.name,
      spaceRole: effectiveSpaceRole(siteRole, role),
    });
    const writeMode: AccessSubject['writeMode'] =
      key.writeMode !== 'propose' ? 'direct' : covered ? 'allowlist' : 'propose';
    return { ...described, writeMode };
  });

  const byName = (left: AccessSubject, right: AccessSubject) =>
    left.name.localeCompare(right.name) || left.subjectId.localeCompare(right.subjectId);
  return { viewer, restrictions, subjects: [...userSubjects.sort(byName), ...keySubjects.sort(byName)] };
}
