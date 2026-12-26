import { copySetCookieHeaders, getAuth, getEnabledOAuthProviders } from '@/lib/auth/better-auth';
import { errorResponse, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, resolvePrincipal } from '@/lib/auth/principal';
import {
  checkRateLimit,
  clearRateLimitFailure,
  rateLimitResponse,
  recordRateLimitFailure,
} from '@/lib/auth/rate-limit';
import { isSetupTokenConfigured, needsInitialSetup, normalizeEmail } from '@/lib/auth/setup';
import { DocsError } from '@/lib/errors';

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const [needsSetup, principal] = await Promise.all([
      needsInitialSetup(),
      resolvePrincipal(request),
    ]);

    const user =
      principal.kind === 'user'
        ? {
            id: principal.userId,
            email: principal.email,
            name: principal.name,
            role: principal.role,
          }
        : null;

    return Response.json(
      {
        needsSetup,
        setupTokenConfigured: isSetupTokenConfigured(),
        oauthProviders: getEnabledOAuthProviders(),
        signedIn: user !== null,
        user,
      },
      { headers: { 'Cache-Control': cacheControlFor(principal) } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const body = await readBody(request);
    const email = normalizeEmail(str(body, 'email'));
    const password = str(body, 'password');

    const limit = checkRateLimit({
      scope: 'login',
      headers: request.headers,
      targetKey: email,
    });
    if (!limit.allowed) {
      return rateLimitResponse(limit.retryAfter);
    }

    const auth = await getAuth(request);
    let signInResponse: Response;
    try {
      signInResponse = await auth.api.signInEmail({
        body: { email, password },
        headers: request.headers,
        asResponse: true,
      });
    } catch (error) {
      const errObj = error as { statusCode?: number; status?: string | number };
      if (errObj?.statusCode === 403 || errObj?.status === 'FORBIDDEN' || errObj?.status === 403) {
        recordRateLimitFailure({ scope: 'login', headers: request.headers, targetKey: email });
        throw new DocsError('forbidden', 'Account has been disabled');
      }
      if (
        errObj?.statusCode === 429 ||
        errObj?.status === 'TOO_MANY_REQUESTS' ||
        errObj?.status === 429
      ) {
        return rateLimitResponse(60);
      }
      if (
        errObj?.statusCode === 401 ||
        errObj?.status === 'UNAUTHORIZED' ||
        errObj?.status === 401
      ) {
        recordRateLimitFailure({ scope: 'login', headers: request.headers, targetKey: email });
        throw new DocsError('unauthorized', 'Invalid email or password');
      }
      throw error;
    }

    if (!signInResponse.ok) {
      if (signInResponse.status === 403) {
        recordRateLimitFailure({ scope: 'login', headers: request.headers, targetKey: email });
        throw new DocsError('forbidden', 'Account has been disabled');
      }
      if (signInResponse.status === 429) {
        const retryHeader =
          signInResponse.headers.get('retry-after') ?? signInResponse.headers.get('x-retry-after');
        return rateLimitResponse(Number(retryHeader) || 60);
      }
      recordRateLimitFailure({ scope: 'login', headers: request.headers, targetKey: email });
      throw new DocsError('unauthorized', 'Invalid email or password');
    }

    clearRateLimitFailure({ scope: 'login', headers: request.headers, targetKey: email });

    const payload = (await signInResponse.json().catch(() => null)) as {
      user?: { id: string; email: string; name: string; role?: string };
    } | null;

    const headers = new Headers({ 'Cache-Control': 'private, no-store' });
    copySetCookieHeaders(signInResponse.headers, headers);

    return Response.json(
      {
        ok: true,
        user: payload?.user
          ? {
              id: payload.user.id,
              email: payload.user.email,
              name: payload.user.name,
              role: payload.user.role ?? 'member',
            }
          : null,
      },
      { headers },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const auth = await getAuth(request);
    const signOutResponse = await auth.api.signOut({
      headers: request.headers,
      asResponse: true,
    });

    const headers = new Headers({ 'Cache-Control': 'private, no-store' });
    copySetCookieHeaders(signOutResponse.headers, headers);

    return Response.json({ ok: true }, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
