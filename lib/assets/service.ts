import { createHash, randomBytes } from 'node:crypto';
import { and, desc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { sanitizeErrorForLog } from '@/lib/auth/guard';
import {
  canManageSpace,
  canReadSpaceWithRole,
  canWriteSpaceWithRole,
  createApiKeyPrincipal,
  createUserPrincipal,
  isPathAllowedInSpace,
  isValidSpaceRole,
  isValidUserRole,
  type ActorType,
  type Principal,
  type SpaceRole,
  type SpaceVisibility,
} from '@/lib/auth/types';
import { ensureDbReady, schema, type AppDbOrTx } from '@/lib/db';
import type { AssetRow, AssetUploadTokenRow, SpaceRow } from '@/lib/db/schema';
import { SPACE_SLUG_REGEX } from '@/lib/docs/paths';
import {
  assertPageAccess,
  canReadPageChain,
  listPagePermissionsForSpace,
  type PagePermissionDocument,
} from '@/lib/docs/page-permissions';
import { DocsError } from '@/lib/errors';
import {
  ALLOWED_ASSET_MIME_TYPES,
  buildAssetMarkdownRef,
  buildAssetUrl,
  detectAssetMagic,
  isAllowedAssetMimeType,
  isVideoMimeType,
  MAX_ASSET_BYTES,
  maxBytesForMime,
  maxUploadBytes,
  maxVideoBytes,
  payloadTooLargeError,
  sanitizeAssetFilename,
  storageUnavailableError,
  tokenGoneError,
  type AllowedAssetMimeType,
  type AssetMagicMatch,
} from './magic';
import {
  getAssetStorageDriver,
  readAssetStream,
  writeAssetStream,
  type AssetByteRange,
  type AssetReadStream,
  type AssetStorageDriver,
} from './storage';
import { loadOAuthPrincipalByTokenId } from '@/lib/auth/oauth';
import {
  assertPendingQuotaTx,
  canReviewPendingAsset,
  PENDING_ASSET_MAX_BYTES,
  pendingMaxBytesFor,
  pendingMaxUploadBytes,
  pendingOwnerFor,
  submitterIdOf,
} from './pending';
import { acquireVideoUploadSlot, inFlightPendingVideos, type UploadSlot } from './upload-slots';
import { MeteredUpload, peekHead, type AssetUploadSource } from './upload-stream';

export { ALLOWED_ASSET_MIME_TYPES, MAX_ASSET_BYTES, type AllowedAssetMimeType };

export const ASSET_NOT_FOUND_MESSAGE = 'Document or space not found';
/** Days a deleted asset stays restorable before the purge job removes the stored object. */
export const ASSET_TRASH_DAYS = 30;
const DEFAULT_UPLOAD_TOKEN_TTL_SECONDS = 300;
const MIN_UPLOAD_TOKEN_TTL_SECONDS = 60;
const MAX_UPLOAD_TOKEN_TTL_SECONDS = 600;

export interface AssetItem {
  id: string;
  spaceId: string;
  spaceSlug: string;
  documentId: string | null;
  filename: string;
  mimeType: AllowedAssetMimeType;
  sizeBytes: number;
  sha256: string;
  url: string;
  markdownRef: string;
  uploadedByType: ActorType;
  uploadedById: string | null;
  uploadedByName: string;
  createdAt: string;
  /** Present on an image uploaded by a proposal-mode key: only the uploader and reviewers see it until a proposal using it is approved. */
  pendingReview?: true;
}

export interface DeletedAssetItem extends AssetItem {
  deletedAt: string;
  deletedByName: string | null;
  /** Earliest time the purge job may remove the stored object. */
  purgeAfter: string;
}

export interface IssuedUploadToken {
  uploadToken: string;
  uploadUrl: string;
  assetId: string;
  spaceSlug: string;
  documentId: string | null;
  filename: string;
  /** Largest file the link accepts, of any type. */
  maxBytes: number;
  /** Largest image the link accepts. */
  maxImageBytes: number;
  /** Largest video the link accepts. */
  maxVideoBytes: number;
  expiresAt: string;
  /** Guessed from the filename extension; the upload response has the final one. */
  markdownRef: string;
  /** The image will wait for review, see {@link AssetItem.pendingReview}. */
  pendingReview?: true;
}

export interface PrecheckedUploadToken {
  maxBytes: number;
  expiresAt: string;
}

function notFoundError(): DocsError {
  return new DocsError('not_found', ASSET_NOT_FOUND_MESSAGE);
}

/** An upload whose type is known from its first bytes, the rest still arriving. */
interface SniffedUpload {
  magic: AssetMagicMatch;
  body: AsyncIterable<Uint8Array>;
  declaredBytes?: number;
}

async function sniffUpload(source: AssetUploadSource): Promise<SniffedUpload> {
  const { head, body } = await peekHead(source.body);
  return { magic: detectAssetMagic(head), body, declaredBytes: source.declaredBytes };
}

/** Size limit for this upload: by type, and by the review limits for a proposal-mode uploader. */
function uploadLimitFor(mimeType: string, pendingOwner: string | null, tokenMaxBytes?: number): number {
  let limit = pendingOwner ? pendingMaxBytesFor(mimeType) : maxBytesForMime(mimeType);
  if (tokenMaxBytes !== undefined) limit = Math.min(limit, tokenMaxBytes);
  return limit;
}

/**
 * Writes the upload to the store while counting and hashing it. The object is removed again when
 * the upload fails part way, for example by growing past `maxBytes`.
 */
async function streamToStorage(
  driver: AssetStorageDriver,
  storageKey: string,
  upload: SniffedUpload,
  maxBytes: number,
): Promise<{ sizeBytes: number; sha256: string }> {
  if (upload.declaredBytes !== undefined && upload.declaredBytes > maxBytes) throw payloadTooLargeError(maxBytes);
  const metered = new MeteredUpload(upload.body, maxBytes);
  try {
    await writeAssetStream(driver, storageKey, metered, upload.magic.mimeType, { sizeHint: upload.declaredBytes });
  } catch (error) {
    await driver.delete(storageKey).catch(() => undefined);
    if (error instanceof DocsError) throw error;
    console.error('[assets] storage_put_failed', sanitizeErrorForLog(error));
    throw storageUnavailableError('upload');
  }
  return { sizeBytes: metered.bytes, sha256: metered.sha256 };
}

/**
 * Fails before any bytes are stored when the uploader is already at its review limit, counting its
 * other videos still streaming in. A video's slot then holds its place until the upload ends.
 */
async function precheckPendingQuota(
  db: AppDbOrTx,
  owner: string | null,
  upload: SniffedUpload,
  slot: UploadSlot | null,
): Promise<void> {
  if (!owner) return;
  const bytes = upload.declaredBytes ?? 0;
  slot?.holdPending(owner, bytes);
  const inFlight = slot ? inFlightPendingVideos(owner, slot) : undefined;
  await db.transaction((tx) => assertPendingQuotaTx(tx, owner, bytes, upload.magic.mimeType, inFlight));
}

/** Video uploads are limited per account: all keys and OAuth grants of one user share the limit. */
function uploadAccountOf(userId: string): string {
  return `user:${userId}`;
}

/** The account behind an upload link, read without spending it. */
async function tokenUploadAccount(db: AppDbOrTx, tokenHash: string): Promise<string> {
  const [row] = await db
    .select({ creatorUserId: schema.assetUploadTokens.creatorUserId, principalId: schema.assetUploadTokens.principalId })
    .from(schema.assetUploadTokens)
    .where(eq(schema.assetUploadTokens.tokenHash, tokenHash))
    .limit(1);
  return uploadAccountOf(row?.creatorUserId ?? row?.principalId ?? 'unknown');
}

/** Runs a video upload in one of the limited upload slots (HTTP 429 when none is free). Images need none. */
async function withVideoSlot<T>(account: string, mimeType: string, run: (slot: UploadSlot | null) => Promise<T>): Promise<T> {
  const slot = isVideoMimeType(mimeType) ? acquireVideoUploadSlot(account) : null;
  try {
    return await run(slot);
  } finally {
    slot?.release();
  }
}

function singleChunk(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return (async function* () {
    yield bytes;
  })();
}

/** The Markdown or MDX an upload link returns, guessed from the file name before the file is seen. */
function guessRefMimeType(filename: string): AllowedAssetMimeType | undefined {
  const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
  if (ext === 'mp4' || ext === 'm4v') return 'video/mp4';
  if (ext === 'webm') return 'video/webm';
  if (ext === 'mov' || ext === 'qt') return 'video/quicktime';
  return undefined;
}

/**
 * Checks the page an asset belongs to. Reading needs a live page. Managing also works while the
 * page is in the recycle bin, for whoever could restore that page.
 */
async function assertAssetPageAccess(
  db: AppDbOrTx,
  principal: Principal,
  space: SpaceRow,
  memberRole: SpaceRole | null,
  documentId: string | null | undefined,
  action: 'read' | 'edit' | 'manage',
): Promise<void> {
  if (!documentId) return;
  if (documentId.includes('\0') || documentId.length > 128) throw notFoundError();
  const [row] = await db
    .select({
      id: schema.documents.id,
      spaceId: schema.documents.spaceId,
      parentId: schema.documents.parentId,
      path: schema.documents.path,
      accessMode: schema.documents.accessMode,
      deletedAt: schema.documents.deletedAt,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.id, documentId), eq(schema.documents.spaceId, space.id)))
    .limit(1);
  if (!row || (row.deletedAt && action !== 'manage')) throw notFoundError();
  if (row.deletedAt) {
    const [documents, grants] = await Promise.all([
      db
        .select({
          id: schema.documents.id,
          spaceId: schema.documents.spaceId,
          parentId: schema.documents.parentId,
          path: schema.documents.path,
          accessMode: schema.documents.accessMode,
        })
        .from(schema.documents)
        .where(eq(schema.documents.spaceId, space.id)),
      listPagePermissionsForSpace(db, space.id),
    ]);
    const documentsById = new Map<string, PagePermissionDocument>(documents.map((document) => [document.id, document]));
    if (!canReadPageChain(principal, space, memberRole, row, grants, documentsById, row.path, 'manage')) throw notFoundError();
    return;
  }
  await assertPageAccess(db, principal, space, memberRole, row satisfies PagePermissionDocument, action, row.path);
}

