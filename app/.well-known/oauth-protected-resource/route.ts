import { OAUTH_SCOPES } from '@/lib/auth/oauth';
import { resolveConfiguredOrigin, resolveRequestOrigin } from '@/lib/auth/network';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export function GET(request: Request) {
  const origin = resolveConfiguredOrigin() ?? resolveRequestOrigin(request.headers, request.url) ?? new URL(request.url).origin;
  return Response.json(
    {
      resource: `${origin}/api/mcp`,
      authorization_servers: [origin],
      scopes_supported: OAUTH_SCOPES.filter((scope) => scope !== 'offline_access'),
      bearer_methods_supported: ['header'],
    },
    { headers: { 'Cache-Control': 'public, max-age=300' } },
  );
}
