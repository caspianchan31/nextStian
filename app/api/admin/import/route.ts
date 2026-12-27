import { eq } from 'drizzle-orm';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireUser } from '@/lib/auth/principal';
import { canManageSpace, canReadSpaceWithRole, type UserPrincipal } from '@/lib/auth/types';
import { ensureDbReady, schema } from '@/lib/db';
import { importFromZip, type ImportMode } from '@/lib/docs/import-export';
import { DEFAULT_SPACE_SLUG, normalizeSpaceSlug } from '@/lib/docs/paths';
import { getPrincipalMemberRole, NOT_FOUND_MESSAGE } from '@/lib/docs/service';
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

function parseConfirmFlag(raw: unknown): boolean {
  if (raw === true) return true;
  if (typeof raw === 'string') {
    return raw.trim().toLowerCase() === 'true';
  }
  return false;
}

async function authorizeImportSpace(user: UserPrincipal, rawSpace: string) {
  const spaceSlug = normalizeSpaceSlug(rawSpace);
  const db = await ensureDbReady();
  const [space] = await db
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.slug, spaceSlug))
    .limit(1);
  const memberRole = space ? await getPrincipalMemberRole(db, user, space.id) : null;
  if (!space || !canReadSpaceWithRole(user, space, memberRole)) {
    throw new DocsError('not_found', NOT_FOUND_MESSAGE);
  }
  if (!canManageSpace(user, memberRole)) {
    throw new DocsError('forbidden', 'Space administrator permission required for import', {
      requiredScope: 'admin',
    });
  }
  return space;
}

export async function POST(request: Request): Promise<Response> {
  try {
    // Excluded from proxy.ts matcher so >10 MiB ZIP uploads are never truncated;
    // enforce Host allowlist, same-origin checks, user auth, and target-space admin auth
    // BEFORE reading potentially large (up to 25 MiB) request bodies.
    assertTrustedRequest(request.headers);
    const user = await requireUser(request);

    const url = new URL(request.url);
    const rawQuerySpace = url.searchParams.get('space')?.trim();
    const hasQuerySpace = Boolean(rawQuerySpace);

    const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
    const isMultipart = contentType.includes('multipart/form-data');
    const isRawZip =
      contentType.includes('application/zip') ||
      contentType.includes('application/x-zip-compressed') ||
      contentType.includes('application/octet-stream');

    let space = hasQuerySpace
      ? await authorizeImportSpace(user, rawQuerySpace!)
      : !isMultipart
        ? await authorizeImportSpace(user, DEFAULT_SPACE_SLUG)
        : null;

    const declaredLength = Number(request.headers.get('content-length') ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_BYTES) {
      throw new DocsError('bad_request', 'Upload exceeds the 25 MiB size limit');
    }

    let zipBytes: Uint8Array;
    let mode: ImportMode;
    let confirmReplace = false;

    if (isMultipart) {
      const form = await request.formData();
      const rawSpace = form.get('space');
      const trimmedFormSpace =
        typeof rawSpace === 'string' && rawSpace.trim() ? rawSpace.trim() : undefined;

      if (hasQuerySpace && space) {
        if (trimmedFormSpace !== undefined) {
          const formSpaceSlug = normalizeSpaceSlug(trimmedFormSpace);
          if (formSpaceSlug !== space.slug) {
            throw new DocsError(
              'bad_request',
              `Conflicting target space: query specifies "${space.slug}" while form field specifies "${formSpaceSlug}"`,
            );
          }
        }
      } else {
        space = await authorizeImportSpace(user, trimmedFormSpace ?? DEFAULT_SPACE_SLUG);
      }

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

      const rawMode = form.get('mode');
      mode = parseMode(typeof rawMode === 'string' ? rawMode : undefined);
      confirmReplace = parseConfirmFlag(form.get('confirmReplace'));
      zipBytes = new Uint8Array(await fileEntry.arrayBuffer());
    } else if (isRawZip) {
      mode = parseMode(url.searchParams.get('mode'));
      confirmReplace = parseConfirmFlag(url.searchParams.get('confirmReplace'));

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

    if (!space) {
      throw new DocsError('not_found', NOT_FOUND_MESSAGE);
    }

    if (mode === 'replace' && !confirmReplace) {
      throw new DocsError(
        'bad_request',
        'Replace mode requires explicit confirmation (confirmReplace=true)',
      );
    }

    const result = await importFromZip(zipBytes, {
      spaceSlug: space.slug,
      mode,
      confirmReplace,
      principal: user,
      actor: user.actor,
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
          headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' },
        },
      );
    }

    return Response.json(result, {
      status: 200,
      headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' },
    });
  } catch (error) {
    if (error instanceof DocsError && error.code === 'invalid_content') {
      return Response.json(error.toJSON(), {
        status: 400,
        headers: { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Cookie' },
      });
    }
    const response = errorResponse(error);
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  }
}