/**
 * Path-prefix-restricted keys cannot upload, issue/consume upload tokens, or delete space-wide assets;
 * only full-space keys (`isPathAllowedInSpace(principal, spaceId, '') === true`) are allowed.
 * Propose-only keys (`writeMode === 'propose'`) may upload images that wait for review, but never
 * delete or restore assets.
 */
function assertApiKeyAssetMutationAllowed(principal: Principal, spaceId: string, mutation: 'upload' | 'remove'): void {
  if (principal.kind !== 'api_key') return;
  if (principal.writeMode === 'propose' && mutation === 'remove') {
    throw new DocsError('forbidden', 'Propose-only API keys cannot delete or restore assets');
  }
  if (!isPathAllowedInSpace(principal, spaceId, '')) {
    throw new DocsError(
      'forbidden',
      'Path-restricted API keys cannot upload or delete space-wide assets',
    );
  }
}

/**
 * Whether `principal` may know about an asset at all. An image waiting for review is seen only by
 * the key or OAuth grant that uploaded it and by people who can approve the proposals using it. An
 * asset left by a permanently deleted page is seen only by space owners and admins.
 */
async function canSeeAsset(
  db: AppDbOrTx,
  principal: Principal,
  space: SpaceRow,
  memberRole: SpaceRole | null,
  row: Pick<AssetRow, 'id' | 'pendingOwner' | 'pagePurgedAt'>,
): Promise<boolean> {
  if (row.pagePurgedAt && !canManageSpace(principal, memberRole)) return false;
  if (!row.pendingOwner) return true;
  if (principal.kind === 'api_key') return submitterIdOf(principal) === row.pendingOwner;
  if (principal.kind === 'user') {
    return (
      canWriteSpaceWithRole(principal, space, 'write', memberRole, false) &&
      (await canReviewPendingAsset(db, principal, space, memberRole, row.id))
    );
  }
  return false;
}

