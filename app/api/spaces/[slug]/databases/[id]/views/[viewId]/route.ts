import { errorResponse, readBody } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireAuthenticated } from '@/lib/auth/principal';
import { deleteDatabaseView, updateDatabaseView } from '@/lib/docs/database';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ slug: string; id: string; viewId: string }> };
const headers = { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' };

/** Renames a view or changes its configuration `{ name?, config?, expectedVersion }`. */
export async function PATCH(request: Request, context: Context): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { slug, id, viewId } = await context.params;
    const body = await readBody(request);
    const view = await updateDatabaseView(principal, slug, id, viewId, {
      name: body.name,
      config: body.config,
      expectedVersion: body.expectedVersion,
    });
    return Response.json(view, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { slug, id, viewId } = await context.params;
    return Response.json(await deleteDatabaseView(principal, slug, id, viewId), { headers });
  } catch (error) {
    return errorResponse(error);
  }
}