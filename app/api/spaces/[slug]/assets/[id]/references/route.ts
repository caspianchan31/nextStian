import { listAssetReferences } from '@/lib/assets/references';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';

export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ slug: string; id: string }> },
): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug, id } = await context.params;
    const references = await listAssetReferences(principal, slug, id);
    return Response.json(references, {
      status: 200,
      headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
