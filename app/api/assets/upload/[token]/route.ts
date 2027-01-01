import { assertContentLengthWithin } from '@/lib/assets/magic';
import { consumeAssetUploadTokenStream, precheckAssetUploadToken } from '@/lib/assets/service';
import {
  declaredContentLength,
  multipartBodyLimit,
  requestBodyStream,
  streamMultipartFile,
} from '@/lib/assets/upload-stream';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';

export const dynamic = 'force-dynamic';

type UploadTokenRouteContext = {
  params: Promise<{ token: string }>;
};

async function handleTokenUpload(
  request: Request,
  context: UploadTokenRouteContext,
  allowMultipart: boolean,
): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const { token } = await context.params;
    // Validate token existence/unused/unexpired BEFORE reading any request body bytes.
    const { maxBytes } = await precheckAssetUploadToken(token);
    const contentType = request.headers.get('content-type') ?? '';
    const isMultipart = contentType.toLowerCase().includes('multipart/form-data');

    let result;
    if (isMultipart && allowMultipart) {
      assertContentLengthWithin(request.headers, multipartBodyLimit(maxBytes), maxBytes);
      ({ result } = await streamMultipartFile(request, maxBytes, (file) => consumeAssetUploadTokenStream(token, file)));
    } else {
      assertContentLengthWithin(request.headers, maxBytes, maxBytes);
      result = await consumeAssetUploadTokenStream(token, {
        filename: 'upload',
        body: requestBodyStream(request),
        declaredBytes: declaredContentLength(request.headers),
      });
    }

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