export const SCOPES = ['read', 'write', 'tree', 'delete', 'admin'] as const;
export type Scope = (typeof SCOPES)[number];

export const USER_ROLES = ['owner', 'admin', 'member'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const SPACE_VISIBILITIES = ['public', 'internal', 'private'] as const;
export type SpaceVisibility = (typeof SPACE_VISIBILITIES)[number];

export const SPACE_ROLES = ['owner', 'admin', 'editor', 'viewer'] as const;
export type SpaceRole = (typeof SPACE_ROLES)[number];

/** Page-level access is inherited from the containing space unless explicitly restricted. */
export const PAGE_ACCESS_MODES = ['inherit', 'restricted'] as const;
export type PageAccessMode = (typeof PAGE_ACCESS_MODES)[number];

/** Minimal page ACL roles. `manager` can change sharing and structural actions. */
export const PAGE_ROLES = ['viewer', 'editor', 'manager'] as const;
export type PageRole = (typeof PAGE_ROLES)[number];

export const PAGE_PERMISSION_SUBJECT_TYPES = ['user', 'api_key'] as const;
export type PagePermissionSubjectType = (typeof PAGE_PERMISSION_SUBJECT_TYPES)[number];

export const ACTOR_TYPES = ['user', 'api_key', 'system'] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

export const API_KEY_WRITE_MODES = ['direct', 'propose'] as const;

/** Who owns a space membership: a person (`manual`) or the OIDC group synchronizer. */
export type GrantSource = 'manual' | 'oidc';
export type AccessReviewStatus = 'open' | 'completed' | 'cancelled';
export type AccessReviewItemKind = 'member' | 'page_grant' | 'api_key';
export type ApiKeyWriteMode = (typeof API_KEY_WRITE_MODES)[number];

export const PROPOSAL_ACTIONS = [
  'create',
  'patch_section',
  'replace',
  'update_frontmatter',
] as const;
export type ProposalAction = (typeof PROPOSAL_ACTIONS)[number];

export const PROPOSAL_STATUSES = ['pending', 'approved', 'rejected', 'stale'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const WEBHOOK_EVENTS = [
  'doc.created',
  'doc.updated',
  'doc.deleted',
  'doc.restored',
  'proposal.created',
  'proposal.approved',
  'proposal.rejected',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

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
  /** Page ACL identity. Normal API keys use their own id, OAuth delegates use the logged-in user. */
  pagePermissionSubject: { type: PagePermissionSubjectType; id: string };
  actor: { type: 'api_key'; id: string; name: string; keyId: string };
  scopes: readonly Scope[];
  pathPrefixes: readonly string[];
  spaceIds: readonly string[];
  writeMode: ApiKeyWriteMode;
  /** OAuth only: the grant family, which stays the same when the access token is refreshed. */
  grantFamilyId?: string;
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

export function isValidSpaceRole(value: unknown): value is SpaceRole {
  return typeof value === 'string' && (SPACE_ROLES as readonly string[]).includes(value);
}

export function isValidPageAccessMode(value: unknown): value is PageAccessMode {
  return typeof value === 'string' && (PAGE_ACCESS_MODES as readonly string[]).includes(value);
}

export function isValidPageRole(value: unknown): value is PageRole {
  return typeof value === 'string' && (PAGE_ROLES as readonly string[]).includes(value);
}

export function isValidPagePermissionSubjectType(value: unknown): value is PagePermissionSubjectType {
  return (
    typeof value === 'string' &&
    (PAGE_PERMISSION_SUBJECT_TYPES as readonly string[]).includes(value)
  );
}

export function isValidApiKeyWriteMode(value: unknown): value is ApiKeyWriteMode {
  return typeof value === 'string' && (API_KEY_WRITE_MODES as readonly string[]).includes(value);
}

/** Lifetimes a new API key may be issued with; `null` never expires. */
export const API_KEY_LIFETIME_DAYS = [30, 90, 365] as const;
export type ApiKeyLifetimeDays = (typeof API_KEY_LIFETIME_DAYS)[number];
export const DEFAULT_API_KEY_LIFETIME_DAYS: ApiKeyLifetimeDays = 365;

export function isValidApiKeyLifetime(value: unknown): value is ApiKeyLifetimeDays | null {
  return value === null || (API_KEY_LIFETIME_DAYS as readonly unknown[]).includes(value);
}

export function isValidProposalAction(value: unknown): value is ProposalAction {
  return typeof value === 'string' && (PROPOSAL_ACTIONS as readonly string[]).includes(value);
}

export function isValidProposalStatus(value: unknown): value is ProposalStatus {
  return typeof value === 'string' && (PROPOSAL_STATUSES as readonly string[]).includes(value);
}

export function isValidWebhookEvent(value: unknown): value is WebhookEvent {
  return typeof value === 'string' && (WEBHOOK_EVENTS as readonly string[]).includes(value);
}

export function spaceRoleScopes(role: SpaceRole): Scope[] {
  switch (role) {
    case 'viewer':
      return ['read'];
    case 'editor':
      return ['read', 'write', 'tree', 'delete'];
    case 'admin':
    case 'owner':
      return ['read', 'write', 'tree', 'delete', 'admin'];
  }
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
  pagePermissionSubject?: { type: PagePermissionSubjectType; id: string };
  scopes: readonly Scope[];
  pathPrefixes: readonly string[];
  spaceIds?: readonly string[];
  writeMode?: ApiKeyWriteMode;
  grantFamilyId?: string;
}): ApiKeyPrincipal {
  const principal: ApiKeyPrincipal = {
    kind: 'api_key',
    keyId: input.keyId,
    keyName: input.keyName,
    userId: input.userId,
    userRole: input.userRole,
    pagePermissionSubject: input.pagePermissionSubject ?? { type: 'api_key', id: input.keyId },
    actor: { type: 'api_key', id: input.keyId, name: input.keyName, keyId: input.keyId },
    scopes: intersectScopes(input.scopes, input.userRole),
    pathPrefixes: [...input.pathPrefixes],
    spaceIds: input.spaceIds !== undefined ? [...input.spaceIds] : ['space_main'],
    writeMode: isValidApiKeyWriteMode(input.writeMode) ? input.writeMode : 'direct',
  };
  if (input.grantFamilyId) principal.grantFamilyId = input.grantFamilyId;
  return principal;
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

/**
 * Effective space-level role for a user.
 * Site `owner` always holds `'owner'` governance across every space;
 * site `admin` and `member` rely strictly on explicit `space_members` membership.
 */
export function effectiveSpaceRole(
  userRole: UserRole,
  memberRole: SpaceRole | null,
): SpaceRole | null {
  if (userRole === 'owner') return 'owner';
  return memberRole;
}

export type ParsedPathPrefix =
  | { kind: 'bound'; spaceId: string; prefix: string }
  | { kind: 'bare'; prefix: string }
  | { kind: 'invalid' };

const DEFAULT_SPACE_ID_LITERAL = 'space_main';

function normalizeRelPrefixValue(raw: string): string | null {
  if (typeof raw !== 'string' || raw.includes('\0') || raw.includes('\\') || raw.includes(':')) {
    return null;
  }
  const trimmed = raw
    .normalize('NFC')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/?\*+$/, '')
    .replace(/^\/+|\/+$/g, '');
  if (trimmed === '') return '';
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null;
  }
  return segments.join('/');
}

/**
 * Parses a persisted `api_keys.path_prefixes` entry:
 * - Fixed space-bound format: `space:<spaceId>:<relPrefix>` (never re-interpreted against visible spaces).
 * - Legacy bare format: `<relPrefix>` (without `:`).
 */
export function parseBoundPathPrefix(entry: string): ParsedPathPrefix {
  if (typeof entry !== 'string' || entry.includes('\0')) {
    return { kind: 'invalid' };
  }
  const trimmed = entry.normalize('NFC').trim();
  if (trimmed.startsWith('space:')) {
    const rest = trimmed.slice('space:'.length);
    const colon = rest.indexOf(':');
    if (colon === -1) return { kind: 'invalid' };
    const spaceId = rest.slice(0, colon).trim();
    if (!spaceId || spaceId.includes('/') || spaceId.includes('\\')) {
      return { kind: 'invalid' };
    }
    const rel = normalizeRelPrefixValue(rest.slice(colon + 1));
    if (rel === null) return { kind: 'invalid' };
    return { kind: 'bound', spaceId, prefix: rel };
  }
  const bare = normalizeRelPrefixValue(trimmed);
  if (bare === null) return { kind: 'invalid' };
  return { kind: 'bare', prefix: bare };
}

function normalizeLegacyMainBarePrefix(barePrefix: string): string {
  let value = barePrefix;
  if (value === 'content/docs') {
    value = '';
  } else if (value.startsWith('content/docs/')) {
    value = value.slice('content/docs/'.length);
  }
  value = value
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/?\*+$/, '')
    .replace(/^\/+|\/+$/g, '');
  const lower = value.toLowerCase();
  if (lower === '' || lower === 'main') {
    return '';
  }
  if (lower.startsWith('main/')) {
    return value.slice('main/'.length);
  }
  return value;
}

