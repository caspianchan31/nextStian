import {
  assertContentLengthWithin,
  MAX_ASSET_BYTES,
  MAX_MULTIPART_OVERHEAD_BYTES,
  payloadTooLargeError,
  readBoundedRequestBytes,
} from '@/lib/assets/magic';
import { consumeAssetUploadToken, precheckAssetUploadToken } from '@/lib/assets/service';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { DocsError } from '@/lib/errors';

export const dynamic = 'force-dynamic';

type UploadTokenRouteContext = {
  params: Promise<{ token: string }>;
};

async function extractUploadBytes(
  request: Request,
  allowMultipart: boolean,
  maxBytes: number,
): Promise<Uint8Array> {
  const effectiveMaxBytes = Math.min(maxBytes, MAX_ASSET_BYTES);
  const effectiveMultipartMaxBytes = effectiveMaxBytes + MAX_MULTIPART_OVERHEAD_BYTES;
  const contentType = request.headers.get('content-type') ?? '';
  const isMultipart = contentType.toLowerCase().includes('multipart/form-data');

  if (isMultipart && allowMultipart) {
    assertContentLengthWithin(request.headers, effectiveMultipartMaxBytes, effectiveMaxBytes);
    const rawBody = await readBoundedRequestBytes(
      request,
      effectiveMultipartMaxBytes,
      effectiveMaxBytes,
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
    if (fileEntry.size > effectiveMaxBytes) {
      throw payloadTooLargeError(effectiveMaxBytes);
    }

    const bytes = new Uint8Array(await fileEntry.arrayBuffer());
    if (bytes.byteLength > effectiveMaxBytes) {
      throw payloadTooLargeError(effectiveMaxBytes);
    }
    return bytes;
  }

  assertContentLengthWithin(request.headers, effectiveMaxBytes, effectiveMaxBytes);
  return readBoundedRequestBytes(request, effectiveMaxBytes, effectiveMaxBytes);
}

async function handleTokenUpload(
  request: Request,
  context: UploadTokenRouteContext,
  allowMultipart: boolean,
): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const { token } = await context.params;
    // Validate token existence/unused/unexpired BEFORE reading or buffering any request body bytes.
    const { maxBytes } = await precheckAssetUploadToken(token);
    const bytes = await extractUploadBytes(request, allowMultipart, maxBytes);
    const result = await consumeAssetUploadToken(token, bytes);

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

export async function PUT(request: Request, context: UploadTokenRouteContext): Promise<Response> {
  return handleTokenUpload(request, context, false);
}

export async function POST(request: Request, context: UploadTokenRouteContext): Promise<Response> {
  return handleTokenUpload(request, context, true);
}
