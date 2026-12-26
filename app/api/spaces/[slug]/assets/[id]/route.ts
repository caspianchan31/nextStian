import { contentDispositionFilename } from '@/lib/assets/magic';
import { deleteAsset, getAssetContent } from '@/lib/assets/service';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';

export const dynamic = 'force-dynamic';

type SingleAssetRouteContext = {
  params: Promise<{ slug: string; id: string }>;
};

export async function GET(request: Request, context: SingleAssetRouteContext): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug, id } = await context.params;
    const { asset, visibility, bytes } = await getAssetContent(principal, slug, id);

    const hasAuthHeader = request.headers.get('authorization') !== null;
    const isAnonymousPublic =
      visibility === 'public' && principal.kind === 'anonymous' && !hasAuthHeader;
    const cacheControl = isAnonymousPublic
      ? 'public, max-age=31536000, immutable'
      : 'private, no-store';

    const safeName = contentDispositionFilename(asset.filename);
    const headers = new Headers({
      'Content-Type': asset.mimeType,
      'Content-Length': String(bytes.byteLength),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': `inline; filename="${safeName}"`,
      'Cache-Control': cacheControl,
      Vary: 'Authorization, Cookie',
    });

    return new Response(Buffer.from(bytes), {
      status: 200,
      headers,
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(
  request: Request,
  context: SingleAssetRouteContext,
): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug, id } = await context.params;
    const result = await deleteAsset(principal, slug, id);

    return Response.json(result, {
      status: 200,
      headers: {
        'Cache-Control': 'private, no-store',
        Vary: 'Authorization, Cookie',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