/** Reviewers see a pending image only when they could approve the page it belongs to. */
function assetPageAction(principal: Principal, row: Pick<AssetRow, 'pendingOwner'>): 'read' | 'edit' {
  return row.pendingOwner && principal.kind === 'user' ? 'edit' : 'read';
}

function anonymousUploaderLabel(actorType: ActorType): string {
  if (actorType === 'api_key') return 'Agent';
  if (actorType === 'user') return 'Maintainer';
  return 'System';
}

export function redactAssetForAnonymous(asset: AssetItem): AssetItem {
  return {
    ...asset,
    uploadedById: null,
    uploadedByName: anonymousUploaderLabel(asset.uploadedByType),
  };
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function normalizeLookupSlug(slug: string): string | null {
  if (typeof slug !== 'string' || slug.includes('\0')) return null;
  const normalized = slug.trim().toLowerCase();
  if (!SPACE_SLUG_REGEX.test(normalized)) return null;
  return normalized;
}

async function getMemberRole(
  db: AppDbOrTx,
  spaceId: string,
  userId: string,
): Promise<SpaceRole | null> {
  const [row] = await db
    .select({ role: schema.spaceMembers.role })
    .from(schema.spaceMembers)
    .where(and(eq(schema.spaceMembers.spaceId, spaceId), eq(schema.spaceMembers.userId, userId)))
    .limit(1);
  return row && isValidSpaceRole(row.role) ? row.role : null;
}

async function loadReadableSpace(
  db: AppDbOrTx,
  principal: Principal,
  spaceSlug: string,
): Promise<{ space: SpaceRow; memberRole: SpaceRole | null }> {
  const normalizedSlug = normalizeLookupSlug(spaceSlug);
  if (!normalizedSlug) {
    throw notFoundError();
  }

  const [space] = await db
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.slug, normalizedSlug))
    .limit(1);

  if (!space) {
    throw notFoundError();
  }

  const memberRole =
    principal.kind === 'anonymous' ? null : await getMemberRole(db, space.id, principal.userId);

  if (!canReadSpaceWithRole(principal, space, memberRole)) {
    throw notFoundError();
  }

  return { space, memberRole };
}

function toAssetItem(
  row: AssetRow,
  spaceSlug: string,
  options?: { altOverride?: string; redactUploader?: boolean },
): AssetItem {
  const mimeType: AllowedAssetMimeType = isAllowedAssetMimeType(row.mimeType)
    ? row.mimeType
    : 'image/png';
  const url = buildAssetUrl(spaceSlug, row.id);
  const markdownRef = buildAssetMarkdownRef(
    spaceSlug,
    row.id,
    options?.altOverride ?? row.filename,
    mimeType,
  );

  const item: AssetItem = {
    id: row.id,
    spaceId: row.spaceId,
    spaceSlug,
    documentId: row.documentId ?? null,
    filename: row.filename,
    mimeType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    url,
    markdownRef,
    uploadedByType: row.uploadedByType,
    uploadedById: row.uploadedById ?? null,
    uploadedByName: row.uploadedByName,
    createdAt: row.createdAt.toISOString(),
    ...(row.pendingOwner ? { pendingReview: true as const } : {}),
  };

  return options?.redactUploader ? redactAssetForAnonymous(item) : item;
}

/**
 * Pre-flight write authorization check used by HTTP routes BEFORE parsing multipart/form-data bodies.
 * Enforces unified 404 isolation for unreadable private spaces, 401 for anonymous, and 403 for read-only,
 * propose-only, or path-prefix-restricted API keys.
 */
export async function assertCanUploadAsset(
  principal: Principal,
  spaceSlug: string,
  documentId?: string,
): Promise<{ space: SpaceRow; memberRole: SpaceRole | null }> {
  const db = await ensureDbReady();
  const { space, memberRole } = await loadReadableSpace(db, principal, spaceSlug);
  if (principal.kind === 'anonymous') {
    throw new DocsError('unauthorized', 'Authentication required');
  }
  assertApiKeyAssetMutationAllowed(principal, space.id, 'upload');
  if (!canWriteSpaceWithRole(principal, space, 'write', memberRole)) {
    throw new DocsError('forbidden', 'Write permission required to upload assets');
  }
  await assertAssetPageAccess(db, principal, space, memberRole, documentId, 'edit');
  return { space, memberRole };
}

export async function listAssetsWithMeta(
  principal: Principal,
  spaceSlug: string,
  options?: { onAuthorizedSpace?: (spaceId: string) => void; documentId?: string },
): Promise<{ assets: AssetItem[]; visibility: SpaceVisibility }> {
  const db = await ensureDbReady();
  const { space, memberRole } = await loadReadableSpace(db, principal, spaceSlug);
  await assertAssetPageAccess(db, principal, space, memberRole, options?.documentId, 'read');
  options?.onAuthorizedSpace?.(space.id);

  const rows = await db
    .select()
    .from(schema.assets)
    .where(options?.documentId
      ? and(
          eq(schema.assets.spaceId, space.id),
          isNull(schema.assets.deletedAt),
          // Keep historical space-level assets visible from page-scoped drawers.
          // They predate document binding and still inherit the space ACL.
          sql`(${schema.assets.documentId} = ${options.documentId} OR ${schema.assets.documentId} IS NULL)`,
        )
      : and(eq(schema.assets.spaceId, space.id), isNull(schema.assets.deletedAt)))
    .orderBy(desc(schema.assets.createdAt), desc(schema.assets.id));

  const visibleRows = (
    await Promise.all(
      rows.map(async (row) => {
        if (!(await canSeeAsset(db, principal, space, memberRole, row))) return null;
        const action = assetPageAction(principal, row);
        if (!row.documentId || (row.documentId === options?.documentId && action === 'read')) return row;
        try {
          await assertAssetPageAccess(db, principal, space, memberRole, row.documentId, action);
          return row;
        } catch (error) {
          if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) return null;
          throw error;
        }
      }),
    )
  ).filter((row): row is (typeof rows)[number] => row !== null);
  const redactUploader = principal.kind === 'anonymous';
  return {
    assets: visibleRows.map((row) => toAssetItem(row, space.slug, { redactUploader })),
    visibility: space.visibility,
  };
}

