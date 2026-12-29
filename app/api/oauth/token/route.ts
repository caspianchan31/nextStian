import { OAuthError, redeemAuthorizationCode, refreshOAuthToken } from '@/lib/auth/oauth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function errorResponse(error: unknown): Response {
  const code = error instanceof OAuthError ? error.oauthCode : 'invalid_grant';
  return Response.json({ error: code, error_description: error instanceof Error ? error.message : 'Token request failed' }, { status: code === 'invalid_client' ? 401 : 400, headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: Request) {
  try {
    const form = await request.formData();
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
    throw new OAuthError('invalid_request', 'Unsupported grant_type');
  } catch (error) {
    return errorResponse(error);
  }
}
