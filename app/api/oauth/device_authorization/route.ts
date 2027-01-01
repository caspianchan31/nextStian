import { createDeviceAuthorization } from '@/lib/auth/oauth-device';
import { OAuthError } from '@/lib/auth/oauth';
import { capUnusedOAuthClients, pruneUnusedOAuthClientsIfDue } from '@/lib/auth/oauth-admin';
import { sanitizeErrorForLog } from '@/lib/auth/guard';
import { resolveConfiguredOrigin, resolveRequestOrigin } from '@/lib/auth/network';
import { hasDistinctClientIp, rateLimitResponse, reserveDeviceAuthorization, resolveClientIp } from '@/lib/auth/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** RFC 8628 §3.1: an agent without a browser asks for a pairing code here. Each request makes a new client; `client_id` is ignored. */
export async function POST(request: Request) {
  try {
    const limit = reserveDeviceAuthorization(request.headers);
    if (!limit.allowed) return rateLimitResponse(limit.retryAfter);
    const form = await request.formData().catch(() => {
      throw new OAuthError('invalid_request', 'Device authorization request must be form encoded');
    });
    const text = (name: string) => {
      const value = form.get(name);
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    };
    const ip = resolveClientIp(request.headers);
    await pruneUnusedOAuthClientsIfDue()
      .then(() => capUnusedOAuthClients())
      .catch((error) => {
        console.error('[oauth] client_cleanup_failed:', sanitizeErrorForLog(error));
      });
    const result = await createDeviceAuthorization({
      clientName: text('client_name'),
      scope: text('scope'),
      pathPrefixes: form.getAll('path_prefix').filter((value): value is string => typeof value === 'string' && value.length > 0),
      writeMode: text('write_mode'),
      requestIp: hasDistinctClientIp(ip) ? ip : null,
    });
    const origin = resolveConfiguredOrigin() ?? resolveRequestOrigin(request.headers, request.url) ?? new URL(request.url).origin;
    const verification = `${origin}/device`;
    return Response.json(
      {
        device_code: result.deviceCode,
        user_code: result.userCode,
        verification_uri: verification,
        verification_uri_complete: `${verification}?code=${encodeURIComponent(result.userCode)}`,
        expires_in: result.expiresIn,
        interval: result.interval,
        client_id: result.clientId,
      },
      { headers: NO_STORE },
    );
  } catch (error) {
    if (error instanceof OAuthError) {
      return Response.json({ error: error.oauthCode, error_description: error.message }, { status: error.oauthCode === 'invalid_client' ? 401 : 400, headers: NO_STORE });
    }
    console.error('[oauth] device_authorization_failed:', sanitizeErrorForLog(error));
    return Response.json({ error: 'server_error', error_description: 'Device authorization failed' }, { status: 500, headers: NO_STORE });
  }
}