export async function listAssets(
  principal: Principal,
  spaceSlug: string,
  options?: { onAuthorizedSpace?: (spaceId: string) => void; documentId?: string },
): Promise<AssetItem[]> {
  const { assets } = await listAssetsWithMeta(principal, spaceSlug, options);
  return assets;
}

export async function uploadAsset(
  principal: Principal,
  spaceSlug: string,
  input: { filename: string; bytes: Uint8Array; alt?: string; documentId?: string },
): Promise<{ asset: AssetItem; markdownRef: string }> {
  return uploadAssetStream(principal, spaceSlug, {
    filename: input.filename,
    body: singleChunk(input.bytes),
    declaredBytes: input.bytes.byteLength,
    alt: input.alt,
    documentId: input.documentId,
  });
}

/**
 * Stores an upload while it arrives: the type is read from its first bytes, the size limit for
 * that type is enforced as bytes come in, and the row is inserted only once the store has all of it.
 * `lateFields` gives form fields sent after the file; a page named there is checked again.
 */
export async function uploadAssetStream(
  principal: Principal,
  spaceSlug: string,
  input: AssetUploadSource & {
    alt?: string;
    documentId?: string;
    lateFields?: () => Promise<{ alt?: string; documentId?: string }>;
  },
): Promise<{ asset: AssetItem; markdownRef: string }> {
  const db = await ensureDbReady();
  const { space, memberRole } = await loadReadableSpace(db, principal, spaceSlug);

  if (principal.kind === 'anonymous') {
    throw new DocsError('unauthorized', 'Authentication required');
  }
  assertApiKeyAssetMutationAllowed(principal, space.id, 'upload');
  if (!canWriteSpaceWithRole(principal, space, 'write', memberRole)) {
    throw new DocsError('forbidden', 'Write permission required to upload assets');
  }
  await assertAssetPageAccess(db, principal, space, memberRole, input.documentId, 'edit');

  const upload = await sniffUpload(input);
  const { magic } = upload;
  return withVideoSlot(uploadAccountOf(principal.userId), magic.mimeType, async (slot) => {
    const pendingOwner = pendingOwnerFor(principal);
    const limit = uploadLimitFor(magic.mimeType, pendingOwner);
    if (upload.declaredBytes !== undefined && upload.declaredBytes > limit) throw payloadTooLargeError(limit);
    await precheckPendingQuota(db, pendingOwner, upload, slot);
    const assetId = `ast_${randomBytes(8).toString('hex')}`;
    // Strictly isolate storage keys by spaceId and assetId (never deduplicate across spaces by sha256).
    const storageKey = `${space.id}/${assetId}.${magic.ext}`;

    const driver = getAssetStorageDriver();
    const stored = await streamToStorage(driver, storageKey, upload, limit);

    let documentId = input.documentId;
    let alt = input.alt;
    let inserted: AssetRow;
    try {
      if (input.lateFields) {
        const late = await input.lateFields();
        if (late.alt !== undefined) alt = late.alt;
        if (late.documentId !== undefined && late.documentId !== documentId) {
          documentId = late.documentId;
          await assertAssetPageAccess(db, principal, space, memberRole, documentId, 'edit');
        }
      }
      const filename = sanitizeAssetFilename(input.filename, magic.ext);
      inserted = await db.transaction(async (tx) => {
        // Lock space row FOR NO KEY UPDATE to ensure the space still exists and obey global lock order.
        const [lockedSpace] = await tx
          .select()
          .from(schema.spaces)
          .where(eq(schema.spaces.id, space.id))
          .for('no key update')
          .limit(1);

        if (!lockedSpace) {
          throw notFoundError();
        }

        if (principal.kind === 'api_key' && !lockedSpace.allowMcpWrite) {
          throw new DocsError('forbidden', 'MCP/API key writes are disabled for this space');
        }
        if (pendingOwner) await assertPendingQuotaTx(tx, pendingOwner, stored.sizeBytes, magic.mimeType);

        const [row] = await tx
          .insert(schema.assets)
          .values({
            id: assetId,
            spaceId: lockedSpace.id,
            documentId: documentId ?? null,
            filename,
            mimeType: magic.mimeType,
            sizeBytes: stored.sizeBytes,
            sha256: stored.sha256,
            storageKey,
            uploadedByType: principal.actor.type,
            uploadedById: principal.actor.id,
            uploadedByName: principal.actor.name,
            pendingOwner,
          })
          .returning();

        return row;
      });
    } catch (error) {
      await driver.delete(storageKey).catch(() => undefined);
      throw error;
    }

    const asset = toAssetItem(inserted, space.slug, { altOverride: alt });
    return { asset, markdownRef: asset.markdownRef };
  });
}

/** The asset row, once the caller has been checked against the space, the page and any review hold. */
async function authorizeAssetRead(principal: Principal, spaceSlug: string, assetId: string) {
  const db = await ensureDbReady();
  const { space, memberRole } = await loadReadableSpace(db, principal, spaceSlug);

  if (typeof assetId !== 'string' || !assetId || assetId.includes('\0') || assetId.length > 128) {
    throw notFoundError();
  }

  const [row] = await db
    .select()
    .from(schema.assets)
    .where(and(eq(schema.assets.spaceId, space.id), eq(schema.assets.id, assetId), isNull(schema.assets.deletedAt)))
    .limit(1);

  if (!row) {
    throw notFoundError();
  }
  if (!(await canSeeAsset(db, principal, space, memberRole, row))) throw notFoundError();
  await assertAssetPageAccess(db, principal, space, memberRole, row.documentId, assetPageAction(principal, row)).catch((error) => {
    throw error instanceof DocsError && error.code === 'forbidden' ? notFoundError() : error;
  });
  return { row, space };
}

