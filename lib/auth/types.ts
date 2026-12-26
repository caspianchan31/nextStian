export const SCOPES = ['read', 'write', 'tree', 'delete', 'admin'] as const;
export type Scope = (typeof SCOPES)[number];

export const USER_ROLES = ['owner', 'admin', 'member'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const SPACE_VISIBILITIES = ['public', 'internal', 'private'] as const;
export type SpaceVisibility = (typeof SPACE_VISIBILITIES)[number];

export const ACTOR_TYPES = ['user', 'api_key', 'system'] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

export interface ActorInfo {
  type: ActorType;
  id: string | null;
  name: string;
  keyId?: string;
}

export interface AnonymousPrincipal {
  kind: 'anonymous';
  actor: { type: 'system'; id: null; name: string };
  scopes: readonly Scope[];
  pathPrefixes: readonly string[];
}

export interface UserPrincipal {
  kind: 'user';
  userId: string;
  email: string;
  name: string;
  role: UserRole;
  actor: { type: 'user'; id: string; name: string };
  scopes: readonly Scope[];
  pathPrefixes: readonly string[];
}

export interface ApiKeyPrincipal {
  kind: 'api_key';
  keyId: string;
  keyName: string;
  userId: string;
  userRole: UserRole;
  actor: { type: 'api_key'; id: string; name: string; keyId: string };
  scopes: readonly Scope[];
  pathPrefixes: readonly string[];
}

export type Principal = AnonymousPrincipal | UserPrincipal | ApiKeyPrincipal;

export const SYSTEM_ACTOR: ActorInfo = {
  type: 'system',
  id: null,
  name: 'system',
};

export const ANONYMOUS_PRINCIPAL: AnonymousPrincipal = {
  kind: 'anonymous',
  actor: { type: 'system', id: null, name: 'Anonymous' },
  scopes: ['read'],
  pathPrefixes: [''],
};

const MEMBER_SCOPES: readonly Scope[] = ['read', 'write', 'tree', 'delete'];
const ADMIN_SCOPES: readonly Scope[] = ['admin'];

export function isValidScope(value: unknown): value is Scope {
  return typeof value === 'string' && (SCOPES as readonly string[]).includes(value);
}

export function isValidUserRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (USER_ROLES as readonly string[]).includes(value);
}

export function isValidSpaceVisibility(value: unknown): value is SpaceVisibility {
  return typeof value === 'string' && (SPACE_VISIBILITIES as readonly string[]).includes(value);
}

export function isOwnerRole(role: UserRole): boolean {
  return role === 'owner';
}

export function isAdminRole(role: UserRole): boolean {
  return role === 'owner' || role === 'admin';
}

export function roleScopes(role: UserRole): readonly Scope[] {
  return isAdminRole(role) ? ADMIN_SCOPES : MEMBER_SCOPES;
}

function expandScopes(scopes: readonly Scope[]): Set<Scope> {
  if (scopes.includes('admin')) return new Set(SCOPES);
  return new Set(scopes);
}

/**
 * Effective API key permissions = Key grants ∩ Creator's role permissions.
 * A member's API key can never escalate to the `admin` scope.
 */
export function intersectScopes(keyScopes: readonly Scope[], userRole: UserRole): Scope[] {
  const validKeyScopes = keyScopes.filter(isValidScope);
  if (isAdminRole(userRole)) {
    return SCOPES.filter((scope) => validKeyScopes.includes(scope));
  }
  const keyExpanded = expandScopes(validKeyScopes);
  const roleExpanded = expandScopes(roleScopes(userRole));
  return SCOPES.filter((scope) => keyExpanded.has(scope) && roleExpanded.has(scope));
}

export function createUserPrincipal(input: {
  id: string;
  email: string;
  name: string;
  role: UserRole;
}): UserPrincipal {
  return {
    kind: 'user',
    userId: input.id,
    email: input.email,
    name: input.name,
    role: input.role,
    actor: { type: 'user', id: input.id, name: input.name },
    scopes: roleScopes(input.role),
    pathPrefixes: [''],
  };
}

export function createApiKeyPrincipal(input: {
  keyId: string;
  keyName: string;
  userId: string;
  userRole: UserRole;
  scopes: readonly Scope[];
  pathPrefixes: readonly string[];
}): ApiKeyPrincipal {
  return {
    kind: 'api_key',
    keyId: input.keyId,
    keyName: input.keyName,
    userId: input.userId,
    userRole: input.userRole,
    actor: { type: 'api_key', id: input.keyId, name: input.keyName, keyId: input.keyId },
    scopes: intersectScopes(input.scopes, input.userRole),
    pathPrefixes: [...input.pathPrefixes],
  };
}

/** `admin` implies every other scope. Path prefixes and space visibility still apply. */
export function hasScope(principal: Principal, scope: Scope): boolean {
  return principal.scopes.includes(scope) || principal.scopes.includes('admin');
}

export function isAdminPrincipal(principal: Principal): boolean {
  return principal.kind === 'user' && isAdminRole(principal.role);
}

export function canReadSpace(
  principal: Principal,
  visibility: SpaceVisibility,
  isSpaceMember = false,
): boolean {
  if (!hasScope(principal, 'read')) return false;
  if (visibility === 'public') return true;
  if (principal.kind === 'anonymous') return false;
  if (visibility === 'internal') return true;
  if (principal.kind === 'user') return isAdminRole(principal.role) || isSpaceMember;
  return isAdminRole(principal.userRole) || isSpaceMember;
}

export function canWriteSpace(
  principal: Principal,
  visibility: SpaceVisibility,
  scope: Exclude<Scope, 'read'>,
  isSpaceMember = false,
): boolean {
  if (principal.kind === 'anonymous') return false;
  if (!hasScope(principal, scope)) return false;
  if (visibility === 'private') {
    const isAdmin =
      principal.kind === 'user' ? isAdminRole(principal.role) : isAdminRole(principal.userRole);
    return isAdmin || isSpaceMember;
  }
  return true;
}
