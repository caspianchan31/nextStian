import { errorResponse, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, requireAuthenticated } from '@/lib/auth/principal';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';
import { runPageAction } from '@/lib/extensions/page-actions';

export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ id: string; actionId: string }> }) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { id, actionId } = await context.params;
    const body = await readBody(request);
    const space = typeof body.space === 'string' && body.space.trim() ? str(body, 'space').trim() : DEFAULT_SPACE_SLUG;
    const result = await runPageAction(principal, id, space, actionId);
    return Response.json(
      { apiVersion: '1', actionId, result },
      { headers: { 'Cache-Control': cacheControlFor(principal), Vary: 'Authorization, Cookie' } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