export async function getAssetContent(
  principal: Principal,
  spaceSlug: string,
  assetId: string,
): Promise<{ asset: AssetItem; visibility: SpaceVisibility; bytes: Uint8Array }> {
  const { row, space } = await authorizeAssetRead(principal, spaceSlug, assetId);

  // Authorization is complete; only now may the read cache or the store be consulted.
  const driver = getAssetStorageDriver();
  let bytes: Uint8Array | null;
  try {
    bytes = await driver.get(row.storageKey);
  } catch (error) {
    if (error instanceof DocsError) throw error;
    console.error('[assets] storage_get_failed', sanitizeErrorForLog(error));
    throw storageUnavailableError('read');
  }
  if (!bytes) {
    throw notFoundError();
  }

  return {
    asset: toAssetItem(row, space.slug, { redactUploader: principal.kind === 'anonymous' }),
    visibility: space.visibility,
    bytes,
  };
}

/**
 * Streams an asset, or an inclusive byte range of it, after the same checks as
 * {@link getAssetContent}. `pickRange` sees the asset once it is authorized and names the range,
 * or `'unsatisfiable'`, which returns `content: null` without reading the store.
 */
export async function openAssetContent(
  principal: Principal,
  spaceSlug: string,
  assetId: string,
  pickRange?: (asset: AssetItem) => AssetByteRange | 'unsatisfiable' | undefined,
): Promise<{ asset: AssetItem; visibility: SpaceVisibility; content: AssetReadStream | null }> {
  const { row, space } = await authorizeAssetRead(principal, spaceSlug, assetId);
  const asset = toAssetItem(row, space.slug, { redactUploader: principal.kind === 'anonymous' });
  const range = pickRange?.(asset);
  if (range === 'unsatisfiable') return { asset, visibility: space.visibility, content: null };
  if (range && (range.start < 0 || range.end < range.start || range.end >= row.sizeBytes)) {
    throw new DocsError('bad_request', 'Range is outside the asset');
  }

  // Authorization is complete; only now may the read cache or the store be consulted.
  const driver = getAssetStorageDriver();
  let content: AssetReadStream | null;
  try {
    content = await readAssetStream(driver, row.storageKey, range);
  } catch (error) {
    if (error instanceof DocsError) throw error;
    console.error('[assets] storage_get_failed', sanitizeErrorForLog(error));
    throw storageUnavailableError('read');
  }
  if (!content) throw notFoundError();

  return { asset, visibility: space.visibility, content };
}

/** Space-level checks shared by delete, restore and the deleted-assets list. */
async function authorizeAssetRemoval(principal: Principal, spaceSlug: string) {
  const db = await ensureDbReady();
  const { space, memberRole } = await loadReadableSpace(db, principal, spaceSlug);

  if (principal.kind === 'anonymous') {
    throw new DocsError('unauthorized', 'Authentication required');
  }
  assertApiKeyAssetMutationAllowed(principal, space.id, 'remove');
  if (!canWriteSpaceWithRole(principal, space, 'delete', memberRole)) {
    throw new DocsError('forbidden', 'Delete permission required to remove assets');
  }
  return { db, space, memberRole };
}

function assertAssetIdShape(assetId: string): void {
  if (typeof assetId !== 'string' || !assetId || assetId.includes('\0') || assetId.length > 128) {
    throw notFoundError();
  }
}

/** Everything a caller must be allowed to do before removing an asset, or seeing what uses it. */
export async function authorizeAssetDelete(principal: Principal, spaceSlug: string, assetId: string) {
  const { db, space, memberRole } = await authorizeAssetRemoval(principal, spaceSlug);
  assertAssetIdShape(assetId);

  const [existingAsset] = await db
    .select({
      id: schema.assets.id,
      documentId: schema.assets.documentId,
      pendingOwner: schema.assets.pendingOwner,
      pagePurgedAt: schema.assets.pagePurgedAt,
    })
    .from(schema.assets)
    .where(and(eq(schema.assets.spaceId, space.id), eq(schema.assets.id, assetId), isNull(schema.assets.deletedAt)))
    .limit(1);
  if (!existingAsset || !(await canSeeAsset(db, principal, space, memberRole, existingAsset))) throw notFoundError();
  await assertAssetPageAccess(db, principal, space, memberRole, existingAsset.documentId, 'manage');
  return { db, space };
}

/**
 * Marks the asset deleted. The stored object stays for {@link ASSET_TRASH_DAYS} days so the
 * asset can be restored; the purge job removes it afterwards.
 */
export async function deleteAsset(
  principal: Principal,
  spaceSlug: string,
  assetId: string,
): Promise<{ deleted: true; id: string }> {
  const { db, space } = await authorizeAssetDelete(principal, spaceSlug, assetId);

  const deletedRow = await db.transaction(async (tx) => {
    const [lockedSpace] = await tx
      .select()
      .from(schema.spaces)
      .where(eq(schema.spaces.id, space.id))
      .for('no key update')
      .limit(1);

    if (!lockedSpace) {
      throw notFoundError();
    }

    if (principal.kind === 'api_key' && !lockedSpace.allowMcpWrite) {
      throw new DocsError('forbidden', 'MCP/API key writes are disabled for this space');
    }

    const [deleted] = await tx
      .update(schema.assets)
      .set({ deletedAt: sql`NOW()`, deletedByName: principal.actor.name })
      .where(
        and(
          eq(schema.assets.spaceId, lockedSpace.id),
          eq(schema.assets.id, assetId),
          isNull(schema.assets.deletedAt),
        ),
      )
      .returning();

    if (!deleted) {
      throw notFoundError();
    }

    return deleted;
  });

  await getAssetStorageDriver().evict?.(deletedRow.storageKey).catch(() => undefined);

  return { deleted: true, id: deletedRow.id };
}

function toDeletedAssetItem(row: AssetRow, spaceSlug: string): DeletedAssetItem {
  const deletedAt = row.deletedAt ?? new Date();
  return {
    ...toAssetItem(row, spaceSlug),
    deletedAt: deletedAt.toISOString(),
    deletedByName: row.deletedByName ?? null,
    purgeAfter: new Date(deletedAt.getTime() + ASSET_TRASH_DAYS * 24 * 60 * 60 * 1000).toISOString(),
  };
}

