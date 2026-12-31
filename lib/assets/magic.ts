import { DocsError, type ErrorCode } from '../errors';

export const MAX_ASSET_BYTES = 10 * 1024 * 1024; // 10 MiB (10,485,760 bytes)
export const MAX_MULTIPART_OVERHEAD_BYTES = 256 * 1024; // 256 KiB multipart form framing allowance

export const ALLOWED_ASSET_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
] as const;

export type AllowedAssetMimeType = (typeof ALLOWED_ASSET_MIME_TYPES)[number];
export type AllowedAssetExt = 'png' | 'jpg' | 'webp' | 'gif' | 'avif';

export interface AssetMagicMatch {
  mimeType: AllowedAssetMimeType;
  ext: AllowedAssetExt;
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
): string {
  return `![${sanitizeMarkdownAlt(altOrFilename)}](${buildAssetUrl(spaceSlug, assetId)})`;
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
