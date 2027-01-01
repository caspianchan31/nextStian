import { createMcpHandler } from '@modelcontextprotocol/server';
import { API_KEY_EXPIRED_MESSAGE, verifyToken } from '@/lib/auth/keys';
import { assertTrustedRequest, resolveConfiguredOrigin, resolveRequestOrigin } from '@/lib/auth/network';
import type { Principal } from '@/lib/auth/types';
import { DocsError } from '@/lib/errors';
import { createDocsMcpServer } from '@/lib/mcp/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Allow up to 2 MiB batch_write payloads plus JSON-RPC envelope overhead (strict 2 MiB check runs in batchWriteDocs).
const MAX_BODY_BYTES = 2 * 1024 * 1024 + 256 * 1024;

const handler = createMcpHandler(
  (context) => createDocsMcpServer(context.authInfo!.extra!.principal as Principal),
  {
    legacy: 'stateless',
    maxRequestBodySize: MAX_BODY_BYTES,
  },
);

const PRIVATE_NO_STORE = 'private, no-store';

function withPrivateNoStore(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', PRIVATE_NO_STORE);
  headers.set('Vary', 'Authorization');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handle(request: Request) {
  try {
    assertTrustedRequest(request.headers);
  } catch (error) {
    if (error instanceof DocsError) {
      return Response.json(error.toJSON(), {
        status: error.status,
        headers: { 'Cache-Control': PRIVATE_NO_STORE },
      });
    }
    return Response.json(
      { error: 'forbidden', message: 'Untrusted request' },
      { status: 403, headers: { 'Cache-Control': PRIVATE_NO_STORE } },
    );
  }

  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  let principal: Awaited<ReturnType<typeof verifyToken>> = null;
  let expired = false;
  try {
    principal = token ? await verifyToken(token) : null;
  } catch (error) {
    if (!(error instanceof DocsError && error.message === API_KEY_EXPIRED_MESSAGE)) throw error;
    expired = true;
  }
  if (!token || !principal) {
    const origin = resolveConfiguredOrigin() ?? resolveRequestOrigin(request.headers, request.url) ?? new URL(request.url).origin;
    const challenge = `Bearer realm="nextstian", resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
    return Response.json(
      {
        error: 'unauthorized',
        message: expired
          ? API_KEY_EXPIRED_MESSAGE
          : 'Send a live API key or OAuth access token in the Authorization Bearer header',
      },
      {
        status: 401,
        headers: {
          'WWW-Authenticate': expired
            ? `${challenge}, error="invalid_token", error_description="${API_KEY_EXPIRED_MESSAGE}"`
            : challenge,
          'Cache-Control': PRIVATE_NO_STORE,
        },
      },
    );
  }

  // Tool, resource, and prompt call counting happens inside `lib/mcp/{server,resources,prompts}.ts`
  // per authorized target `spaceId` (including `batch_write`, `resources/*`, and `prompts/*`)
  // so private space calls never increment `space_main` and failed/multi-space calls are not miscounted.
  const clientId =
    principal.actor.type === 'api_key'
      ? principal.actor.keyId
      : 'keyId' in principal && typeof principal.keyId === 'string'
        ? principal.keyId
        : 'api_key';

  const upstream = await handler.fetch(request, {
    authInfo: {
      token,
      clientId,
      scopes: [...principal.scopes],
      extra: { principal },
    },
  });
  return withPrivateNoStore(upstream);
}

export { handle as GET, handle as POST, handle as DELETE };
