import { errorResponse } from '@/lib/auth/guard';
import { cacheControlFor, resolvePrincipal } from '@/lib/auth/principal';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';
import { getSource, searchServer } from '@/lib/docs/source';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    const principal = await resolvePrincipal(request);
    const spaceParam = new URL(request.url).searchParams.get('space')?.trim() || DEFAULT_SPACE_SLUG;
    const source = await getSource(principal, spaceParam);
    const upstream = await searchServer(source).GET(request);
    const headers = new Headers(upstream.headers);
    headers.set('Cache-Control', cacheControlFor(principal));
    headers.set('Vary', 'Authorization, Cookie');
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
