import {
  assertContentLengthWithin,
  MAX_ASSET_BYTES,
  MAX_MULTIPART_OVERHEAD_BYTES,
  payloadTooLargeError,
  readBoundedRequestBytes,
} from '@/lib/assets/magic';
import {
  assertCanUploadAsset,
  listAssetsWithMeta,
  redactAssetForAnonymous,
  uploadAsset,
} from '@/lib/assets/service';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';
import { DocsError } from '@/lib/errors';

export const dynamic = 'force-dynamic';

const MAX_MULTIPART_BODY_BYTES = MAX_ASSET_BYTES + MAX_MULTIPART_OVERHEAD_BYTES;

type AssetsRouteContext = {
  params: Promise<{ slug: string }>;
};

export async function GET(request: Request, context: AssetsRouteContext): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug } = await context.params;
    const documentId = new URL(request.url).searchParams.get('documentId')?.trim() || undefined;
    const { assets, visibility } = await listAssetsWithMeta(principal, slug, { documentId });
    const safeAssets =
      principal.kind === 'anonymous' ? assets.map(redactAssetForAnonymous) : assets;

    const hasAuthHeader = request.headers.get('authorization') !== null;
    const cacheControl =
      hasAuthHeader || principal.kind !== 'anonymous' || visibility !== 'public'
        ? 'private, no-store'
        : 'no-store';

    return Response.json(
      { assets: safeAssets },
      {
        status: 200,
        headers: {
          'Cache-Control': cacheControl,
          Vary: 'Authorization, Cookie',
        },
      },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request, context: AssetsRouteContext): Promise<Response> {
  try {
    // Route is excluded from proxy.ts so 10 MiB uploads are not truncated;
    // enforce Host/Origin checks, auth, space read/write RBAC, and Content-Length BEFORE parsing formData.
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug } = await context.params;
    const requestedDocumentId = new URL(request.url).searchParams.get('documentId')?.trim() || undefined;

    await assertCanUploadAsset(principal, slug, requestedDocumentId);
    assertContentLengthWithin(request.headers, MAX_MULTIPART_BODY_BYTES, MAX_ASSET_BYTES);

    const contentType = request.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      throw new DocsError('bad_request', 'Send multipart/form-data with a "file" field');
    }

    // Stream-cap raw multipart body so chunked uploads without Content-Length cannot buffer unbounded memory.
    const rawBody = await readBoundedRequestBytes(
      request,
      MAX_MULTIPART_BODY_BYTES,
      MAX_ASSET_BYTES,
    );
    const form = await new Response(Buffer.from(rawBody), {
      headers: { 'content-type': contentType },
    }).formData();

    const fileEntry = form.get('file');
    if (!(fileEntry instanceof Blob)) {
      throw new DocsError('bad_request', 'Form field "file" is required');
    }
    if (fileEntry.size === 0) {
      throw new DocsError('bad_request', 'Uploaded file is empty');
    }
    if (fileEntry.size > MAX_ASSET_BYTES) {
      throw payloadTooLargeError(MAX_ASSET_BYTES);
    }

    const bytes = new Uint8Array(await fileEntry.arrayBuffer());
    if (bytes.byteLength > MAX_ASSET_BYTES) {
      throw payloadTooLargeError(MAX_ASSET_BYTES);
    }

    const filename =
      fileEntry instanceof File && fileEntry.name.trim().length > 0 ? fileEntry.name : 'upload';
    const rawAlt = form.get('alt');
    const alt = typeof rawAlt === 'string' && rawAlt.trim().length > 0 ? rawAlt : undefined;
    const rawDocumentId = form.get('documentId');
    const documentId = typeof rawDocumentId === 'string' && rawDocumentId.trim().length > 0
      ? rawDocumentId.trim()
      : requestedDocumentId;

    const result = await uploadAsset(principal, slug, { filename, bytes, alt, documentId });
    return Response.json(result, {
      status: 201,
      headers: {
        'Cache-Control': 'private, no-store',
        Vary: 'Authorization, Cookie',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
