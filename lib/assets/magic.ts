import { DocsError, type ErrorCode } from '../errors';

/** Largest image. Videos have their own limit, see {@link maxVideoBytes}. */
export const MAX_ASSET_BYTES = 10 * 1024 * 1024; // 10 MiB (10,485,760 bytes)
export const MAX_IMAGE_BYTES = MAX_ASSET_BYTES;
export const MAX_MULTIPART_OVERHEAD_BYTES = 256 * 1024; // 256 KiB multipart form framing allowance
/** Default largest video, `NEXTSTIAN_ASSET_MAX_VIDEO_MB` changes it. */
export const DEFAULT_MAX_VIDEO_MB = 500;
/** `size_bytes` is a 32-bit integer column. */
export const MAX_VIDEO_MB_CEILING = 2047;
/** Bytes read from the start of an upload to tell its type. */
export const MAGIC_SNIFF_BYTES = 4096;

export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
] as const;

export const ALLOWED_VIDEO_MIME_TYPES = ['video/mp4', 'video/webm', 'video/quicktime'] as const;

export const ALLOWED_ASSET_MIME_TYPES = [...ALLOWED_IMAGE_MIME_TYPES, ...ALLOWED_VIDEO_MIME_TYPES] as const;

export type AllowedAssetMimeType = (typeof ALLOWED_ASSET_MIME_TYPES)[number];
export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];
export type AllowedVideoMimeType = (typeof ALLOWED_VIDEO_MIME_TYPES)[number];
export type AllowedAssetExt = 'png' | 'jpg' | 'webp' | 'gif' | 'avif' | 'mp4' | 'webm' | 'mov';
export type AssetKind = 'image' | 'video';

export const EXT_BY_MIME: Record<AllowedAssetMimeType, AllowedAssetExt> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
};

/** File extensions stored objects and bundle entries may have, for patterns. */
export const ASSET_EXT_PATTERN = 'png|jpg|webp|gif|avif|mp4|webm|mov';

export interface AssetMagicMatch {
  mimeType: AllowedAssetMimeType;
  ext: AllowedAssetExt;
}

export function isVideoMimeType(value: unknown): value is AllowedVideoMimeType {
  return typeof value === 'string' && (ALLOWED_VIDEO_MIME_TYPES as readonly string[]).includes(value);
}

export function assetKindOf(mimeType: string): AssetKind {
  return isVideoMimeType(mimeType) ? 'video' : 'image';
}

/** `NEXTSTIAN_ASSET_MAX_VIDEO_MB`, default 500, at most 2047. */
export function maxVideoBytes(): number {
  const raw = process.env.NEXTSTIAN_ASSET_MAX_VIDEO_MB?.trim();
  let mb = DEFAULT_MAX_VIDEO_MB;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      mb = Math.min(parsed, MAX_VIDEO_MB_CEILING);
    } else {
      console.error(`[assets] NEXTSTIAN_ASSET_MAX_VIDEO_MB must be a whole number of MiB; using ${DEFAULT_MAX_VIDEO_MB}`);
    }
  }
  return mb * 1024 * 1024;
}

/** The size limit for a file of this type. */
export function maxBytesForMime(mimeType: string): number {
  return isVideoMimeType(mimeType) ? maxVideoBytes() : MAX_IMAGE_BYTES;
}

/** The largest file of any accepted type. */
export function maxUploadBytes(): number {
  return Math.max(MAX_IMAGE_BYTES, maxVideoBytes());
}

/**
 * Specialized DocsError subclass for HTTP statuses not present in core ErrorCode
 * (410 Gone for expired/used upload tokens, 413 Payload Too Large, 503 when the store is unreachable).
 */
export class AssetStatusError extends DocsError {
  readonly httpStatus: 410 | 413 | 415 | 503;
  readonly errorKey: string;

  constructor(
    httpStatus: 410 | 413 | 415 | 503,
    errorKey: string,
    code: ErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(code, message, details);
    this.name = 'AssetStatusError';
    this.httpStatus = httpStatus;
    this.errorKey = errorKey;
  }

  override get status(): number {
    return this.httpStatus;
  }

  override toJSON() {
    return { error: this.errorKey as ErrorCode, message: this.message, ...this.details };
  }
}

export function payloadTooLargeError(maxBytes = MAX_ASSET_BYTES): AssetStatusError {
  return new AssetStatusError(
    413,
    'payload_too_large',
    'bad_request',
    `Uploaded file exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB size limit`,
    { maxBytes },
  );
}