/** Deleted assets that are still restorable and that the caller could have deleted. */
export async function listDeletedAssets(principal: Principal, spaceSlug: string): Promise<DeletedAssetItem[]> {
  const { db, space, memberRole } = await authorizeAssetRemoval(principal, spaceSlug);
  const rows = await db
    .select()
    .from(schema.assets)
    .where(and(eq(schema.assets.spaceId, space.id), isNotNull(schema.assets.deletedAt)))
    .orderBy(desc(schema.assets.deletedAt), desc(schema.assets.id));

  const visible: AssetRow[] = [];
  for (const row of rows) {
    if (!(await canSeeAsset(db, principal, space, memberRole, row))) continue;
    try {
      await assertAssetPageAccess(db, principal, space, memberRole, row.documentId, 'manage');
      visible.push(row);
    } catch (error) {
      if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) continue;
      throw error;
    }
  }
  return visible.map((row) => toDeletedAssetItem(row, space.slug));
}

/** Undoes {@link deleteAsset} while the purge job has not removed the asset yet. */
export async function restoreAsset(
  principal: Principal,
  spaceSlug: string,
  assetId: string,
): Promise<{ asset: AssetItem }> {
  const { db, space, memberRole } = await authorizeAssetRemoval(principal, spaceSlug);
  assertAssetIdShape(assetId);

  const [existing] = await db
    .select({
      id: schema.assets.id,
      documentId: schema.assets.documentId,
      pendingOwner: schema.assets.pendingOwner,
      pagePurgedAt: schema.assets.pagePurgedAt,
    })
    .from(schema.assets)
    .where(and(eq(schema.assets.spaceId, space.id), eq(schema.assets.id, assetId), isNotNull(schema.assets.deletedAt)))
    .limit(1);
  if (!existing || !(await canSeeAsset(db, principal, space, memberRole, existing))) throw notFoundError();
  await assertAssetPageAccess(db, principal, space, memberRole, existing.documentId, 'manage');

  const restored = await db.transaction(async (tx) => {
    const [lockedSpace] = await tx
      .select()
      .from(schema.spaces)
      .where(eq(schema.spaces.id, space.id))
      .for('no key update')
      .limit(1);
    if (!lockedSpace) throw notFoundError();
    if (principal.kind === 'api_key' && !lockedSpace.allowMcpWrite) {
      throw new DocsError('forbidden', 'MCP/API key writes are disabled for this space');
    }
    const [row] = await tx
      .update(schema.assets)
      .set({ deletedAt: null, deletedByName: null })
      .where(
        and(
          eq(schema.assets.spaceId, lockedSpace.id),
          eq(schema.assets.id, assetId),
          isNotNull(schema.assets.deletedAt),
        ),
      )
      .returning();
    if (!row) throw notFoundError();
    return row;
  });

  return { asset: toAssetItem(restored, space.slug) };
}

