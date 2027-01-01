import { errorResponse, readBody } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireAuthenticated } from '@/lib/auth/principal';
import { getTrashItem, purgeTrashItem } from '@/lib/docs/trash';

export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' };

type Context = { params: Promise<{ slug: string; id: string }> };

/** A deleted page with its last content, for the restore preview. */
export async function GET(request: Request, context: Context): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { slug, id } = await context.params;
    return Response.json(await getTrashItem(principal, slug, id), { headers });
  } catch (error) {
    return errorResponse(error);
  }
}

/** Deletes the page permanently. Space managers only; `{ confirmPath }` must repeat the page path. */
export async function DELETE(request: Request, context: Context): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { slug, id } = await context.params;
    const body = await readBody(request);
    const confirmPath = typeof body.confirmPath === 'string' ? body.confirmPath : undefined;
    return Response.json(await purgeTrashItem(principal, slug, id, confirmPath), { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
