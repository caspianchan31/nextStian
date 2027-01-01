import { errorResponse, readBody } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireAuthenticated, resolvePrincipal } from '@/lib/auth/principal';
import { getDatabase, updateDatabaseDefinition } from '@/lib/docs/database';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ slug: string; id: string }> };
const headers = { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' };

/** A database page with its readable rows, shown through `?view=<id>` or its first saved view. */
export async function GET(request: Request, context: Context): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug, id } = await context.params;
    const view = new URL(request.url).searchParams.get('view')?.trim() || undefined;
    return Response.json(await getDatabase(principal, slug, id, { viewId: view }), { headers });
  } catch (error) {
    return errorResponse(error);
  }
}

/** Same as GET with an unsaved `{ view?, config }`, for a reader who sorts or filters without saving. */
export async function POST(request: Request, context: Context): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug, id } = await context.params;
    const body = await readBody(request);
    const view = typeof body.view === 'string' && body.view.trim() ? body.view.trim() : undefined;
    return Response.json(await getDatabase(principal, slug, id, { viewId: view, config: body.config }), { headers });
  } catch (error) {
    return errorResponse(error);
  }
}

/** Replaces the property definitions `{ properties, expectedVersion }`. Turns a page into a database. */
export async function PUT(request: Request, context: Context): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { slug, id } = await context.params;
    const body = await readBody(request);
    const result = await updateDatabaseDefinition(principal, slug, id, {
      properties: body.properties,
      expectedVersion: body.expectedVersion,
    });
    return Response.json(result, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}