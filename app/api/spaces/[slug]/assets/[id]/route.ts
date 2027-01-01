import {
  contentDispositionFilename,
  EXT_BY_MIME,
  type AllowedAssetMimeType,
} from '@/lib/assets/magic';
import { parseRangeHeader } from '@/lib/assets/range';
import { deleteAsset, openAssetContent } from '@/lib/assets/service';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';

export const dynamic = 'force-dynamic';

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

/**
 * Serves the asset, or one byte range of it (`Range: bytes=...`, answered with 206 or 416) so
 * video players can seek. Multiple ranges are answered with the whole file.
 */
export async function GET(request: Request, context: SingleAssetRouteContext): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug, id } = await context.params;
    const ifRange = request.headers.get('if-range');
    const rangeHeader = request.headers.get('range');
    const { asset, visibility, content } = await openAssetContent(principal, slug, id, (found) => {
      if (ifRange !== null && ifRange.trim() !== `"${found.sha256}"`) return undefined;
      const range = parseRangeHeader(rangeHeader, found.sizeBytes);
      if (range?.kind === 'unsatisfiable') return 'unsatisfiable';
      return range ? { start: range.start, end: range.end } : undefined;
    });

    const hasAuthHeader = request.headers.get('authorization') !== null;
    const isAnonymousPublic =
      visibility === 'public' && principal.kind === 'anonymous' && !hasAuthHeader;
    const cacheControl = isAnonymousPublic
      ? 'public, max-age=60, must-revalidate'
      : 'private, no-store';

    const safeName = normalizeDispositionFilename(asset.filename, asset.mimeType);
    const headers = new Headers({
      'Content-Type': asset.mimeType,
      'Accept-Ranges': 'bytes',
      ETag: `"${asset.sha256}"`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Content-Disposition': `inline; filename="${safeName}"`,
      'Cache-Control': cacheControl,
      Vary: 'Authorization, Cookie',
    });

    if (!content) {
      headers.set('Content-Range', `bytes */${asset.sizeBytes}`);
      headers.delete('Content-Type');
      headers.delete('Content-Disposition');
      return new Response(null, { status: 416, headers });
    }
    if (content.range) {
      headers.set('Content-Range', `bytes ${content.range.start}-${content.range.end}/${content.size}`);
      headers.set('Content-Length', String(content.range.end - content.range.start + 1));
      return new Response(content.body, { status: 206, headers });
    }
    headers.set('Content-Length', String(content.size));
    return new Response(content.body, { status: 200, headers });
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