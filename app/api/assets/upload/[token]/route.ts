import {
  MAX_ASSET_BYTES,
  MAX_MULTIPART_OVERHEAD_BYTES,
  payloadTooLargeError,
  readBoundedRequestBytes,
} from '@/lib/assets/magic';
import { consumeAssetUploadToken } from '@/lib/assets/service';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { DocsError } from '@/lib/errors';

export const dynamic = 'force-dynamic';

const MAX_MULTIPART_BODY_BYTES = MAX_ASSET_BYTES + MAX_MULTIPART_OVERHEAD_BYTES;

type UploadTokenRouteContext = {
  params: Promise<{ token: string }>;
};

async function extractUploadBytes(request: Request, allowMultipart: boolean): Promise<Uint8Array> {
  const contentType = request.headers.get('content-type') ?? '';
  const isMultipart = contentType.toLowerCase().includes('multipart/form-data');

  if (isMultipart && allowMultipart) {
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
    return bytes;
  }

  return readBoundedRequestBytes(request, MAX_ASSET_BYTES, MAX_ASSET_BYTES);
}

async function handleTokenUpload(
  request: Request,
  context: UploadTokenRouteContext,
  allowMultipart: boolean,
): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const { token } = await context.params;
    const bytes = await extractUploadBytes(request, allowMultipart);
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
