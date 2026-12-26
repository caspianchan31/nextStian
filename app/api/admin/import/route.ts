import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireAdmin } from '@/lib/auth/principal';
import { importFromZip, type ImportMode } from '@/lib/docs/import-export';
import { DEFAULT_SPACE_SLUG, normalizeSpaceSlug } from '@/lib/docs/paths';
import { DocsError } from '@/lib/errors';

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB

function parseMode(raw: string | null | undefined): ImportMode {
  const value = raw?.trim() || 'merge';
  if (value !== 'merge' && value !== 'replace' && value !== 'skip-existing') {
    throw new DocsError(
      'bad_request',
      `Invalid mode "${value}": expected "merge", "replace", or "skip-existing"`,
    );
  }
  return value;
}

export async function POST(request: Request): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const admin = await requireAdmin(request);

    const declaredLength = Number(request.headers.get('content-length') ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES) {
      throw new DocsError('bad_request', 'Upload exceeds the 25 MiB size limit');
    }

    const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
    const url = new URL(request.url);

    let zipBytes: Uint8Array;
    let spaceSlug: string;
    let mode: ImportMode;

    if (contentType.includes('multipart/form-data')) {
      const form = await request.formData();
      const fileEntry = form.get('file');
      if (!(fileEntry instanceof Blob)) {
        throw new DocsError('bad_request', 'Form field "file" with a ZIP archive is required');
      }
      if (fileEntry.size === 0) {
        throw new DocsError('bad_request', 'Uploaded ZIP file is empty');
      }
      if (fileEntry.size > MAX_UPLOAD_BYTES) {
        throw new DocsError('bad_request', 'Uploaded ZIP file exceeds the 25 MiB size limit');
      }

      const rawSpace = form.get('space');
      const rawMode = form.get('mode');
      spaceSlug = normalizeSpaceSlug(
        typeof rawSpace === 'string' && rawSpace.trim() ? rawSpace : DEFAULT_SPACE_SLUG,
      );
      mode = parseMode(typeof rawMode === 'string' ? rawMode : undefined);
      zipBytes = new Uint8Array(await fileEntry.arrayBuffer());
    } else if (
      contentType.includes('application/zip') ||
      contentType.includes('application/x-zip-compressed') ||
      contentType.includes('application/octet-stream')
    ) {
      const rawSpace = url.searchParams.get('space')?.trim() || DEFAULT_SPACE_SLUG;
      spaceSlug = normalizeSpaceSlug(rawSpace);
      mode = parseMode(url.searchParams.get('mode'));

      const buffer = await request.arrayBuffer();
      if (buffer.byteLength === 0) {
        throw new DocsError('bad_request', 'Request body is empty');
      }
      if (buffer.byteLength > MAX_UPLOAD_BYTES) {
        throw new DocsError('bad_request', 'Upload exceeds the 25 MiB size limit');
      }
      zipBytes = new Uint8Array(buffer);
    } else {
      throw new DocsError(
        'bad_request',
        'Send multipart/form-data with a "file" field or raw application/zip body',
      );
    }

    const result = await importFromZip(zipBytes, {
      spaceSlug,
      mode,
      actor: admin.actor,
    });

    if (result.errors.length > 0) {
      return Response.json(
        {
          error: 'invalid_content',
          message: 'Import rejected due to validation errors',
          ...result,
        },
        {
          status: 400,
          headers: { 'Cache-Control': 'private, no-store' },
        },
      );
    }

    return Response.json(result, {
      status: 200,
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (error) {
    if (error instanceof DocsError && error.code === 'invalid_content') {
      return Response.json(error.toJSON(), {
        status: 400,
        headers: { 'Cache-Control': 'private, no-store' },
      });
    }
    return errorResponse(error);
  }
}
