import { copySetCookieHeaders, getAuth } from '@/lib/auth/better-auth';
import { errorResponse, readBody, str } from '@/lib/auth/guard';
import {
  acceptInvitation,
  inspectInvitation,
  invitationTokenDigest,
} from '@/lib/auth/invitations';
import { assertTrustedRequest } from '@/lib/auth/network';
import {
  checkRateLimit,
  clearRateLimitFailure,
  rateLimitResponse,
  recordRateLimitFailure,
} from '@/lib/auth/rate-limit';
import { DocsError } from '@/lib/errors';

/**
 * GET /api/auth/invite is intentionally disabled (405) so raw invitation tokens
 * are never placed in URL query strings where they would leak into proxy access logs.
 * Clients must use POST /api/auth/invite with `{ action: "verify", token }`.
 */
export async function GET() {
  return Response.json(
    {
      error: 'method_not_allowed',
      message: 'Use POST /api/auth/invite with a JSON body to verify or accept an invitation.',
    },
    {
      status: 405,
      headers: {
        Allow: 'POST',
        'Cache-Control': 'private, no-store',
      },
    },
  );
}

export async function POST(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const body = await readBody(request);
    const token = str(body, 'token');
    const action = body.action === undefined ? 'accept' : str(body, 'action');
    const targetKey = token.trim() ? invitationTokenDigest(token.trim()) : 'empty';

    if (action === 'verify') {
      const limit = checkRateLimit({
        scope: 'invite_verify',
        headers: request.headers,
        targetKey,
      });
      if (!limit.allowed) {
        return rateLimitResponse(limit.retryAfter);
      }

      if (!token.trim()) {
        recordRateLimitFailure({
          scope: 'invite_verify',
          headers: request.headers,
          targetKey,
        });
        throw new DocsError('bad_request', 'Missing invitation token');
      }
      const info = await inspectInvitation(token);
      if (!info.valid) {
        recordRateLimitFailure({
          scope: 'invite_verify',
          headers: request.headers,
          targetKey,
        });
      }
      return Response.json(info, { headers: { 'Cache-Control': 'private, no-store' } });
    }

    if (action !== 'accept') {
      throw new DocsError('bad_request', 'Action must be "verify" or "accept"');
    }

    const limit = checkRateLimit({
      scope: 'invite_accept',
      headers: request.headers,
      targetKey,
    });
    if (!limit.allowed) {
      return rateLimitResponse(limit.retryAfter);
    }

    let createdUser;
    let password: string;
    try {
      const email = str(body, 'email');
      const name = str(body, 'name');
      password = str(body, 'password');

      createdUser = await acceptInvitation({
        token,
        email,
        name,
        password,
      });
    } catch (acceptError) {
      recordRateLimitFailure({
        scope: 'invite_accept',
        headers: request.headers,
        targetKey,
      });
      throw acceptError;
    }

    clearRateLimitFailure({
      scope: 'invite_accept',
      headers: request.headers,
      targetKey,
    });

    const auth = await getAuth(request);
    const signInResponse = await auth.api.signInEmail({
      body: { email: createdUser.email, password },
      headers: request.headers,
      asResponse: true,
    });

    const headers = new Headers({ 'Cache-Control': 'private, no-store' });
    copySetCookieHeaders(signInResponse.headers, headers);

    return Response.json(
      {
        ok: true,
        user: {
          id: createdUser.userId,
          email: createdUser.email,
          name: createdUser.name,
          role: createdUser.role,
        },
      },
      { status: 201, headers },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
