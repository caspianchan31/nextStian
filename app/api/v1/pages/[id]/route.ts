import { errorResponse, int, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, requireAuthenticated, resolvePrincipal } from '@/lib/auth/principal';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';
import { deleteDoc, readDoc, replaceDoc, summaries } from '@/lib/docs/service';
import { DocsError } from '@/lib/errors';

export const dynamic = 'force-dynamic';

type PageRouteContext = { params: Promise<{ id: string }> };

async function resolvePagePath(principal: Awaited<ReturnType<typeof resolvePrincipal>>, id: string, space: string) {
  const page = (await summaries(principal, '', space)).find((item) => item.docId === id);
  if (!page) throw new DocsError('not_found', 'Document or space not found');
  return page.path;
}

export async function GET(request: Request, context: PageRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { id } = await context.params;
    const space = new URL(request.url).searchParams.get('space')?.trim() || DEFAULT_SPACE_SLUG;
    const path = await resolvePagePath(principal, id, space);
    const page = await readDoc(principal, path, space);
    return Response.json(
      { apiVersion: '1', page },
      { headers: { 'Cache-Control': cacheControlFor(principal), Vary: 'Authorization, Cookie' } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: Request, context: PageRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { id } = await context.params;
    const body = await readBody(request);
    const space = typeof body.space === 'string' && body.space.trim() ? str(body, 'space').trim() : DEFAULT_SPACE_SLUG;
    const path = await resolvePagePath(principal, id, space);
    const result = await replaceDoc(principal, {
      path,
      space,
      content: str(body, 'content'),
      expectedVersion: int(body, 'expectedVersion'),
      summary: typeof body.summary === 'string' ? body.summary : 'API v1 page update',
    });
    return Response.json({ apiVersion: '1', ...result }, {
      headers: { 'Cache-Control': cacheControlFor(principal), Vary: 'Authorization, Cookie' },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request, context: PageRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const { id } = await context.params;
    const params = new URL(request.url).searchParams;
    const space = params.get('space')?.trim() || DEFAULT_SPACE_SLUG;
    const path = await resolvePagePath(principal, id, space);
    const expectedVersion = params.get('expectedVersion');
    const result = await deleteDoc(principal, {
      path,
      space,
      expectedVersion: expectedVersion === null ? undefined : Number(expectedVersion),
    });
    return Response.json({ apiVersion: '1', ...result }, {
      headers: { 'Cache-Control': cacheControlFor(principal), Vary: 'Authorization, Cookie' },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

