import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, eq, inArray } from 'drizzle-orm';
import {
  assertContentLengthWithin,
  MAX_MULTIPART_OVERHEAD_BYTES,
  payloadTooLargeError,
  readBoundedRequestBytes,
} from '@/lib/assets/magic';
import { errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { requireUser } from '@/lib/auth/principal';
import {
  canManageSpace,
  canReadSpaceWithRole,
  isOwnerRole,
  type UserPrincipal,
} from '@/lib/auth/types';
import { ensureDbReady, schema } from '@/lib/db';
import { MAX_BUNDLE_ASSET_BYTES } from '@/lib/docs/bundle-assets';
import { importFromZip, importFromZipFile, type ImportMode, type ImportResult } from '@/lib/docs/import-export';
import { DEFAULT_SPACE_SLUG, normalizeSpaceSlug } from '@/lib/docs/paths';
import { getPrincipalMemberRole, NOT_FOUND_MESSAGE } from '@/lib/docs/service';
import { DocsError } from '@/lib/errors';

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB
const MAX_MULTIPART_UPLOAD_BYTES = MAX_UPLOAD_BYTES + MAX_MULTIPART_OVERHEAD_BYTES;
/** Raw ZIP bodies go to a temporary file, so they may also carry the images of an export with images. */
const MAX_RAW_UPLOAD_BYTES = MAX_UPLOAD_BYTES + MAX_BUNDLE_ASSET_BYTES;

/** Writes the request body to a private temporary file, stopping as soon as it passes `maxBytes`. */
async function spoolRequestBody(request: Request, maxBytes: number): Promise<{ dir: string; file: string; bytes: number }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'nextstian-import-'));
  const file = path.join(dir, 'upload.zip');
  let bytes = 0;
  try {
    const handle = await open(file, 'wx', 0o600);
    try {
      const reader = request.body?.getReader();
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw payloadTooLargeError(maxBytes);
        }
        for (let offset = 0; offset < value.byteLength; ) {
          offset += (await handle.write(value, offset, value.byteLength - offset)).bytesWritten;
        }
      }
    } finally {
      await handle.close();
    }
    return { dir, file, bytes };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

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

async function assertCanManageAnySpace(user: UserPrincipal): Promise<void> {
  if (isOwnerRole(user.role)) return;
  const db = await ensureDbReady();
  const [membership] = await db
    .select({ spaceId: schema.spaceMembers.spaceId })
    .from(schema.spaceMembers)
    .where(
      and(
        eq(schema.spaceMembers.userId, user.userId),
        inArray(schema.spaceMembers.role, ['owner', 'admin']),
      ),
    )
    .limit(1);
  if (!membership) {
    throw new DocsError('forbidden', 'Space administrator permission required for import', {
      requiredScope: 'admin',
    });
  }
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
    // enforce Host allowlist, same-origin checks, user auth, and space-admin pre-auth
    // BEFORE reading a single byte of potentially large (up to 25 MiB) request bodies.
    assertTrustedRequest(request.headers);
    const user = await requireUser(request);

    const url = new URL(request.url);
    const rawQuerySpace = url.searchParams.get('space')?.trim();
    const hasQuerySpace = Boolean(rawQuerySpace);

    const rawContentType = request.headers.get('content-type') ?? '';
    const contentType = rawContentType.toLowerCase();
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

    if (!hasQuerySpace && isMultipart) {
      await assertCanManageAnySpace(user);
    }

    let zipBytes: Uint8Array | null = null;
    let spooled: { dir: string; file: string; bytes: number } | null = null;
    let mode: ImportMode;
    let confirmReplace = false;

    if (isMultipart) {
      assertContentLengthWithin(request.headers, MAX_MULTIPART_UPLOAD_BYTES, MAX_UPLOAD_BYTES);
      const rawBytes = await readBoundedRequestBytes(
        request,
        MAX_MULTIPART_UPLOAD_BYTES,
        MAX_UPLOAD_BYTES,
      );

      let form: FormData;
      try {
        const syntheticReq = new Request(request.url, {
          method: 'POST',
          headers: { 'content-type': rawContentType },
          body: Buffer.from(rawBytes),
        });
        form = await syntheticReq.formData();
      } catch {
        throw new DocsError('bad_request', 'Invalid multipart/form-data payload');
      }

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
        throw payloadTooLargeError(MAX_UPLOAD_BYTES);
      }

      const rawMode = form.get('mode');
      mode = parseMode(typeof rawMode === 'string' ? rawMode : undefined);
      confirmReplace = parseConfirmFlag(form.get('confirmReplace'));
      zipBytes = new Uint8Array(await fileEntry.arrayBuffer());
    } else if (isRawZip) {
      mode = parseMode(url.searchParams.get('mode'));
      confirmReplace = parseConfirmFlag(url.searchParams.get('confirmReplace'));

      assertContentLengthWithin(request.headers, MAX_RAW_UPLOAD_BYTES, MAX_RAW_UPLOAD_BYTES);
      spooled = await spoolRequestBody(request, MAX_RAW_UPLOAD_BYTES);
      if (spooled.bytes === 0) {
        await rm(spooled.dir, { recursive: true, force: true });
        throw new DocsError('bad_request', 'Request body is empty');
      }
    } else {
      throw new DocsError(
        'bad_request',
        'Send multipart/form-data with a "file" field or raw application/zip body',
      );
    }

    let result: ImportResult;
    try {
      if (!space) {
        throw new DocsError('not_found', NOT_FOUND_MESSAGE);
      }

      if (mode === 'replace' && !confirmReplace) {
        throw new DocsError(
          'bad_request',
          'Replace mode requires explicit confirmation (confirmReplace=true)',
        );
      }

      const options = {
        spaceSlug: space.slug,
        mode,
        confirmReplace,
        principal: user,
        actor: user.actor,
      };
      result = spooled ? await importFromZipFile(spooled.file, options) : await importFromZip(zipBytes!, options);
    } finally {
      if (spooled) await rm(spooled.dir, { recursive: true, force: true });
    }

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
