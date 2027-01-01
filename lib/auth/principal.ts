import { eq } from 'drizzle-orm';
import { headers as nextHeaders } from 'next/headers';
import { unstable_rethrow } from 'next/navigation';
import { ensureDbReady, schema } from '@/lib/db';
import { DocsError } from '../errors';
import { getAuth } from './better-auth';
import { verifyToken } from './keys';
import {
  ANONYMOUS_PRINCIPAL,
  createUserPrincipal,
  isAdminRole,
  isValidUserRole,
  type AnonymousPrincipal,
  type ApiKeyPrincipal,
  type Principal,
  type UserPrincipal,
} from './types';

/**
 * Tracks anonymous `Principal` instances created for requests that carried a
 * non-empty `Authorization` header (e.g. invalid, malformed, or revoked token)
 * so `cacheControlFor` always emits `private, no-store`.
 */
const privateAnonymousPrincipals = new WeakSet<Principal>();

export function createPrivateAnonymousPrincipal(): AnonymousPrincipal {
  const principal: AnonymousPrincipal = {
    kind: 'anonymous',
    actor: { ...ANONYMOUS_PRINCIPAL.actor },
    scopes: [...ANONYMOUS_PRINCIPAL.scopes],
    pathPrefixes: [...ANONYMOUS_PRINCIPAL.pathPrefixes],
  };
  privateAnonymousPrincipals.add(principal);
  return principal;
}

async function resolveHeaders(request?: Request | Headers): Promise<Headers> {
  if (request instanceof Request) return request.headers;
  if (request instanceof Headers) return request;
  try {
    return new Headers(await nextHeaders());
  } catch (error) {
    unstable_rethrow(error);
    return new Headers();
  }
}

function extractBearerToken(hdrs: Headers): string | null {
  const authHeader = hdrs.get('authorization');
  if (!authHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : null;
}

/**
 * Single entry point for identity resolution across ALL App Router pages,
 * API routes, MCP, search, stats, llms.txt, and export routes.
 */
export async function resolvePrincipal(request?: Request | Headers): Promise<Principal> {
  const hdrs = await resolveHeaders(request);

  // 1. Any explicit Authorization header takes precedence and NEVER falls back to cookies
  //    (even if the header is blank, malformed, revoked, or non-Bearer), and always emits
  //    `Cache-Control: private, no-store`.
  const authHeader = hdrs.get('authorization');
  if (authHeader !== null) {
    const bearer = extractBearerToken(hdrs);
    if (!bearer) {
      return createPrivateAnonymousPrincipal();
    }
    try {
      return (await verifyToken(bearer)) ?? createPrivateAnonymousPrincipal();
    } catch (error) {
      // An expired key is refused with its reason on API requests; pages and sockets just see no one.
      if (error instanceof DocsError && error.code === 'unauthorized' && !(request instanceof Request)) {
        return createPrivateAnonymousPrincipal();
      }
      throw error;
    }
  }

  // 2. Better Auth session cookie -> re-fetch live user role from DB.
  try {
    const auth = await getAuth(request ?? hdrs);
    const session = await auth.api.getSession({ headers: hdrs });
    const sessionUserId = session?.user?.id;
    if (!sessionUserId) return ANONYMOUS_PRINCIPAL;

    const db = await ensureDbReady();
    const [liveUser] = await db
      .select({
        id: schema.user.id,
        email: schema.user.email,
        name: schema.user.name,
        role: schema.user.role,
        disabledAt: schema.user.disabledAt,
      })
      .from(schema.user)
      .where(eq(schema.user.id, sessionUserId))
      .limit(1);

    if (!liveUser || liveUser.disabledAt !== null) return ANONYMOUS_PRINCIPAL;

    return createUserPrincipal({
      id: liveUser.id,
      email: liveUser.email,
      name: liveUser.name,
      role: isValidUserRole(liveUser.role) ? liveUser.role : 'member',
    });
  } catch (error) {
    unstable_rethrow(error);
    return ANONYMOUS_PRINCIPAL;
  }
}

/** Requires either a logged-in user or valid API key; throws DocsError('unauthorized') otherwise. */
export async function requireAuthenticated(
  request?: Request | Headers,
): Promise<UserPrincipal | ApiKeyPrincipal> {
  const principal = await resolvePrincipal(request);
  if (principal.kind === 'anonymous') {
    throw new DocsError('unauthorized', 'Authentication required');
  }
  return principal;
}

/** Requires a logged-in web user session; throws DocsError('unauthorized') otherwise. */
export async function requireUser(request?: Request | Headers): Promise<UserPrincipal> {
  const principal = await resolvePrincipal(request);
  if (principal.kind !== 'user') {
    throw new DocsError('unauthorized', 'Sign in with your account first');
  }
  return principal;
}

/** Requires a logged-in `owner` or `admin` user; throws DocsError('unauthorized' | 'forbidden'). */
export async function requireAdmin(request?: Request | Headers): Promise<UserPrincipal> {
  const user = await requireUser(request);
  if (!isAdminRole(user.role)) {
    throw new DocsError('forbidden', 'Administrator permission required');
  }
  return user;
}

/**
 * Returns `private, no-store` when principal is authenticated OR carried a non-empty
 * Authorization header (even if invalid/revoked), else `no-store`.
 */
export function cacheControlFor(principal: Principal): string {
  if (principal.kind !== 'anonymous' || privateAnonymousPrincipals.has(principal)) {
    return 'private, no-store';
  }
  return 'no-store';
}
