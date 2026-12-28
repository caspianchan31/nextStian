import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, resolvePrincipal } from '@/lib/auth/principal';
import { listAuditEvents } from '@/lib/audit/service';

export const dynamic = 'force-dynamic';

type AuditRouteContext = { params: Promise<{ slug: string }> };

export async function GET(request: Request, context: AuditRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug } = await context.params;
    const params = new URL(request.url).searchParams;
    const result = await listAuditEvents(principal, slug, {
      q: params.get('q') ?? undefined,
      eventType: params.get('eventType') ?? undefined,
      before: params.get('before') ?? undefined,
      limit: params.get('limit') ? Number(params.get('limit')) : undefined,
    });
    return Response.json(result, {
      headers: {
        'Cache-Control': cacheControlFor(principal),
        Vary: 'Authorization, Cookie',
      },
    });
  } catch (error) {
    const response = errorResponse(error);
    response.headers.set('Vary', 'Authorization, Cookie');
    return response;
  }
}
