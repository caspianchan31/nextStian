import { assertContentLengthWithin, maxUploadBytes } from '@/lib/assets/magic';
import {
  assertCanUploadAsset,
  listAssetsWithMeta,
  redactAssetForAnonymous,
  uploadAssetStream,
} from '@/lib/assets/service';
import { multipartBodyLimit, streamMultipartFile } from '@/lib/assets/upload-stream';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';

export const dynamic = 'force-dynamic';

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

const nonEmpty = (value: string | undefined) => (typeof value === 'string' && value.trim().length > 0 ? value : undefined);

export async function POST(request: Request, context: AssetsRouteContext): Promise<Response> {
  try {
    // Route is excluded from proxy.ts so large uploads stream straight to this handler;
    // enforce Host/Origin checks, auth, space read/write RBAC, and Content-Length BEFORE reading the body.
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug } = await context.params;
    const requestedDocumentId = new URL(request.url).searchParams.get('documentId')?.trim() || undefined;

    await assertCanUploadAsset(principal, slug, requestedDocumentId);
    const maxBytes = maxUploadBytes();
    assertContentLengthWithin(request.headers, multipartBodyLimit(maxBytes), maxBytes);

    // The file streams to storage as it arrives. Fields sent after it are applied before the row is saved.
    const { result } = await streamMultipartFile(request, maxBytes, (file, before, after) =>
      uploadAssetStream(principal, slug, {
        ...file,
        alt: nonEmpty(before.alt),
        documentId: nonEmpty(before.documentId)?.trim() ?? requestedDocumentId,
        lateFields: async () => {
          const fields = await after();
          return {
            alt: nonEmpty(fields.alt),
            documentId: nonEmpty(fields.documentId)?.trim() ?? requestedDocumentId,
          };
        },
      }),
    );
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