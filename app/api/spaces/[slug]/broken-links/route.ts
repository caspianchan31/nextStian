import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireAuthenticated } from '@/lib/auth/principal';
import { listBrokenLinks } from '@/lib/docs/links';

export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' };

/** Links in the caller's readable pages of the space that lead to no page, anchor or attachment. */
export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string }> },
): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { slug } = await context.params;
    return Response.json(await listBrokenLinks(principal, slug), { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
