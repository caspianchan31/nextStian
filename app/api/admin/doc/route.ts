import { errorResponse, int, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, requireAuthenticated } from '@/lib/auth/principal';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';
import { listDeleted, readDoc, replaceDoc, summaries } from '@/lib/docs/service';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const params = new URL(request.url).searchParams;
    const path = params.get('path');
    const spaceSlug = params.get('space')?.trim() || DEFAULT_SPACE_SLUG;
    const data = path
      ? await readDoc(principal, path)
      : {
          docs: await summaries(principal, '', spaceSlug),
          deleted: await listDeleted(principal, spaceSlug),
        };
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

export async function PUT(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const body = await readBody(request);
    const summary = typeof body.summary === 'string' && body.summary.trim() ? body.summary : 'Web 在线编辑保存';
    const result = await replaceDoc(principal, {
      path: str(body, 'path'),
      content: str(body, 'content'),
      expectedVersion: int(body, 'expectedVersion'),
      summary,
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
