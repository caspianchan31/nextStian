import { createMcpHandler } from '@modelcontextprotocol/server';
import { verifyToken } from '@/lib/auth/keys';
import { assertTrustedRequest } from '@/lib/auth/network';
import type { Principal } from '@/lib/auth/types';
import { countToolCall } from '@/lib/docs/revisions';
import { DocsError } from '@/lib/errors';
import { createDocsMcpServer } from '@/lib/mcp/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 1024 * 1024;

const handler = createMcpHandler(
  (context) => createDocsMcpServer(context.authInfo!.extra!.principal as Principal),
  {
    legacy: 'stateless',
    maxRequestBodySize: MAX_BODY_BYTES,
  },
);

async function isToolCallRequest(request: Request): Promise<boolean> {
  if (request.method !== 'POST') return false;
  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) > MAX_BODY_BYTES) {
    return false;
  }
  try {
    const raw = await request.clone().text();
    if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) return false;
    const body = JSON.parse(raw) as { method?: unknown };
    return body?.method === 'tools/call';
  } catch {
    return false;
  }
}

async function handle(request: Request) {
  try {
    assertTrustedRequest(request.headers);
  } catch (error) {
    return Response.json((error as DocsError).toJSON(), { status: 403 });
  }

  const token = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  const principal = token ? await verifyToken(token) : null;
  if (!token || !principal) {
    return Response.json(
      { error: 'unauthorized', message: 'Send "Authorization: Bearer sk_doc_..." with a live API key' },
      {
        status: 401,
        headers: {
          'WWW-Authenticate': 'Bearer realm="nextstian"',
          'Cache-Control': 'private, no-store',
        },
      },
    );
  }

  if (await isToolCallRequest(request)) {
    await countToolCall();
  }

  const clientId =
    principal.actor.type === 'api_key'
      ? principal.actor.keyId
      : 'keyId' in principal && typeof principal.keyId === 'string'
        ? principal.keyId
        : 'api_key';

  return handler.fetch(request, {
    authInfo: {
      token,
      clientId,
      scopes: [...principal.scopes],
      extra: { principal },
    },
  });
}

export { handle as GET, handle as POST, handle as DELETE };
