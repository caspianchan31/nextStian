import { auditExportResponse, exportSpaceAudit } from '@/lib/audit/export';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';

export async function GET(request: Request, context: { params: Promise<{ slug: string }> }) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug } = await context.params;
    const query = new URL(request.url).searchParams;
    const result = await exportSpaceAudit(principal, slug, {
      since: query.get('since'),
      until: query.get('until'),
      pageId: query.get('pageId'),
    });
    return auditExportResponse(result, query.get('format') ?? 'json', slug);
  } catch (error) {
    return errorResponse(error);
  }
}