export function tokenGoneError(
  reason: 'token_used' | 'token_expired',
  message: string,
): AssetStatusError {
  return new AssetStatusError(410, reason, 'bad_request', message);
}

/** The store could not be reached. Uploads say nothing was saved so clients can retry safely. */
export function storageUnavailableError(action: 'upload' | 'read'): AssetStatusError {
  const message =
    action === 'upload'
      ? 'Asset storage is unavailable. Nothing was saved, try again later'
      : 'Asset storage is unavailable, try again later';
  return new AssetStatusError(503, 'storage_unavailable', 'bad_request', message);
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(bytes[offset + i] ?? 0);
  }
  return out;
}

function isPng(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

function isJpeg(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function isWebp(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x45 && // E
    bytes[10] === 0x42 && // B
    bytes[11] === 0x50 // P
  );
}

function isGif(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 6) return false;
  const header = readAscii(bytes, 0, 6);
  return header === 'GIF87a' || header === 'GIF89a';
}

function isAvif(bytes: Uint8Array): boolean {
  // Minimal ISOBMFF ftyp box: 4-byte size + 4-byte 'ftyp' + 4-byte major_brand + 4-byte minor_version
  if (bytes.byteLength < 16) return false;
  if (
    bytes[4] !== 0x66 || // f
    bytes[5] !== 0x74 || // t
    bytes[6] !== 0x79 || // y
    bytes[7] !== 0x70 // p
  ) {
    return false;
  }

  const boxSize =
    ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;

  let boxEnd: number;
  if (boxSize === 0) {
    boxEnd = Math.min(bytes.byteLength, 1024);
  } else if (boxSize >= 16 && boxSize <= bytes.byteLength) {
    boxEnd = Math.min(boxSize, 1024);
  } else {
    return false;
  }

  const majorBrand = readAscii(bytes, 8, 4);
  if (majorBrand === 'avif' || majorBrand === 'avis') {
    return true;
  }

  for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
    const brand = readAscii(bytes, offset, 4);
    if (brand === 'avif' || brand === 'avis') {
      return true;
    }
  }

  return false;
}

