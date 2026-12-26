import { createMcpHandler } from '@modelcontextprotocol/server';
import { assertTrustedRequest } from '@/lib/auth/network';
import { verifyToken } from '@/lib/auth/keys';
import { DocsError } from '@/lib/errors';
import { createDocsMcpServer } from '@/lib/mcp/server';
import { countToolCall } from '@/lib/docs/revisions';
import type { Principal } from '@/lib/docs/principal';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 1024 * 1024;

const handler = createMcpHandler((context) => createDocsMcpServer(context.authInfo!.extra!.principal as Principal), {
  legacy: 'stateless',
  maxRequestBodySize: MAX_BODY_BYTES,
});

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
      { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="nextstian"' } },
    );
  }
  if (request.method === 'POST' && Number(request.headers.get('content-length') ?? NaN) <= MAX_BODY_BYTES) {
    const body = await request
      .clone()
      .json()
      .catch(() => null);
    if (body?.method === 'tools/call') await countToolCall();
  }
  return handler.fetch(request, {
    authInfo: {
      token,
      clientId: principal.actor.keyId!,
      scopes: [...principal.scopes],
      extra: { principal },
    },
  });
}

export { handle as GET, handle as POST, handle as DELETE };
