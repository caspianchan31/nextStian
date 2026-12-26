import { errorResponse, int, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, requireAdmin, requireAuthenticated } from '@/lib/auth/principal';
import { getRevision, listRevisions, restoreRevision } from '@/lib/docs/service';
import { DocsError } from '@/lib/errors';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const params = new URL(request.url).searchParams;
    const path = params.get('path');
    if (!path) throw new DocsError('bad_request', 'Missing "path"');
    const version = params.get('version');
    const data = version
      ? await getRevision(principal, path, Number(version))
      : await listRevisions(principal, path);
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
    const principal = await requireAdmin(request);
    const body = await readBody(request);
    const result = await restoreRevision(principal, {
      path: str(body, 'path'),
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
