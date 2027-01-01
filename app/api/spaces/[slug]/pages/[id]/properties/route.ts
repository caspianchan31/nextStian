import { errorResponse, readBody } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireAuthenticated } from '@/lib/auth/principal';
import { updatePageProperties } from '@/lib/docs/database';

export const dynamic = 'force-dynamic';

/**
 * Changes property values of a database row `{ set?, title?, expectedVersion }`. `null` clears a
 * value. Values are checked against the database's definitions.
 */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ slug: string; id: string }> },
): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { slug, id } = await context.params;
    const body = await readBody(request);
    const result = await updatePageProperties(principal, slug, id, {
      set: body.set,
      title: body.title,
      expectedVersion: body.expectedVersion,
    });
    return Response.json(result, { headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' } });
  } catch (error) {
    return errorResponse(error);
  }
}