function resolveEntryPrefixForSpace(
  principal: ApiKeyPrincipal,
  spaceId: string,
  entry: string,
): string | null {
  const parsed = parseBoundPathPrefix(entry);
  if (parsed.kind === 'invalid') return null;
  if (parsed.kind === 'bound') {
    return parsed.spaceId === spaceId ? parsed.prefix : null;
  }
  // Legacy bare wildcard `""` / `"*"` applies to any space already authorized in `principal.spaceIds`.
  if (parsed.prefix === '') {
    return '';
  }
  // Legacy bare prefix (no `space:`): NEVER re-interpret via live visible spaces.
  // For `space_main` ONLY, map v0.1/v0.2 legacy prefixes (`main`, `main/*`, `main/mcp/*`,
  // `content/docs/main/mcp/*`, `content/docs/*`) to `space_main`-relative prefixes.
  if (spaceId === DEFAULT_SPACE_ID_LITERAL && principal.spaceIds.includes(DEFAULT_SPACE_ID_LITERAL)) {
    return normalizeLegacyMainBarePrefix(parsed.prefix);
  }
  if (principal.spaceIds.length === 1 && principal.spaceIds[0] === spaceId) {
    return parsed.prefix;
  }
  return null;
}

function matchesRelPrefix(normPath: string, prefix: string): boolean {
  if (prefix === '') return true;
  if (normPath === prefix || normPath.startsWith(`${prefix}/`)) return true;
  return normPath === `${prefix}.md` || normPath === `${prefix}.mdx`;
}

