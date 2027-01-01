import { errorResponse, readBody } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireAuthenticated } from '@/lib/auth/principal';
import { moveDatabaseRow } from '@/lib/docs/database';

export const dynamic = 'force-dynamic';

/**
 * Saves a card's place in a board view `{ docId, order }`, where `order` is the card's column
 * after the move. Needs edit access to the database page.
 */
export async function PUT(
  request: Request,
  context: { params: Promise<{ slug: string; id: string; viewId: string }> },
): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { slug, id, viewId } = await context.params;
    const body = await readBody(request);
    const result = await moveDatabaseRow(principal, slug, id, viewId, { docId: body.docId, order: body.order });
    return Response.json(result, { headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' } });
  } catch (error) {
    return errorResponse(error);
  }
}
