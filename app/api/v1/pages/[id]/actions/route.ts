import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, resolvePrincipal } from '@/lib/auth/principal';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';
import { listPageActions } from '@/lib/extensions/page-actions';

export const dynamic = 'force-dynamic';

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { id } = await context.params;
    const space = new URL(request.url).searchParams.get('space')?.trim() || DEFAULT_SPACE_SLUG;
    const actions = await listPageActions(principal, id, space);
    return Response.json(
      { apiVersion: '1', actions },
      { headers: { 'Cache-Control': cacheControlFor(principal), Vary: 'Authorization, Cookie' } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