export async function issueAssetUploadToken(
  principal: Principal,
  spaceSlug: string,
  input: {
    filename: string;
    alt?: string;
    ttlSeconds?: number;
    documentId?: string;
    onAuthorizedSpace?: (spaceId: string) => void;
  },
): Promise<IssuedUploadToken> {
  if (typeof input.alt === 'string' && input.alt.includes('\0')) {
    throw new DocsError('bad_request', '"alt" must not contain NUL bytes');
  }
  const db = await ensureDbReady();
  const { space, memberRole } = await loadReadableSpace(db, principal, spaceSlug);

  if (principal.kind === 'anonymous') {
    throw new DocsError('unauthorized', 'Authentication required');
  }
  assertApiKeyAssetMutationAllowed(principal, space.id, 'upload');
  if (!canWriteSpaceWithRole(principal, space, 'write', memberRole)) {
    throw new DocsError('forbidden', 'Write permission required to issue upload tokens');
  }
  await assertAssetPageAccess(db, principal, space, memberRole, input.documentId, 'edit');

  const rawTtl = input.ttlSeconds ?? DEFAULT_UPLOAD_TOKEN_TTL_SECONDS;
  if (
    typeof rawTtl !== 'number' ||
    !Number.isFinite(rawTtl) ||
    rawTtl < MIN_UPLOAD_TOKEN_TTL_SECONDS ||
    rawTtl > MAX_UPLOAD_TOKEN_TTL_SECONDS
  ) {
    throw new DocsError(
      'bad_request',
      `Upload token TTL must be between ${MIN_UPLOAD_TOKEN_TTL_SECONDS} and ${MAX_UPLOAD_TOKEN_TTL_SECONDS} seconds`,
    );
  }
  const ttlSeconds = Math.floor(rawTtl);

  const filename = sanitizeAssetFilename(input.filename || 'upload');
  const rawToken = randomBytes(32).toString('base64url');
  const tokenHash = sha256Hex(rawToken);
  const tokenId = `aut_${randomBytes(6).toString('hex')}`;
  const assetId = `ast_${randomBytes(8).toString('hex')}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);

  const principalId = principal.kind === 'user' ? principal.userId : principal.keyId;
  const creatorUserId = principal.userId;
  const pendingOwner = pendingOwnerFor(principal);
  const maxImageBytes = pendingOwner ? PENDING_ASSET_MAX_BYTES : MAX_ASSET_BYTES;
  const maxVideo = pendingOwner ? pendingMaxBytesFor('video/mp4') : maxVideoBytes();
  const maxBytes = pendingOwner ? pendingMaxUploadBytes() : maxUploadBytes();

  await db.transaction(async (tx) => {
    const [lockedSpace] = await tx
      .select({ id: schema.spaces.id, allowMcpWrite: schema.spaces.allowMcpWrite })
      .from(schema.spaces)
      .where(eq(schema.spaces.id, space.id))
      .for('no key update')
      .limit(1);

    if (!lockedSpace) {
      throw notFoundError();
    }
    if (principal.kind === 'api_key' && !lockedSpace.allowMcpWrite) {
      throw new DocsError('forbidden', 'MCP/API key writes are disabled for this space');
    }
    // Fail early when the uploader is already at its limit; the upload itself checks again.
    if (pendingOwner) await assertPendingQuotaTx(tx, pendingOwner, 0);

    await tx.insert(schema.assetUploadTokens).values({
      id: tokenId,
      tokenHash,
      spaceId: lockedSpace.id,
      documentId: input.documentId ?? null,
      assetId,
      filename,
      principalType: principal.actor.type,
      principalId,
      principalName: principal.actor.name,
      creatorUserId,
      maxBytes,
      expiresAt,
      createdAt: now,
    });
  });

  input.onAuthorizedSpace?.(space.id);

  const altSource =
    typeof input.alt === 'string' && input.alt.trim().length > 0 ? input.alt : filename;

  return {
    uploadToken: rawToken,
    uploadUrl: `/api/assets/upload/${rawToken}`,
    assetId,
    spaceSlug: space.slug,
    documentId: input.documentId ?? null,
    filename,
    maxBytes,
    maxImageBytes,
    maxVideoBytes: maxVideo,
    expiresAt: expiresAt.toISOString(),
    markdownRef: buildAssetMarkdownRef(space.slug, assetId, altSource, guessRefMimeType(filename)),
    ...(pendingOwner ? { pendingReview: true as const } : {}),
  };
}

/**
 * Re-verifies live space existence and issuer write permissions at token consumption time
 * so revoked keys, disabled accounts, removed members, or toggled `allowMcpWrite = false`
 * cannot finalize an upload after token issuance.
 */
async function verifyLiveTokenIssuer(
  db: AppDbOrTx,
  token: AssetUploadTokenRow,
): Promise<{ space: SpaceRow; pendingOwner: string | null }> {
  const [space] = await db
    .select()
    .from(schema.spaces)
    .where(eq(schema.spaces.id, token.spaceId))
    .limit(1);

  if (!space) {
    throw notFoundError();
  }

  if (token.principalType === 'api_key') {
    const livePrincipal = await loadLiveKeyPrincipal(db, token.principalId);
    if (token.creatorUserId && livePrincipal.userId !== token.creatorUserId) {
      throw new DocsError('forbidden', 'API key ownership mismatch');
    }
    if (!space.allowMcpWrite) {
      throw new DocsError('forbidden', 'MCP/API key writes are disabled for this space');
    }

    const memberRole = await getMemberRole(db, space.id, livePrincipal.userId);
    if (!canReadSpaceWithRole(livePrincipal, space, memberRole)) {
      throw notFoundError();
    }
    assertApiKeyAssetMutationAllowed(livePrincipal, space.id, 'upload');
    if (!canWriteSpaceWithRole(livePrincipal, space, 'write', memberRole)) {
      throw new DocsError('forbidden', 'Upload token issuer no longer has write permission');
    }
    await assertAssetPageAccess(db, livePrincipal, space, memberRole, token.documentId, 'edit');
    return { space, pendingOwner: pendingOwnerFor(livePrincipal) };
  }

  if (token.principalType === 'user') {
    const [liveUser] = await db
      .select({
        id: schema.user.id,
        email: schema.user.email,
        name: schema.user.name,
        role: schema.user.role,
        disabledAt: schema.user.disabledAt,
      })
      .from(schema.user)
      .where(eq(schema.user.id, token.principalId))
      .limit(1);

    if (!liveUser || liveUser.disabledAt !== null) {
      throw new DocsError('forbidden', 'User account is disabled or no longer exists');
    }

    const livePrincipal = createUserPrincipal({
      id: liveUser.id,
      email: liveUser.email,
      name: liveUser.name,
      role: isValidUserRole(liveUser.role) ? liveUser.role : 'member',
    });

    const memberRole = await getMemberRole(db, space.id, liveUser.id);
    if (!canReadSpaceWithRole(livePrincipal, space, memberRole)) {
      throw notFoundError();
    }
    if (!canWriteSpaceWithRole(livePrincipal, space, 'write', memberRole)) {
      throw new DocsError('forbidden', 'User no longer has write permission for this space');
    }
    await assertAssetPageAccess(db, livePrincipal, space, memberRole, token.documentId, 'edit');
    return { space, pendingOwner: null };
  }

  throw new DocsError('forbidden', 'Invalid upload token principal');
}

/** The current permissions of the API key or OAuth access token that issued an upload token. */
async function loadLiveKeyPrincipal(db: AppDbOrTx, principalId: string) {
  const [found] = await db
    .select({
      key: schema.apiKeys,
      ownerId: schema.user.id,
      ownerRole: schema.user.role,
      ownerDisabledAt: schema.user.disabledAt,
    })
    .from(schema.apiKeys)
    .innerJoin(schema.user, eq(schema.apiKeys.userId, schema.user.id))
    .where(eq(schema.apiKeys.id, principalId))
    .limit(1);

  if (!found) {
    const oauthPrincipal = await loadOAuthPrincipalByTokenId(principalId);
    if (oauthPrincipal) return oauthPrincipal;
  }
  if (
    !found ||
    found.key.revokedAt !== null ||
    found.ownerDisabledAt !== null ||
    (found.key.expiresAt !== null && found.key.expiresAt.getTime() <= Date.now())
  ) {
    throw new DocsError('forbidden', 'API key has been revoked or has expired, or its owner is disabled');
  }

  const ownerRole = isValidUserRole(found.ownerRole) ? found.ownerRole : 'member';
  const spaceIds = Array.isArray(found.key.spaceIds)
    ? found.key.spaceIds.filter((id): id is string => typeof id === 'string')
    : [];

  return createApiKeyPrincipal({
    keyId: found.key.id,
    keyName: found.key.name,
    userId: found.ownerId,
    userRole: ownerRole,
    scopes: found.key.scopes,
    pathPrefixes: found.key.pathPrefixes,
    spaceIds,
    writeMode: found.key.writeMode ?? 'direct',
  });
}

/**
 * Read-only pre-flight check for single-use upload tokens, called BEFORE reading or buffering
 * any request body bytes so bogus, used, or expired tokens cannot consume server memory.
 */
export async function precheckAssetUploadToken(
  rawToken: string,
): Promise<PrecheckedUploadToken> {
  if (
    typeof rawToken !== 'string' ||
    rawToken.trim().length === 0 ||
    rawToken.length > 256 ||
    rawToken.includes('\0')
  ) {
    throw new DocsError('not_found', 'Upload token not found');
  }

  const db = await ensureDbReady();
  const tokenHash = sha256Hex(rawToken.trim());

  const [existing] = await db
    .select({
      usedAt: schema.assetUploadTokens.usedAt,
      expiresAt: schema.assetUploadTokens.expiresAt,
      maxBytes: schema.assetUploadTokens.maxBytes,
      isExpired: sql<boolean>`${schema.assetUploadTokens.expiresAt} <= NOW()`,
    })
    .from(schema.assetUploadTokens)
    .where(eq(schema.assetUploadTokens.tokenHash, tokenHash))
    .limit(1);

  if (!existing) {
    throw new DocsError('not_found', 'Upload token not found');
  }
  if (existing.usedAt !== null) {
    throw tokenGoneError('token_used', 'Upload token has already been used');
  }
  if (existing.isExpired) {
    throw tokenGoneError('token_expired', 'Upload token has expired');
  }

  return {
    maxBytes: existing.maxBytes,
    expiresAt: existing.expiresAt.toISOString(),
  };
}

export async function consumeAssetUploadToken(
  rawToken: string,
  bytes: Uint8Array,
): Promise<{ asset: AssetItem; markdownRef: string }> {
  return consumeAssetUploadTokenStream(rawToken, {
    filename: 'upload',
    body: singleChunk(bytes),
    declaredBytes: bytes.byteLength,
  });
}

/**
 * Finishes an upload link while the file arrives. The type is read from the first bytes before the
 * link is used up; the link is then spent even if the rest of the upload fails.
 */
export async function consumeAssetUploadTokenStream(
  rawToken: string,
  source: AssetUploadSource,
): Promise<{ asset: AssetItem; markdownRef: string }> {
  if (
    typeof rawToken !== 'string' ||
    rawToken.trim().length === 0 ||
    rawToken.length > 256 ||
    rawToken.includes('\0')
  ) {
    throw new DocsError('not_found', 'Upload token not found');
  }

  // Validate magic bytes (and any announced size) before consuming or touching storage.
  const upload = await sniffUpload(source);
  const { magic } = upload;
  if (upload.declaredBytes !== undefined && upload.declaredBytes > maxBytesForMime(magic.mimeType)) {
    throw payloadTooLargeError(maxBytesForMime(magic.mimeType));
  }

  const db = await ensureDbReady();
  const tokenHash = sha256Hex(rawToken.trim());
  // Take a video slot before the link is spent, so a busy server does not use it up.
  const account = isVideoMimeType(magic.mimeType) ? await tokenUploadAccount(db, tokenHash) : '';
  return withVideoSlot(account, magic.mimeType, async (slot) => {
    // Single atomic SQL UPDATE guarantees strictly at most ONE concurrent caller consumes this token.
    const consumedRows = await db
      .update(schema.assetUploadTokens)
      .set({ usedAt: sql`NOW()` })
      .where(
        and(
          eq(schema.assetUploadTokens.tokenHash, tokenHash),
          isNull(schema.assetUploadTokens.usedAt),
          sql`${schema.assetUploadTokens.expiresAt} > NOW()`,
        ),
      )
      .returning();

    const token = consumedRows[0];
    if (!token) {
      const [existing] = await db
        .select({
          usedAt: schema.assetUploadTokens.usedAt,
          expiresAt: schema.assetUploadTokens.expiresAt,
        })
        .from(schema.assetUploadTokens)
        .where(eq(schema.assetUploadTokens.tokenHash, tokenHash))
        .limit(1);

      if (!existing) {
        throw new DocsError('not_found', 'Upload token not found');
      }
      if (existing.usedAt !== null) {
        throw tokenGoneError('token_used', 'Upload token has already been used');
      }
      throw tokenGoneError('token_expired', 'Upload token has expired');
    }

    // Re-verify live issuer & space permissions after atomic consumption.
    const { space, pendingOwner } = await verifyLiveTokenIssuer(db, token);
    const limit = uploadLimitFor(magic.mimeType, pendingOwner, token.maxBytes);
    if (upload.declaredBytes !== undefined && upload.declaredBytes > limit) throw payloadTooLargeError(limit);
    await precheckPendingQuota(db, pendingOwner, upload, slot);

    const filename = sanitizeAssetFilename(token.filename, magic.ext);
    const storageKey = `${space.id}/${token.assetId}.${magic.ext}`;

    const driver = getAssetStorageDriver();
    const stored = await streamToStorage(driver, storageKey, upload, limit);

    let inserted: AssetRow;
    try {
      inserted = await db.transaction(async (tx) => {
        const [lockedSpace] = await tx
          .select()
          .from(schema.spaces)
          .where(eq(schema.spaces.id, space.id))
          .for('no key update')
          .limit(1);

        if (!lockedSpace) {
          throw notFoundError();
        }
        if (token.principalType === 'api_key' && !lockedSpace.allowMcpWrite) {
          throw new DocsError('forbidden', 'MCP/API key writes are disabled for this space');
        }
        if (pendingOwner) await assertPendingQuotaTx(tx, pendingOwner, stored.sizeBytes, magic.mimeType);

        const [row] = await tx
          .insert(schema.assets)
          .values({
            id: token.assetId,
            spaceId: lockedSpace.id,
            documentId: token.documentId ?? null,
            filename,
            mimeType: magic.mimeType,
            sizeBytes: stored.sizeBytes,
            sha256: stored.sha256,
            storageKey,
            uploadedByType: token.principalType,
            uploadedById: token.principalId,
            uploadedByName: token.principalName,
            pendingOwner,
          })
          .returning();

        return row;
      });
    } catch (error) {
      await driver.delete(storageKey).catch(() => undefined);
      throw error;
    }

    const asset = toAssetItem(inserted, space.slug);
    return { asset, markdownRef: asset.markdownRef };
  });
}
