import { OAuthError, redeemAuthorizationCode, refreshOAuthToken } from '@/lib/auth/oauth';
import { DEVICE_GRANT_TYPE, isKnownDeviceCode, redeemDeviceCode, UnknownDeviceCodeError } from '@/lib/auth/oauth-device';
import { sanitizeErrorForLog } from '@/lib/auth/guard';
import { checkRateLimit, recordRateLimitFailure } from '@/lib/auth/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SECRET_FIELDS = ['code', 'code_verifier', 'client_secret', 'refresh_token', 'device_code'];

/**
 * Only polls with unknown device codes count toward the limit, so a flood of them cannot slow down
 * agents waiting on real codes. Those are paced per code by `slow_down` instead.
 */
async function redeemDevicePoll(request: Request, input: { deviceCode: string; clientId: string }) {
  const limit = { scope: 'device_poll' as const, headers: request.headers };
  if (!checkRateLimit(limit).allowed && !(await isKnownDeviceCode(input))) {
    throw new OAuthError('slow_down', 'Too many polls, wait longer between them');
  }
  try {
    return await redeemDeviceCode(input);
  } catch (error) {
    if (error instanceof UnknownDeviceCodeError) recordRateLimitFailure(limit);
    throw error;
  }
}

function errorResponse(error: unknown, secrets: string[]): Response {
  const headers = { 'Cache-Control': 'no-store' };
  if (error instanceof OAuthError) {
    return Response.json({ error: error.oauthCode, error_description: error.message }, { status: error.oauthCode === 'invalid_client' ? 401 : 400, headers });
  }
  console.error('[oauth] token_request_failed:', sanitizeErrorForLog(error, secrets));
  return Response.json({ error: 'server_error', error_description: 'Token request failed' }, { status: 500, headers });
}

export async function POST(request: Request) {
  let secrets: string[] = [];
  try {
    const form = await request.formData().catch(() => {
      throw new OAuthError('invalid_request', 'Token request must be form encoded');
    });
    secrets = SECRET_FIELDS.map((field) => String(form.get(field) ?? ''));
    const grantType = String(form.get('grant_type') ?? '');
    const clientId = String(form.get('client_id') ?? '');
    const clientSecret = form.get('client_secret');
    const secret = typeof clientSecret === 'string' ? clientSecret : undefined;
    if (!clientId) throw new OAuthError('invalid_client', 'client_id is required');
    if (grantType === 'authorization_code') {
      const code = String(form.get('code') ?? '');
      const redirectUri = String(form.get('redirect_uri') ?? '');
      const codeVerifier = String(form.get('code_verifier') ?? '');
      if (!code || !redirectUri || !codeVerifier) throw new OAuthError('invalid_request', 'code, redirect_uri and code_verifier are required');
      return Response.json(await redeemAuthorizationCode({ code, clientId, clientSecret: secret, redirectUri, codeVerifier }), { headers: { 'Cache-Control': 'no-store' } });
    }
    if (grantType === 'refresh_token') {
      const refreshToken = String(form.get('refresh_token') ?? '');
      if (!refreshToken) throw new OAuthError('invalid_request', 'refresh_token is required');
      return Response.json(await refreshOAuthToken({ refreshToken, clientId, clientSecret: secret }), { headers: { 'Cache-Control': 'no-store' } });
    }
    if (grantType === DEVICE_GRANT_TYPE) {
      const deviceCode = String(form.get('device_code') ?? '');
      if (!deviceCode) throw new OAuthError('invalid_request', 'device_code is required');
      return Response.json(await redeemDevicePoll(request, { deviceCode, clientId }), { headers: { 'Cache-Control': 'no-store' } });
    }
    throw new OAuthError('invalid_request', 'Unsupported grant_type');
  } catch (error) {
    return errorResponse(error, secrets);
  }
}
