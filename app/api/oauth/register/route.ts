import { registerOAuthClient } from '@/lib/auth/oauth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as Record<string, unknown>;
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
    return Response.json(
      { error: 'invalid_client_metadata', error_description: error instanceof Error ? error.message : 'Invalid client metadata' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
