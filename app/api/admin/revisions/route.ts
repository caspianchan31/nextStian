import { assertNoNul, errorResponse, int, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, requireAuthenticated } from '@/lib/auth/principal';
import { getRevision, listRevisions, restoreRevision } from '@/lib/docs/service';
import { DocsError } from '@/lib/errors';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const params = new URL(request.url).searchParams;
    const rawPath = params.get('path');
    if (!rawPath) throw new DocsError('bad_request', 'Missing "path"');
    const path = assertNoNul(rawPath, 'path');
    const rawSpace = params.get('space')?.trim();
    const space = rawSpace ? assertNoNul(rawSpace, 'space') : undefined;
    const version = params.get('version');
    const data = version
      ? await getRevision(principal, path, Number(version), space)
      : await listRevisions(principal, path, space);
    return Response.json(data, {
      headers: {
        'Cache-Control': cacheControlFor(principal),
        Vary: 'Authorization, Cookie',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const body = await readBody(request);
    const space = body.space === undefined ? undefined : str(body, 'space').trim() || undefined;
    const result = await restoreRevision(principal, {
      path: str(body, 'path'),
      space,
      version: int(body, 'version'),
      expectedVersion: body.expectedVersion === undefined ? undefined : int(body, 'expectedVersion'),
    });
    return Response.json(result, {
      headers: {
        'Cache-Control': cacheControlFor(principal),
        Vary: 'Authorization, Cookie',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
