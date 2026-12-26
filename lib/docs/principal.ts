/**
 * @deprecated Import directly from `@/lib/auth/types`.
 * Kept as a thin compatibility re-export without any default admin principal (`webAdmin` removed).
 */
export {
  ACTOR_TYPES,
  ANONYMOUS_PRINCIPAL,
  SCOPES,
  SPACE_VISIBILITIES,
  SYSTEM_ACTOR,
  USER_ROLES,
  canReadSpace,
  canWriteSpace,
  createApiKeyPrincipal,
  createUserPrincipal,
  hasScope,
  intersectScopes,
  isAdminPrincipal,
  isAdminRole,
  isOwnerRole,
  isValidScope,
  isValidSpaceVisibility,
  isValidUserRole,
  roleScopes,
  type ActorInfo,
  type ActorType,
  type AnonymousPrincipal,
  type ApiKeyPrincipal,
  type Principal,
  type Scope,
  type SpaceVisibility,
  type UserPrincipal,
  type UserRole,
} from '../auth/types';
