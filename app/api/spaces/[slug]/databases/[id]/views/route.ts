import { errorResponse, readBody } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireAuthenticated } from '@/lib/auth/principal';
import { createDatabaseView } from '@/lib/docs/database';

export const dynamic = 'force-dynamic';

/** Saves a new view `{ name, type?, config? }`. Needs edit access to the database page. */
export async function POST(
  request: Request,
  context: { params: Promise<{ slug: string; id: string }> },
): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { slug, id } = await context.params;
    const body = await readBody(request);
    const view = await createDatabaseView(principal, slug, id, {
      name: body.name,
      type: body.type,
      config: body.config,
    });
    return Response.json(view, {
      status: 201,
      headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' },
    });
  } catch (error) {
    return errorResponse(error);
  }
}