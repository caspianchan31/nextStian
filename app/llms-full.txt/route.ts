import { sanitizeErrorForLog } from '@/lib/auth/guard';
import { cacheControlFor, resolvePrincipal } from '@/lib/auth/principal';
import { ANONYMOUS_PRINCIPAL } from '@/lib/auth/types';
import { serveLlmsText } from '@/lib/docs/source';
import { DocsError } from '@/lib/errors';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const authHeader = request.headers.get('authorization');
    const principal =
      authHeader !== null && !/^Bearer\s+\S+/i.test(authHeader.trim())
        ? ANONYMOUS_PRINCIPAL
        : await resolvePrincipal(request);
    const spaceParam = new URL(request.url).searchParams.get('space')?.trim() || undefined;
    const response = await serveLlmsText(principal, 'full', spaceParam);
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', cacheControlFor(principal));
    headers.set('Vary', 'Accept, Authorization, Cookie');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch (error) {
    if (error instanceof DocsError) {
      return new Response(error.message, {
        status: error.status,
        headers: { 'Cache-Control': 'private, no-store', Vary: 'Accept, Authorization, Cookie' },
      });
    }
    console.error('Failed to serve /llms-full.txt:', sanitizeErrorForLog(error));
    return new Response('Internal server error', {
      status: 500,
      headers: { 'Cache-Control': 'private, no-store' },
    });
  }
}
