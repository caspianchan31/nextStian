import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireAuthenticated } from '@/lib/auth/principal';
import { restoreTrashItem } from '@/lib/docs/trash';

export const dynamic = 'force-dynamic';

/** Restores a deleted page at its old path. Same permission as undoing a deletion in the editor. */
export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string; id: string }> },
): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { slug, id } = await context.params;
    return Response.json(await restoreTrashItem(principal, slug, id), {
      headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
