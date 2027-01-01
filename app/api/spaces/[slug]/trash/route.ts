import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireAuthenticated } from '@/lib/auth/principal';
import { listTrash } from '@/lib/docs/trash';

export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' };

/** Deleted pages of the space that the caller may restore. */
export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { slug } = await context.params;
    return Response.json(await listTrash(principal, slug), { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
