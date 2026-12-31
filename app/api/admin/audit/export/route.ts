import { auditExportResponse, exportSiteAudit } from '@/lib/audit/export';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const query = new URL(request.url).searchParams;
    const result = await exportSiteAudit(principal, { since: query.get('since'), until: query.get('until') });
    return auditExportResponse(result, query.get('format') ?? 'json', 'site');
  } catch (error) {
    return errorResponse(error);
  }
}
