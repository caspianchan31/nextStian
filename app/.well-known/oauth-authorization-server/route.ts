import { OAUTH_SCOPES } from '@/lib/auth/oauth';
import { DEVICE_GRANT_TYPE } from '@/lib/auth/oauth-device';
import { resolveConfiguredOrigin, resolveRequestOrigin } from '@/lib/auth/network';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(request: Request) {
  const origin = resolveConfiguredOrigin() ?? resolveRequestOrigin(request.headers, request.url) ?? new URL(request.url).origin;
  return Response.json(
    {
      issuer: origin,
      authorization_endpoint: `${origin}/api/oauth/authorize`,
      token_endpoint: `${origin}/api/oauth/token`,
      registration_endpoint: `${origin}/api/oauth/register`,
      device_authorization_endpoint: `${origin}/api/oauth/device_authorization`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token', DEVICE_GRANT_TYPE],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      scopes_supported: [...OAUTH_SCOPES],
    },
    { headers: { 'Cache-Control': 'public, max-age=300' } },
  );
}