/**
 * Pure, immutable space-bound path prefix authorization check.
 * Never queries or re-interprets against currently visible space slugs.
 */
export function isPathAllowedInSpace(
  principal: Principal,
  spaceId: string,
  relPath: string,
): boolean {
  const prefixes = allowedPathPrefixes(principal, spaceId);
  if (prefixes === null) return true;

  const normPath = relPath.normalize('NFC').replace(/^\/+|\/+$/g, '');
  return prefixes.some((prefix) => matchesRelPrefix(normPath, prefix));
}

/**
 * The space-relative prefixes `principal` is limited to: `null` when the space is not limited by
 * path, an empty list when nothing in it is allowed. Queries use this to narrow what they read.
 */
export function allowedPathPrefixes(principal: Principal, spaceId: string): string[] | null {
  if (principal.kind !== 'api_key') return null;
  if (!principal.spaceIds.includes(spaceId)) return [];
  if (principal.pathPrefixes.length === 0) return null;
  const prefixes = principal.pathPrefixes.flatMap((entry) => {
    const prefix = resolveEntryPrefixForSpace(principal, spaceId, entry);
    return prefix === null ? [] : [prefix];
  });
  return prefixes.includes('') ? null : prefixes;
}

/**
 * Whether `principal` may view or traverse `folderPath` in `spaceId` (either inside an
 * allowed prefix or an ancestor folder leading to an allowed prefix in that same space).
 */
export function canAccessFolderInSpace(
  principal: Principal,
  spaceId: string,
  folderPath: string,
): boolean {
  if (principal.kind !== 'api_key') return true;
  if (!principal.spaceIds.includes(spaceId)) return false;
  if (principal.pathPrefixes.length === 0) return true;

  const normFolder = folderPath.normalize('NFC').replace(/^\/+|\/+$/g, '');
  return principal.pathPrefixes.some((entry) => {
    const prefix = resolveEntryPrefixForSpace(principal, spaceId, entry);
    if (prefix === null) return false;
    if (prefix === '' || normFolder === '') return true;
    if (normFolder === prefix || normFolder.startsWith(`${prefix}/`)) return true;
    return prefix.startsWith(`${normFolder}/`);
  });
}

