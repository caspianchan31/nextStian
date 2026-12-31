import { getAuth } from '@/lib/auth/better-auth';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { DocsError } from '@/lib/errors';

function isBlockedPublicSignUp(request: Request): boolean {
  const pathname = new URL(request.url).pathname.replace(/\/+$/, '');
  return pathname === '/api/auth/sign-up' || pathname.startsWith('/api/auth/sign-up/');
}

/**
 * The identity provider returns the browser with a top-level navigation, which browsers mark as
 * cross-site. Only that request skips the fetch-metadata check. The Host allowlist still applies,
 * and the one-time state plus its cookie tie the callback to the browser that started the login.
 */
function headersToTrust(request: Request): Headers {
  const headers = new Headers(request.headers);
  if (
    request.method === 'GET' &&
    /^\/api\/auth\/callback\/[^/]+$/.test(new URL(request.url).pathname) &&
    headers.get('sec-fetch-mode') === 'navigate' &&
    headers.get('sec-fetch-dest') === 'document'
  ) {
    headers.delete('sec-fetch-site');
  }
  return headers;
}

async function handle(request: Request): Promise<Response> {
  try {
    assertTrustedRequest(headersToTrust(request));

    if (isBlockedPublicSignUp(request)) {
      throw new DocsError(
        'forbidden',
        'Public registration is disabled. Use an invitation link or initial setup.',
      );
    }

    const auth = await getAuth(request);
    const response = await auth.handler(request);
    const headers = new Headers(response.headers);
    if (!headers.has('cache-control')) {
      headers.set('cache-control', 'private, no-store');
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
