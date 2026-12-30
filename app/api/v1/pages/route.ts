import { errorResponse, int, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, requireAuthenticated, resolvePrincipal } from '@/lib/auth/principal';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';
import { createDoc, summaries } from '@/lib/docs/service';

export const dynamic = 'force-dynamic';

function optionalText(body: Record<string, unknown>, key: string): string | undefined {
  if (body[key] === undefined) return undefined;
  const value = str(body, key).trim();
  return value || undefined;
}

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const params = new URL(request.url).searchParams;
    const space = params.get('space')?.trim() || DEFAULT_SPACE_SLUG;
    const folder = params.get('folder')?.trim() || '';
    const pages = await summaries(principal, folder, space);
    return Response.json(
      { apiVersion: '1', space, folder, pages },
      { headers: { 'Cache-Control': cacheControlFor(principal), Vary: 'Authorization, Cookie' } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const body = await readBody(request);
    const result = await createDoc(principal, {
      path: body.path === undefined ? undefined : str(body, 'path'),
      space: optionalText(body, 'space'),
      parentId: optionalText(body, 'parentId'),
      title: optionalText(body, 'title'),
      description: optionalText(body, 'description'),
      content: str(body, 'content'),
      viaMcp: false,
    });
    return Response.json(result, {
      status: 201,
      headers: { 'Cache-Control': cacheControlFor(principal), Vary: 'Authorization, Cookie' },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