/**
 * Computes effective API key scopes within a specific space:
 * 1. Key must include `space.id` in `principal.spaceIds`.
 * 2. Intersect key scopes with the creator's effective capabilities in `space`
 *    (non-members get `['read']` on `public`/`internal` spaces and `[]` on `private` spaces).
 * 3. When `!space.allowMcpWrite`, strip all non-`'read'` scopes for API keys regardless of
 *    whether the call originates from MCP or REST (`viaMcp` is kept for signature compatibility).
 */
export function intersectSpaceKeyScopes(
  principal: ApiKeyPrincipal,
  space: { id: string; visibility: SpaceVisibility; allowMcpWrite: boolean },
  creatorMemberRole: SpaceRole | null,
  _viaMcp = false,
): Scope[] {
  if (!principal.spaceIds.includes(space.id)) return [];

  const effRole = effectiveSpaceRole(principal.userRole, creatorMemberRole);
  let creatorScopes: Scope[];
  if (effRole !== null) {
    creatorScopes = spaceRoleScopes(effRole);
  } else if (space.visibility === 'public' || space.visibility === 'internal') {
    creatorScopes = ['read'];
  } else {
    return [];
  }

  const keyExpanded = expandScopes(principal.scopes);
  const creatorSet = new Set<Scope>(creatorScopes);
  let effective = SCOPES.filter((scope) => keyExpanded.has(scope) && creatorSet.has(scope));

  if (!space.allowMcpWrite) {
    effective = effective.filter((scope) => scope === 'read');
  }

  return effective;
}

/**
 * Space-role-aware read authorization check (pure, zero DB dependency).
 */
export function canReadSpaceWithRole(
  principal: Principal,
  space: { id: string; visibility: SpaceVisibility },
  memberRole: SpaceRole | null,
): boolean {
  if (principal.kind === 'anonymous') {
    return hasScope(principal, 'read') && space.visibility === 'public';
  }
  if (principal.kind === 'user') {
    if (space.visibility === 'public' || space.visibility === 'internal') return true;
    return effectiveSpaceRole(principal.role, memberRole) !== null;
  }
  // api_key: must include space.id, creator must be allowed to read, and effective intersection must contain 'read'
  return intersectSpaceKeyScopes(
    principal,
    { id: space.id, visibility: space.visibility, allowMcpWrite: true },
    memberRole,
    false,
  ).includes('read');
}

/**
 * Space-role-aware write/scope authorization check (pure, zero DB dependency).
 */
export function canWriteSpaceWithRole(
  principal: Principal,
  space: { id: string; visibility: SpaceVisibility; allowMcpWrite: boolean },
  scope: Scope,
  memberRole: SpaceRole | null,
  viaMcp = false,
): boolean {
  if (principal.kind === 'anonymous') return false;
  if (principal.kind === 'user') {
    if (viaMcp && !space.allowMcpWrite && scope !== 'read') return false;
    const effRole = effectiveSpaceRole(principal.role, memberRole);
    if (effRole === null) {
      return scope === 'read' && (space.visibility === 'public' || space.visibility === 'internal');
    }
    return spaceRoleScopes(effRole).includes(scope);
  }
  return intersectSpaceKeyScopes(principal, space, memberRole, viaMcp).includes(scope);
}

/**
 * Whether `principal` can manage a space's settings and members (site `owner` or space `owner`/`admin`).
 */
export function canManageSpace(principal: Principal, memberRole: SpaceRole | null): boolean {
  if (principal.kind !== 'user') return false;
  const effRole = effectiveSpaceRole(principal.role, memberRole);
  return effRole === 'owner' || effRole === 'admin';
}

/**
 * Whether an actor with `(actorSiteRole, actorSpaceRole)` can assign or change a member to `targetRole`.
 * Only site/space `owner` may grant or modify `'owner'`/`'admin'`; space `admin` may only manage `'editor'`/`'viewer'`.
 */
export function canAssignSpaceRole(
  actorSiteRole: UserRole,
  actorSpaceRole: SpaceRole | null,
  targetRole: SpaceRole,
): boolean {
  const effRole = effectiveSpaceRole(actorSiteRole, actorSpaceRole);
  if (effRole === 'owner') return true;
  if (effRole === 'admin') return targetRole === 'editor' || targetRole === 'viewer';
  return false;
}
