import { copySetCookieHeaders, getAuth, getEnabledOAuthProviders } from '@/lib/auth/better-auth';
import { errorResponse, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import {
  checkRateLimit,
  clearRateLimitFailure,
  rateLimitResponse,
  recordRateLimitFailure,
} from '@/lib/auth/rate-limit';
import { createInitialOwner, isSetupTokenConfigured, needsInitialSetup } from '@/lib/auth/setup';

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    return Response.json(
      {
        needsSetup: await needsInitialSetup(),
        setupTokenConfigured: isSetupTokenConfigured(),
        oauthProviders: getEnabledOAuthProviders(),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const limit = checkRateLimit({
      scope: 'setup',
      headers: request.headers,
      targetKey: 'global',
    });
    if (!limit.allowed) {
      return rateLimitResponse(limit.retryAfter);
    }

    const body = await readBody(request);
    const setupToken = str(body, 'setupToken');
    const email = str(body, 'email');
    const name = str(body, 'name');
    const password = str(body, 'password');

    let owner;
    try {
      owner = await createInitialOwner({
        setupToken,
        email,
        name,
        password,
        skipTokenCheck: false,
      });
    } catch (setupError) {
      recordRateLimitFailure({
        scope: 'setup',
        headers: request.headers,
        targetKey: 'global',
      });
      throw setupError;
    }

    clearRateLimitFailure({
      scope: 'setup',
      headers: request.headers,
      targetKey: 'global',
    });

    const auth = await getAuth(request);
    const signInResponse = await auth.api.signInEmail({
      body: { email: owner.email, password },
      headers: request.headers,
      asResponse: true,
    });

    const headers = new Headers({ 'Cache-Control': 'private, no-store' });
    copySetCookieHeaders(signInResponse.headers, headers);

    return Response.json(
      {
        ok: true,
        user: {
          id: owner.userId,
          email: owner.email,
          name: owner.name,
          role: owner.role,
        },
      },
      { status: 201, headers },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
