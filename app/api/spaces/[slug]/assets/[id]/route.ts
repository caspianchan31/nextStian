import {
  contentDispositionFilename,
  type AllowedAssetMimeType,
} from '@/lib/assets/magic';
import { deleteAsset, getAssetContent } from '@/lib/assets/service';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';

export const dynamic = 'force-dynamic';

const EXT_BY_MIME: Record<AllowedAssetMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};

/**
 * Forces the Content-Disposition filename extension to match the magic-byte-verified MIME type
 * so user-supplied extensions such as `.svg` or `.html` are never echoed back in response headers.
 */
function normalizeDispositionFilename(filename: string, mimeType: AllowedAssetMimeType): string {
  const ext = EXT_BY_MIME[mimeType] ?? 'png';
  const base = contentDispositionFilename(filename);
  const dotIdx = base.lastIndexOf('.');
  const rawStem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  const stem = rawStem
    .replace(/[. ]+$/g, '')
    .slice(0, 100 - (ext.length + 1))
    .trim();
  return `${stem || 'asset'}.${ext}`;
}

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
      ? 'public, max-age=60, must-revalidate'
      : 'private, no-store';

    const safeName = normalizeDispositionFilename(asset.filename, asset.mimeType);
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
