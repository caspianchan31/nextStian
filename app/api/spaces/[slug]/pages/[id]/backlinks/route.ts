import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireAuthenticated } from '@/lib/auth/principal';
import { listBacklinks } from '@/lib/docs/links';
import { buildSource } from '@/lib/docs/source';

export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' };

/** Pages the caller can open that link to page `id`. A page the caller cannot open has none. */
export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string; id: string }> },
): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { slug, id } = await context.params;
    const source = await buildSource(principal, slug, { withContent: false });
    return Response.json(await listBacklinks(principal, source, id), { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
