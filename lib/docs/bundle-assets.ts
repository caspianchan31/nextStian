import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import {
  ALLOWED_ASSET_MIME_TYPES,
  ASSET_EXT_PATTERN,
  buildAssetUrl,
  detectAssetMagic,
  EXT_BY_MIME,
  isVideoMimeType,
  MAX_IMAGE_BYTES,
  maxBytesForMime,
  sanitizeAssetFilename,
  storageUnavailableError,
  type AllowedAssetMimeType,
} from '../assets/magic';
import { getAssetStorageDriver, writeAssetStream } from '../assets/storage';
import { sanitizeErrorForLog } from '../auth/guard';
import type { ActorInfo } from '../auth/types';
import {
  BUNDLE_ASSETS_DIR,
  MANIFEST_FILE,
  manifestChecksum,
  setChecksum,
  sha256Hex,
  type BundleAsset,
} from '../backup/bundle';
import { schema, type AppDbOrTx } from '../db';
import type { SpaceRow } from '../db/schema';
import { DocsError } from '../errors';
import { PLATFORM_RELEASE } from '../platform/contract';
import { normalizeDocPath } from './paths';

export { BUNDLE_ASSETS_DIR, MANIFEST_FILE };

/** Attachments one export with images may carry. Import accepts the same, so every export can be imported back. */
export const MAX_BUNDLE_ASSET_BYTES = 100 * 1024 * 1024;
export const MAX_BUNDLE_ASSETS = 2000;
/**
 * Largest video an export carries. Import reads one attachment into memory at a time, so larger
 * videos are listed in `assets.skipped` instead and their pages keep the absolute link.
 */
export const MAX_BUNDLE_VIDEO_BYTES = 25 * 1024 * 1024;

const EXPORT_FORMAT = 'nextstian-export';
const EXPORT_FORMAT_VERSION = 1;
const SHA256 = /^[0-9a-f]{64}$/;
const ASSET_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ASSET_KEY = new RegExp(`^([A-Za-z0-9_-]{1,128})\\.(${ASSET_EXT_PATTERN})$`);
const BUNDLE_ASSET_ENTRY = new RegExp(`^(?:[^/]+\\/)?assets\\/[A-Za-z0-9_-]{1,128}\\.(?:${ASSET_EXT_PATTERN})$`);
const VIDEO_ENTRY = /\.(?:mp4|webm|mov)$/;
const MANIFEST_ENTRY = /^(?:[^/]+\/)?manifest\.json$/;
const SKIP_REASONS = ['too_large', 'bundle_limit'] as const;

export interface ExportAsset extends BundleAsset {
  /** `<id>.<ext>`, the file name under `assets/`. */
  key: string;
  id: string;
  filename: string;
  mimeType: AllowedAssetMimeType;
  /** The exported page the image belongs to, or `null` for a space-wide image. */
  page: string | null;
}

/**
 * A linked video left out of the archive: `too_large` is over {@link MAX_BUNDLE_VIDEO_BYTES},
 * `bundle_limit` would take the archive over {@link MAX_BUNDLE_ASSET_BYTES} or {@link MAX_BUNDLE_ASSETS}.
 * Pages keep linking to it at its address in the exported space.
 */
export interface SkippedExportAsset {
  id: string;
  filename: string;
  mimeType: AllowedAssetMimeType;
  bytes: number;
  reason: (typeof SKIP_REASONS)[number];
}

export interface ExportManifest {
  format: typeof EXPORT_FORMAT;
  formatVersion: typeof EXPORT_FORMAT_VERSION;
  createdAt: string;
  appVersion: string;
  space: string;
  docs: number;
  assets: {
    count: number;
    bytes: number;
    /** Same set checksum as the v2.3 backup manifest. */
    sha256: string;
    files: ExportAsset[];
    /** IDs of referenced images whose stored file was already gone. */
    missing: string[];
    /** Videos not in the archive. Absent when none were left out. */
    skipped?: SkippedExportAsset[];
  };
  checksum: string;
}

export function isBundleAssetEntryName(name: string): boolean {
  return BUNDLE_ASSET_ENTRY.test(name);
}

export function isManifestEntryName(name: string): boolean {
  return MANIFEST_ENTRY.test(name);
}

async function* oneChunk(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  yield bytes;
}

/** Largest size one `assets/` entry of an import may have. */
export function maxBundleEntryBytes(name: string): number {
  return VIDEO_ENTRY.test(name) ? MAX_BUNDLE_VIDEO_BYTES : MAX_IMAGE_BYTES;
}

