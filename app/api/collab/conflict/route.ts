import { assertNoNul, errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, requireAuthenticated } from '@/lib/auth/principal';
import { describeConflict } from '@/lib/collab/conflicts';
import { DocsError } from '@/lib/errors';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await requireAuthenticated(request);
    const params = new URL(request.url).searchParams;
    const documentId = params.get('documentId');
    if (!documentId) throw new DocsError('bad_request', 'Missing "documentId"');
    const report = await describeConflict(principal, {
      documentId: assertNoNul(documentId, 'documentId'),
      baseVersion: Number(params.get('baseVersion')),
    });
    return Response.json(report, {
      headers: {
        'Cache-Control': cacheControlFor(principal),
        Vary: 'Authorization, Cookie',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