const MP4_BRANDS = new Set([
  'isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9',
  'mp41', 'mp42', 'mp71', 'avc1', 'hvc1', 'hev1', 'av01', 'dash', 'cmfc', 'cmf2',
  'M4V ', 'M4VH', 'M4VP', 'f4v ', 'mmp4', 'msnv', 'MSNV', 'XAVC', 'nvr1',
]);
/** Brands of HEIF/AVIF still images, which also start with `ftyp`. */
const STILL_IMAGE_BRANDS = new Set(['mif1', 'msf1', 'heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'avif', 'avis', 'miaf', 'avci', 'avcs', 'jpeg', 'jpgs']);
/** Top-level atoms an old QuickTime file may start with instead of `ftyp`. */
const QUICKTIME_LEADING_ATOMS = new Set(['moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);

function uint32At(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

/** MP4 or QuickTime (ISO base media file format), told apart by the `ftyp` brands. */
function isoVideoType(bytes: Uint8Array): 'video/mp4' | 'video/quicktime' | null {
  if (bytes.byteLength < 12) return null;
  const atom = readAscii(bytes, 4, 4);
  const size = uint32At(bytes, 0);
  if (atom !== 'ftyp') {
    return QUICKTIME_LEADING_ATOMS.has(atom) && (size === 1 || size >= 8) ? 'video/quicktime' : null;
  }
  if (size < 16 && size !== 0) return null;
  const end = Math.min(size === 0 ? bytes.byteLength : size, bytes.byteLength, 1024);
  const major = readAscii(bytes, 8, 4);
  const brands = [major];
  for (let offset = 16; offset + 4 <= end; offset += 4) brands.push(readAscii(bytes, offset, 4));
  if (brands.some((brand) => STILL_IMAGE_BRANDS.has(brand))) return null;
  if (major === 'qt  ') return 'video/quicktime';
  if (MP4_BRANDS.has(major)) return 'video/mp4';
  if (brands.some((brand) => MP4_BRANDS.has(brand))) return 'video/mp4';
  if (brands.includes('qt  ')) return 'video/quicktime';
  return null;
}

/** EBML header whose DocType is `webm`. Matroska files that are not WebM are refused. */
function isWebm(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 8 || bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) {
    return false;
  }
  const limit = Math.min(bytes.byteLength, 128);
  for (let offset = 4; offset + 3 < limit; offset += 1) {
    if (bytes[offset] !== 0x42 || bytes[offset + 1] !== 0x82) continue;
    const sizeByte = bytes[offset + 2];
    let width = 1;
    while (width <= 8 && !(sizeByte & (0x80 >> (width - 1)))) width += 1;
    if (width > 8) return false;
    let length = sizeByte & (0xff >> width);
    for (let i = 1; i < width; i += 1) length = length * 256 + (bytes[offset + 2 + i] ?? 0);
    const start = offset + 2 + width;
    return length === 4 && readAscii(bytes, start, 4) === 'webm';
  }
  return false;
}

function looksLikeMarkupOrScript(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.byteLength, 512);
  let text = '';
  for (let i = 0; i < sampleLen; i += 1) {
    const b = bytes[i];
    if (b === 0) return false;
    text += String.fromCharCode(b);
  }
  const trimmed = text.replace(/^\uFEFF/, '').trimStart().toLowerCase();
  return (
    trimmed.startsWith('<svg') ||
    trimmed.startsWith('<?xml') ||
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<script') ||
    trimmed.includes('<svg')
  );
}

/**
 * Strictly determines image MIME type from raw magic bytes alone.
 * Never trusts Content-Type headers or filename extensions.
 * Rejects empty files (400), >10 MiB files (413), SVG, HTML, scripts, and all non-raster formats (400).
 */
export function detectImageMagic(bytes: Uint8Array): AssetMagicMatch {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new DocsError('bad_request', 'Uploaded file is empty');
  }
  if (bytes.byteLength > MAX_ASSET_BYTES) {
    throw payloadTooLargeError(MAX_ASSET_BYTES);
  }

  if (isPng(bytes)) return { mimeType: 'image/png', ext: 'png' };
  if (isJpeg(bytes)) return { mimeType: 'image/jpeg', ext: 'jpg' };
  if (isWebp(bytes)) return { mimeType: 'image/webp', ext: 'webp' };
  if (isGif(bytes)) return { mimeType: 'image/gif', ext: 'gif' };
  if (isAvif(bytes)) return { mimeType: 'image/avif', ext: 'avif' };

  if (looksLikeMarkupOrScript(bytes)) {
    throw new DocsError(
      'bad_request',
      'Unsupported file format: SVG, XML, HTML, and scripts are not allowed. Upload PNG, JPEG, WebP, GIF, or AVIF.',
    );
  }

  throw new DocsError(
    'bad_request',
    'Unsupported file format. Only PNG, JPEG, WebP, GIF, and AVIF images are allowed.',
  );
}

/**
 * Image or video type from the first bytes of a file (at least {@link MAGIC_SNIFF_BYTES} when the
 * file is that long). Never trusts Content-Type headers or filename extensions. Does not check size:
 * callers apply {@link maxBytesForMime} while the file streams in.
 */
export function detectAssetMagic(head: Uint8Array): AssetMagicMatch {
  if (!(head instanceof Uint8Array) || head.byteLength === 0) {
    throw new DocsError('bad_request', 'Uploaded file is empty');
  }
  if (isPng(head)) return { mimeType: 'image/png', ext: 'png' };
  if (isJpeg(head)) return { mimeType: 'image/jpeg', ext: 'jpg' };
  if (isWebp(head)) return { mimeType: 'image/webp', ext: 'webp' };
  if (isGif(head)) return { mimeType: 'image/gif', ext: 'gif' };
  if (isAvif(head)) return { mimeType: 'image/avif', ext: 'avif' };
  const iso = isoVideoType(head);
  if (iso === 'video/mp4') return { mimeType: 'video/mp4', ext: 'mp4' };
  if (iso === 'video/quicktime') return { mimeType: 'video/quicktime', ext: 'mov' };
  if (isWebm(head)) return { mimeType: 'video/webm', ext: 'webm' };

  if (looksLikeMarkupOrScript(head)) {
    throw new DocsError(
      'bad_request',
      'Unsupported file format: SVG, XML, HTML, and scripts are not allowed. Upload PNG, JPEG, WebP, GIF, AVIF, MP4, WebM, or MOV.',
    );
  }
  throw new DocsError(
    'bad_request',
    'Unsupported file format. Only PNG, JPEG, WebP, GIF, and AVIF images and MP4, WebM, and MOV videos are allowed.',
  );
}

export function isAllowedAssetMimeType(value: unknown): value is AllowedAssetMimeType {
  return (
    typeof value === 'string' &&
    (ALLOWED_ASSET_MIME_TYPES as readonly string[]).includes(value)
  );
}

/**
 * Strips path separators, NUL bytes, control characters, and quotes from a user-supplied filename.
 * Prevents path traversal and HTTP header injection.
 */
export function sanitizeAssetFilename(raw: string, fallbackExt?: AllowedAssetExt): string {
  const fallback = fallbackExt ? `asset.${fallbackExt}` : 'asset';
  if (typeof raw !== 'string') return fallback;

  // Strip NUL and ASCII control chars first, then isolate the final path segment.
  const withoutControls = raw.replace(/[\u0000-\u001f\u007f]/g, '');
  const segments = withoutControls.split(/[/\\]+/).filter((part) => part.length > 0);
  const basename = segments[segments.length - 1] ?? '';

  // Remove quotes, semicolons, angle brackets, backticks, and unsafe filename characters.
  const cleaned = basename
    .replace(/["'`;<>|:*?\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .trim();

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }

  if (cleaned.length <= 120) {
    return cleaned;
  }

  // Preserve short extension when truncating long filenames.
  const dotIdx = cleaned.lastIndexOf('.');
  if (dotIdx > 0 && cleaned.length - dotIdx <= 12) {
    const extPart = cleaned.slice(dotIdx);
    const stemPart = cleaned.slice(0, 120 - extPart.length).trimEnd();
    return stemPart ? `${stemPart}${extPart}` : fallback;
  }

  return cleaned.slice(0, 120).trimEnd() || fallback;
}

/**
 * Produces a strictly printable-ASCII, header-safe filename for `Content-Disposition: inline; filename="..."`.
 */
export function contentDispositionFilename(filename: string): string {
  const sanitized = sanitizeAssetFilename(filename)
    .replace(/[^\x20-\x7e]/g, '-')
    .replace(/["\\;/]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
    .trim();
  return sanitized || 'asset';
}

/**
 * Sanitizes Markdown image alt text by stripping control/newline chars and escaping brackets/backslashes.
 */
export function sanitizeMarkdownAlt(raw: string): string {
  if (typeof raw !== 'string') return 'image';
  const cleaned = raw
    .replace(/\0/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  if (!cleaned) return 'image';
  return cleaned.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

export function buildAssetUrl(spaceSlug: string, assetId: string): string {
  return `/api/spaces/${spaceSlug}/assets/${assetId}`;
}

export function buildAssetMarkdownRef(
  spaceSlug: string,
  assetId: string,
  altOrFilename: string,
  mimeType?: string,
): string {
  if (mimeType && isVideoMimeType(mimeType)) {
    return buildVideoRef(buildAssetUrl(spaceSlug, assetId), altOrFilename);
  }
  return `![${sanitizeMarkdownAlt(altOrFilename)}](${buildAssetUrl(spaceSlug, assetId)})`;
}

/** A title safe inside a double-quoted MDX attribute. */
export function sanitizeVideoTitle(raw: string): string {
  if (typeof raw !== 'string') return 'video';
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/["<>{}\\`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160)
    .trim();
  return cleaned || 'video';
}

/** The MDX that plays a video: `<Video src="..." title="..." />`. Pages must be `.mdx`. */
export function buildVideoRef(url: string, title: string): string {
  return `<Video src="${url}" title="${sanitizeVideoTitle(title)}" />`;
}

/**
 * Checks the declared Content-Length header before reading a request body.
 * Throws HTTP 413 immediately when declared length exceeds `maxBytes`.
 */
export function assertContentLengthWithin(
  headers: Headers,
  maxBytes: number,
  reportedLimitBytes = MAX_ASSET_BYTES,
): void {
  const raw = headers.get('content-length');
  if (!raw) return;
  const parsed = Number(raw.trim());
  if (Number.isFinite(parsed) && parsed > maxBytes) {
    throw payloadTooLargeError(reportedLimitBytes);
  }
}

/**
 * Reads a Request body incrementally while enforcing a hard byte ceiling so oversized
 * chunked uploads are aborted immediately with HTTP 413 instead of buffering unbounded memory.
 */
export async function readBoundedRequestBytes(
  request: Request,
  maxBytes: number,
  reportedLimitBytes = MAX_ASSET_BYTES,
): Promise<Uint8Array> {
  assertContentLengthWithin(request.headers, maxBytes, reportedLimitBytes);

  if (!request.body) {
    const buf = new Uint8Array(await request.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw payloadTooLargeError(reportedLimitBytes);
    }
    return buf;
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw payloadTooLargeError(reportedLimitBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}