export function assetKeyFor(id: string, mimeType: AllowedAssetMimeType): string {
  return `${id}.${EXT_BY_MIME[mimeType]}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function spaceAssetUrlPattern(spaceSlug: string): RegExp {
  return new RegExp(
    String.raw`(?<![\w.:/-])/api/spaces/${escapeRegExp(spaceSlug)}/assets/([A-Za-z0-9_-]{1,128})(?![\w/-])`,
    'g',
  );
}

const RELATIVE_ASSET_LINK = new RegExp(
  String.raw`(?<![\w./-])((?:\.\.\/)*(?:\.\/)?assets\/([A-Za-z0-9_-]{1,128}\.(?:${ASSET_EXT_PATTERN})))(?![\w-])`,
  'g',
);

/** IDs of this space's images that a page's source links to. Links into other spaces are left alone. */
export function referencedAssetIds(content: string, spaceSlug: string): string[] {
  return [...content.matchAll(spaceAssetUrlPattern(spaceSlug))].map((match) => match[1]);
}

/** The link from a page to `assets/<key>`, relative to the page's folder, so it works after unzipping. */
export function relativeAssetLink(docPath: string, key: string): string {
  return path.posix.relative(path.posix.dirname(docPath), `${BUNDLE_ASSETS_DIR}/${key}`);
}

export function rewriteLinksForExport(
  content: string,
  docPath: string,
  spaceSlug: string,
  keyById: ReadonlyMap<string, string>,
): string {
  return content.replace(spaceAssetUrlPattern(spaceSlug), (whole, id: string) => {
    const key = keyById.get(id);
    return key ? relativeAssetLink(docPath, key) : whole;
  });
}

function rewriteLinksForImport(content: string, docPath: string, urlByKey: ReadonlyMap<string, string>): string {
  const folder = path.posix.dirname(docPath);
  return content.replace(RELATIVE_ASSET_LINK, (whole, link: string, key: string) => {
    const url = urlByKey.get(key);
    if (!url) return whole;
    return path.posix.normalize(path.posix.join(folder, link)) === `${BUNDLE_ASSETS_DIR}/${key}` ? url : whole;
  });
}

export function buildExportManifest(fields: {
  space: string;
  docs: number;
  files: ExportAsset[];
  missing: string[];
  skipped?: SkippedExportAsset[];
}): ExportManifest {
  const files = [...fields.files].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const skipped = [...(fields.skipped ?? [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const body = {
    format: EXPORT_FORMAT,
    formatVersion: EXPORT_FORMAT_VERSION,
    createdAt: new Date().toISOString(),
    appVersion: PLATFORM_RELEASE,
    space: fields.space,
    docs: fields.docs,
    assets: {
      count: files.length,
      bytes: files.reduce((sum, file) => sum + file.bytes, 0),
      sha256: setChecksum(files),
      files,
      missing: [...fields.missing].sort(),
      ...(skipped.length > 0 ? { skipped } : {}),
    },
  } as const;
  return { ...body, checksum: manifestChecksum(body) };
}

function invalidManifest(reason: string): DocsError {
  return new DocsError('bad_request', `${MANIFEST_FILE} is invalid: ${reason}`, {
    errors: [{ path: MANIFEST_FILE, message: reason }],
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Reads a `manifest.json` found in an uploaded ZIP. Returns `null` when the file is not an export
 * manifest (any other `manifest.json` is ignored, as before). Throws when it is one but was edited or damaged.
 */
export function parseExportManifest(text: string): ExportManifest | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.format !== EXPORT_FORMAT) return null;
  if (raw.formatVersion !== EXPORT_FORMAT_VERSION) {
    throw invalidManifest(`format version ${String(raw.formatVersion)} is not supported by this release`);
  }
  if (raw.checksum !== manifestChecksum(raw)) {
    throw invalidManifest('it was changed after export (checksum does not match)');
  }
  const assets = raw.assets;
  if (!isRecord(assets) || !Array.isArray(assets.files) || !Array.isArray(assets.missing)) {
    throw invalidManifest('the image list is missing');
  }
  if (assets.files.length > MAX_BUNDLE_ASSETS) {
    throw invalidManifest(`more than ${MAX_BUNDLE_ASSETS} images`);
  }

  const files: ExportAsset[] = [];
  const seenKeys = new Set<string>();
  let total = 0;
  for (const item of assets.files) {
    if (!isRecord(item)) throw invalidManifest('an image entry is not an object');
    const { key, id, filename, mimeType, bytes, sha256, page } = item;
    const keyMatch = typeof key === 'string' ? ASSET_KEY.exec(key) : null;
    if (!keyMatch || typeof id !== 'string' || !ASSET_ID.test(id) || keyMatch[1] !== id) {
      throw invalidManifest(`image "${String(key)}" has an invalid name`);
    }
    if (seenKeys.has(key as string)) throw invalidManifest(`image "${key}" is listed twice`);
    seenKeys.add(key as string);
    if (
      typeof mimeType !== 'string' ||
      !(ALLOWED_ASSET_MIME_TYPES as readonly string[]).includes(mimeType) ||
      EXT_BY_MIME[mimeType as AllowedAssetMimeType] !== keyMatch[2]
    ) {
      throw invalidManifest(`image "${key}" has an unsupported type`);
    }
    const maxBytes = isVideoMimeType(mimeType) ? MAX_BUNDLE_VIDEO_BYTES : MAX_IMAGE_BYTES;
    if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes < 1 || bytes > maxBytes) {
      throw invalidManifest(`image "${key}" has an invalid size`);
    }
    if (typeof sha256 !== 'string' || !SHA256.test(sha256)) {
      throw invalidManifest(`image "${key}" has an invalid checksum`);
    }
    if (typeof filename !== 'string' || filename.length > 255 || filename.includes('\0')) {
      throw invalidManifest(`image "${key}" has an invalid file name`);
    }
    let pagePath: string | null = null;
    if (page !== null && page !== undefined) {
      if (typeof page !== 'string') throw invalidManifest(`image "${key}" names an invalid page`);
      try {
        pagePath = normalizeDocPath(page);
      } catch {
        throw invalidManifest(`image "${key}" names an invalid page`);
      }
    }
    total += bytes;
    files.push({
      key: key as string,
      id,
      filename,
      mimeType: mimeType as AllowedAssetMimeType,
      bytes,
      sha256,
      page: pagePath,
    });
  }
  if (total > MAX_BUNDLE_ASSET_BYTES) {
    throw invalidManifest(`images exceed the ${MAX_BUNDLE_ASSET_BYTES / (1024 * 1024)} MiB limit`);
  }
  if (assets.count !== files.length || assets.sha256 !== setChecksum(files)) {
    throw invalidManifest('the image list does not match its count or checksum');
  }
  if (assets.skipped !== undefined) parseSkipped(assets.skipped);
  return raw as unknown as ExportManifest;
}

function parseSkipped(value: unknown): SkippedExportAsset[] {
  if (!Array.isArray(value) || value.length > MAX_BUNDLE_ASSETS) throw invalidManifest('the skipped video list is invalid');
  return value.map((item) => {
    if (
      !isRecord(item) ||
      typeof item.id !== 'string' ||
      !ASSET_ID.test(item.id) ||
      typeof item.filename !== 'string' ||
      item.filename.length > 255 ||
      item.filename.includes('\0') ||
      !isVideoMimeType(item.mimeType) ||
      typeof item.bytes !== 'number' ||
      !Number.isInteger(item.bytes) ||
      item.bytes < 1 ||
      !(SKIP_REASONS as readonly unknown[]).includes(item.reason)
    ) {
      throw invalidManifest('a skipped video entry is invalid');
    }
    return item as unknown as SkippedExportAsset;
  });
}

/** Videos the export left out, as listed in its manifest. */
export function skippedBundleAssets(manifest: ExportManifest): SkippedExportAsset[] {
  return manifest.assets.skipped ?? [];
}

/** Reads image files from the uploaded archive, one at a time, by their path under the bundle root. */
export interface BundleFileReader {
  size(relPath: string): number | undefined;
  read(relPath: string): Uint8Array;
}

export interface BundleInput {
  manifest: ExportManifest;
  files: BundleFileReader;
}

interface PlannedAsset {
  file: ExportAsset;
  id: string;
  storageKey: string;
  reused: boolean;
}

export interface BundleAssetPlan {
  /** Images the import makes available: newly stored plus ones the space already had. */
  readonly count: number;
  rewrite(docPath: string, content: string): string;
  /** Stores the new image files. Runs after the pages pass validation and before the transaction. */
  upload(): Promise<void>;
  insert(tx: AppDbOrTx, actor: ActorInfo): Promise<boolean>;
  /** Removes files stored by `upload` when the import does not commit. */
  rollback(): Promise<void>;
}

/**
 * Checks the archive against its manifest and decides, per image, whether the space already holds
 * the same file (same checksum and page) or needs a new one. Reads no image bytes yet.
 */
export async function planBundleAssets(db: AppDbOrTx, space: SpaceRow, bundle: BundleInput): Promise<BundleAssetPlan> {
  const files = bundle.manifest.assets.files;
  const problems: Array<{ path: string; message: string }> = [];
  for (const file of files) {
    const entry = `${BUNDLE_ASSETS_DIR}/${file.key}`;
    const size = bundle.files.size(entry);
    if (size === undefined) problems.push({ path: entry, message: 'Listed in manifest.json but missing from the ZIP' });
    else if (size !== file.bytes) problems.push({ path: entry, message: 'Size differs from manifest.json' });
  }
  if (problems.length > 0) {
    throw new DocsError('bad_request', 'Images in the ZIP do not match manifest.json', { errors: problems });
  }

  const liveDocs = await db
    .select({ id: schema.documents.id, path: schema.documents.path })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)));
  const docIdByPath = new Map(liveDocs.map((doc) => [doc.path.toLowerCase(), doc.id]));
  const hashes = [...new Set(files.map((file) => file.sha256))];
  const existing = hashes.length
    ? await db
        .select({
          id: schema.assets.id,
          sha256: schema.assets.sha256,
          mimeType: schema.assets.mimeType,
          documentId: schema.assets.documentId,
        })
        .from(schema.assets)
        .where(
          and(
            eq(schema.assets.spaceId, space.id),
            isNull(schema.assets.deletedAt),
            isNull(schema.assets.pendingOwner),
            isNull(schema.assets.pagePurgedAt),
            inArray(schema.assets.sha256, hashes),
          ),
        )
        .orderBy(schema.assets.createdAt, schema.assets.id)
    : [];

  const planned: PlannedAsset[] = files.map((file) => {
    const pageId = file.page ? docIdByPath.get(file.page.toLowerCase()) : undefined;
    const match =
      file.page && !pageId
        ? undefined
        : existing.find(
            (row) =>
              row.sha256 === file.sha256 &&
              row.mimeType === file.mimeType &&
              (row.documentId ?? null) === (file.page ? pageId : null),
          );
    if (match) return { file, id: match.id, storageKey: '', reused: true };
    const id = `ast_${randomBytes(8).toString('hex')}`;
    return { file, id, storageKey: `${space.id}/${assetKeyFor(id, file.mimeType)}`, reused: false };
  });
  const urlByKey = new Map(planned.map((item) => [item.file.key, buildAssetUrl(space.slug, item.id)]));
  const stored: string[] = [];

  return {
    count: planned.length,
    rewrite: (docPath, content) => rewriteLinksForImport(content, docPath, urlByKey),
    async upload() {
      const driver = getAssetStorageDriver();
      for (const item of planned) {
        if (item.reused) continue;
        const entry = `${BUNDLE_ASSETS_DIR}/${item.file.key}`;
        const bytes = bundle.files.read(entry);
        if (bytes.byteLength !== item.file.bytes || sha256Hex(bytes) !== item.file.sha256) {
          throw new DocsError('bad_request', `Image "${entry}" does not match manifest.json`, {
            errors: [{ path: entry, message: 'Checksum differs from manifest.json' }],
          });
        }
        let magic;
        try {
          magic = detectAssetMagic(bytes);
          if (bytes.byteLength > Math.min(maxBytesForMime(magic.mimeType), maxBundleEntryBytes(entry))) {
            throw new Error(`File exceeds the size limit for ${magic.mimeType}`);
          }
        } catch (error) {
          throw new DocsError('bad_request', `Image "${entry}" is not a supported image or video`, {
            errors: [{ path: entry, message: (error as Error).message }],
          });
        }
        if (magic.mimeType !== item.file.mimeType) {
          throw new DocsError('bad_request', `Image "${entry}" does not match its listed type`, {
            errors: [{ path: entry, message: 'File content differs from the listed image type' }],
          });
        }
        try {
          if (isVideoMimeType(magic.mimeType)) {
            await writeAssetStream(driver, item.storageKey, oneChunk(bytes), magic.mimeType, { sizeHint: bytes.byteLength });
          } else {
            await driver.put(item.storageKey, bytes, magic.mimeType);
          }
        } catch (error) {
          if (error instanceof DocsError) throw error;
          console.error('[import] storage_put_failed', sanitizeErrorForLog(error));
          throw storageUnavailableError('upload');
        }
        stored.push(item.storageKey);
      }
    },
    async insert(tx, actor) {
      const fresh = planned.filter((item) => !item.reused);
      if (fresh.length === 0) return false;
      const docs = await tx
        .select({ id: schema.documents.id, path: schema.documents.path })
        .from(schema.documents)
        .where(and(eq(schema.documents.spaceId, space.id), isNull(schema.documents.deletedAt)));
      const idByPath = new Map(docs.map((doc) => [doc.path.toLowerCase(), doc.id]));
      await tx.insert(schema.assets).values(
        fresh.map((item) => ({
          id: item.id,
          spaceId: space.id,
          documentId: item.file.page ? (idByPath.get(item.file.page.toLowerCase()) ?? null) : null,
          filename: sanitizeAssetFilename(item.file.filename, EXT_BY_MIME[item.file.mimeType]),
          mimeType: item.file.mimeType,
          sizeBytes: item.file.bytes,
          sha256: item.file.sha256,
          storageKey: item.storageKey,
          uploadedByType: actor.type,
          uploadedById: actor.id,
          uploadedByName: actor.name,
        })),
      );
      return true;
    },
    async rollback() {
      if (stored.length === 0) return;
      const driver = getAssetStorageDriver();
      for (const key of stored.splice(0)) await driver.delete(key).catch(() => undefined);
    },
  };
}
