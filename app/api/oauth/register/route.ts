import { registerOAuthClient } from '@/lib/auth/oauth';
import { capUnusedOAuthClients, pruneUnusedOAuthClientsIfDue } from '@/lib/auth/oauth-admin';
import { sanitizeErrorForLog } from '@/lib/auth/guard';
import { rateLimitResponse, reserveOAuthRegistration } from '@/lib/auth/rate-limit';
import { DocsError } from '@/lib/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_BODY_BYTES = 32 * 1024;

function metadataError(description: string): Response {
  return Response.json(
    { error: 'invalid_client_metadata', error_description: description },
    { status: 400, headers: { 'Cache-Control': 'no-store' } },
  );
}

async function readMetadata(request: Request): Promise<Record<string, unknown>> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new DocsError('bad_request', 'Client metadata is too large');
    chunks.push(chunk);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new DocsError('bad_request', 'Client metadata is not valid JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new DocsError('bad_request', 'Client metadata must be a JSON object');
  }
  return body as Record<string, unknown>;
}

export async function POST(request: Request) {
  try {
    const limit = reserveOAuthRegistration(request.headers);
    if (!limit.allowed) return rateLimitResponse(limit.retryAfter);
    const body = await readMetadata(request);
    await pruneUnusedOAuthClientsIfDue()
      .then(() => capUnusedOAuthClients())
      .catch((error) => {
        console.error('[oauth] client_cleanup_failed:', sanitizeErrorForLog(error));
      });
    const result = await registerOAuthClient({
      name: typeof body.client_name === 'string' ? body.client_name : typeof body.clientName === 'string' ? body.clientName : '',
      redirectUris: body.redirect_uris ?? body.redirectUris,
      allowedScopes: body.scope ?? body.scopes,
    });
    return Response.json(
      {
        client_id: result.clientId,
        client_name: body.client_name ?? body.clientName,
        redirect_uris: result.redirectUris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: result.allowedScopes.join(' '),
        client_id_issued_at: Math.floor(Date.now() / 1000),
      },
      { status: 201, headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    if (error instanceof DocsError) return metadataError(error.message);
    console.error('[oauth] client_registration_failed:', sanitizeErrorForLog(error));
    return Response.json(
      { error: 'server_error', error_description: 'Client registration failed' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
