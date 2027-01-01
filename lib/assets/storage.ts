import { createHash, createHmac, randomBytes } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DocsError } from '../errors';
import { AssetReadCache, assetCacheMaxBytes, CachingAssetStorageDriver } from './cache';

/** Inclusive byte range, like an HTTP `Range: bytes=start-end` header. */
export interface AssetByteRange {
  start: number;
  end: number;
}

export interface AssetReadStream {
  body: ReadableStream<Uint8Array>;
  /** Size of the whole stored object. */
  size: number;
  /** The part `body` holds, when a range was asked for. */
  range?: AssetByteRange;
}

export interface AssetPutStreamOptions {
  /** Expected size when known up front, for choosing single or multipart upload. */
  sizeHint?: number;
  signal?: AbortSignal;
}

export interface AssetStorageDriver {
  /** Whole object in memory. Use only for images and other small objects. */
  put(key: string, bytes: Uint8Array, mimeType: string): Promise<void>;
  /** Whole object in memory. Use only for images and other small objects, else {@link getStream}. */
  get(key: string): Promise<Uint8Array | null>;
  /** Stores an object while it is read, holding at most a few MiB at a time. */
  putStream?(key: string, body: AsyncIterable<Uint8Array>, mimeType: string, options?: AssetPutStreamOptions): Promise<void>;
  /** Reads an object, or the inclusive `range` of it, as a stream. `null` when it does not exist. */
  getStream?(key: string, range?: AssetByteRange): Promise<AssetReadStream | null>;
  delete(key: string): Promise<void>;
  /** Drops any locally cached copy without touching the stored object. */
  evict?(key: string): Promise<void>;
  /** Throws when the store cannot be reached. Must stop when `signal` aborts. */
  probe?(signal: AbortSignal): Promise<void>;
  /** Aborts this app's unfinished multipart uploads started before `startedBefore`. Returns how many. */
  abortStaleUploads?(startedBefore: Date): Promise<number>;
}

export interface S3StorageConfig {
  bucket: string;
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

const SAFE_KEY_SEGMENT = /^[a-zA-Z0-9._-]+$/;
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const S3_REQUEST_TIMEOUT_MS = 30_000;
/** Objects up to this size go up in one PUT, larger ones in parts of this size. */
export const S3_PART_BYTES = 8 * 1024 * 1024;
const S3_PART_TIMEOUT_MS = 120_000;
/** Some gateways copy the whole object to their backend while completing, about 60 ms per MiB. */
const S3_COMPLETE_MIN_TIMEOUT_MS = 60_000;
const S3_COMPLETE_MS_PER_MIB = 200;
/** A download may pause this long between chunks before the store request is dropped. */
const S3_READ_IDLE_TIMEOUT_MS = 60_000;
const PROBE_KEY = 'nextstian-health/probe';
/** Keys this app writes (`<spaceId>/<assetId>.<ext>`); other unfinished uploads in the bucket are left alone. */
const APP_ASSET_KEY = /^[A-Za-z0-9_-]+\/ast_[0-9a-f]{16}\.(?:mp4|webm|mov|png|jpg|webp|gif|avif)$/;
const LIST_UPLOADS_MAX_PAGES = 50;

/**
 * Validates an asset storage key to prevent path traversal, NUL injection, or illegal characters.
 * Expected format: `<spaceId>/<assetId>.<ext>`.
 */
export function validateStorageKey(key: string): string {
  if (
    typeof key !== 'string' ||
    key.length === 0 ||
    key.length > 256 ||
    key.includes('\0') ||
    key.includes('\\') ||
    key.startsWith('/') ||
    key.endsWith('/')
  ) {
    throw new DocsError('bad_request', 'Invalid asset storage key');
  }

  const segments = key.split('/');
  for (const segment of segments) {
    if (
      segment.length === 0 ||
      segment === '.' ||
      segment === '..' ||
      !SAFE_KEY_SEGMENT.test(segment)
    ) {
      throw new DocsError('bad_request', 'Invalid asset storage key');
    }
  }
  return segments.join('/');
}

/**
 * Resolves the local disk root directory for uploaded assets:
 * `NEXTSTIAN_ASSETS_DIR` else `<NEXTSTIAN_DATA_DIR || <cwd>/.nextstian>/assets`.
 */
export function resolveAssetsDir(): string {
  const explicit = process.env.NEXTSTIAN_ASSETS_DIR?.trim();
  if (explicit) {
    return path.resolve(explicit);
  }
  const baseDataDir = process.env.NEXTSTIAN_DATA_DIR?.trim()
    ? path.resolve(process.env.NEXTSTIAN_DATA_DIR.trim())
    : path.join(process.cwd(), '.nextstian');
  return path.join(baseDataDir, 'assets');
}

function resolveSafeLocalPath(rootDir: string, key: string): string {
  const cleanKey = validateStorageKey(key);
  const resolvedRoot = path.resolve(rootDir);
  const fullPath = path.resolve(resolvedRoot, cleanKey);
  const rel = path.relative(resolvedRoot, fullPath);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new DocsError('bad_request', 'Asset storage key escapes root directory');
  }
  return fullPath;
}

async function renameIntoPlace(tempPath: string, filePath: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tempPath, filePath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

async function writeBytesAtomic(filePath: string, bytes: Uint8Array): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tempPath, bytes);
  await renameIntoPlace(tempPath, filePath);
}

async function writeStreamAtomic(filePath: string, body: AsyncIterable<Uint8Array>, signal?: AbortSignal): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await pipeline(Readable.from(body), createWriteStream(tempPath), signal ? { signal } : {});
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await renameIntoPlace(tempPath, filePath);
}

/** Temp files written by {@link writeBytesAtomic} and {@link writeStreamAtomic}. */
const TEMP_FILE = /\.[0-9a-f]{12}\.tmp$/;
export const STALE_TEMP_FILE_MS = 60 * 60 * 1000;

/**
 * Removes temp files older than `olderThanMs` under `rootDir`, left behind when the process stopped
 * in the middle of a write. A write in progress keeps touching its file, so it is not removed.
 */
export async function removeStaleTempFiles(
  rootDir: string,
  olderThanMs = STALE_TEMP_FILE_MS,
  now = Date.now(),
): Promise<number> {
  let removed = 0;
  const walk = async (dir: string) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && TEMP_FILE.test(entry.name)) {
        const info = await stat(full).catch(() => null);
        if (info && now - info.mtimeMs > olderThanMs) {
          await rm(full, { force: true });
          removed += 1;
        }
      }
    }
  };
  await walk(path.resolve(rootDir));
  return removed;
}

function nodeToWebStream(stream: Readable): ReadableStream<Uint8Array> {
  return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>;
}

export class LocalAssetStorageDriver implements AssetStorageDriver {
  readonly rootDir: string;

  constructor(rootDir?: string) {
    this.rootDir = path.resolve(/*turbopackIgnore: true*/ rootDir ?? resolveAssetsDir());
  }

  async put(key: string, bytes: Uint8Array, _mimeType: string): Promise<void> {
    const fullPath = resolveSafeLocalPath(this.rootDir, key);
    await writeBytesAtomic(fullPath, bytes);
  }

  async putStream(
    key: string,
    body: AsyncIterable<Uint8Array>,
    _mimeType: string,
    options?: AssetPutStreamOptions,
  ): Promise<void> {
    const fullPath = resolveSafeLocalPath(this.rootDir, key);
    await writeStreamAtomic(fullPath, body, options?.signal);
  }

  async getStream(key: string, range?: AssetByteRange): Promise<AssetReadStream | null> {
    const fullPath = resolveSafeLocalPath(this.rootDir, key);
    let size: number;
    try {
      size = (await stat(fullPath)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    if (range && (range.start < 0 || range.end < range.start || range.end >= size)) {
      throw new Error('Requested range is outside the stored object');
    }
    const stream = createReadStream(fullPath, range ? { start: range.start, end: range.end } : {});
    return { body: nodeToWebStream(stream), size, ...(range ? { range } : {}) };
  }

  async get(key: string): Promise<Uint8Array | null> {
    const fullPath = resolveSafeLocalPath(this.rootDir, key);
    try {
      const buf = await readFile(fullPath);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    const fullPath = resolveSafeLocalPath(this.rootDir, key);
    await rm(fullPath, { force: true });
  }

  async probe(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
    await access(this.rootDir, constants.R_OK | constants.W_OK);
  }
}

function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeRfc3986(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timeStamp = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return {
    amzDate: `${dateStamp}T${timeStamp}Z`,
    dateStamp,
  };
}

function withTimeout(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function escapeXmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Text of the first `<name>` element in `xml`, decoded; empty when there is none. */
function xmlField(xml: string, name: string): string {
  const match = new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(xml);
  return match ? decodeXmlText(match[1]) : '';
}

/** The `<Upload>` entries of a ListMultipartUploads response. */
export function parseMultipartUploads(xml: string): Array<{ key: string; uploadId: string; initiated: string }> {
  const uploads: Array<{ key: string; uploadId: string; initiated: string }> = [];
  for (const match of xml.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)) {
    const key = xmlField(match[1], 'Key');
    const uploadId = xmlField(match[1], 'UploadId');
    if (key && uploadId) uploads.push({ key, uploadId, initiated: xmlField(match[1], 'Initiated') });
  }
  return uploads;
}

/**
 * Regroups a byte stream into pieces of exactly `size` bytes, the last one shorter. A full piece is
 * handed on once the next bytes arrive, so `last` is known without reading another whole piece.
 */
export async function* chunkInto(
  body: AsyncIterable<Uint8Array>,
  size: number,
): AsyncGenerator<{ bytes: Uint8Array<ArrayBuffer>; last: boolean }> {
  let buffer: Uint8Array<ArrayBuffer> | null = null;
  let filled = 0;
  let full: Uint8Array<ArrayBuffer> | null = null;
  for await (const chunk of body) {
    let offset = 0;
    while (offset < chunk.byteLength) {
      if (full) {
        yield { bytes: full, last: false };
        full = null;
      }
      buffer ??= new Uint8Array(size);
      const take = Math.min(size - filled, chunk.byteLength - offset);
      buffer.set(chunk.subarray(offset, offset + take), filled);
      filled += take;
      offset += take;
      if (filled === size) {
        full = buffer;
        buffer = null;
        filled = 0;
      }
    }
  }
  if (full) yield { bytes: full, last: true };
  else if (buffer && filled > 0) yield { bytes: buffer.subarray(0, filled), last: true };
}

/** Passes on only bytes `start` to `end` (inclusive) of a stream. */
function sliceStream(start: number, end: number): TransformStream<Uint8Array, Uint8Array> {
  let position = 0;
  return new TransformStream({
    transform(chunk, controller) {
      const chunkStart = position;
      position += chunk.byteLength;
      const from = Math.max(start - chunkStart, 0);
      const to = Math.min(end + 1 - chunkStart, chunk.byteLength);
      if (to > from) controller.enqueue(chunk.subarray(from, to));
      if (position > end) controller.terminate();
    },
  });
}

/** Aborts `controller` when no chunk arrives for `idleMs`. */
function idleTimeoutStream(idleMs: number, controller: AbortController): TransformStream<Uint8Array, Uint8Array> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error('S3 GET stalled')), idleMs);
    timer.unref?.();
  };
  return new TransformStream({
    start: arm,
    transform(chunk, stream) {
      arm();
      stream.enqueue(chunk);
    },
    flush() {
      clearTimeout(timer);
    },
    cancel() {
      clearTimeout(timer);
      controller.abort();
    },
  } as Transformer<Uint8Array, Uint8Array>);
}

/**
 * Native Node.js S3 / Cloudflare R2 object storage driver using `node:crypto` AWS SigV4 + `fetch`.
 * Zero external AWS SDK dependencies; uses path-style `<endpoint>/<bucket>/<key>` addressing.
 */
export class S3AssetStorageDriver implements AssetStorageDriver {
  private readonly bucket: string;
  private readonly endpointUrl: URL;
  private readonly basePath: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly region: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(config: S3StorageConfig) {
    const bucket = config.bucket.trim();
    const endpoint = config.endpoint.trim();
    const accessKeyId = config.accessKeyId.trim();
    const secretAccessKey = config.secretAccessKey.trim();
    const region = config.region?.trim() || 'auto';

    if (!bucket || !endpoint || !accessKeyId || !secretAccessKey) {
      throw new Error(
        'S3 asset storage requires NEXTSTIAN_S3_BUCKET, NEXTSTIAN_S3_ENDPOINT, NEXTSTIAN_S3_ACCESS_KEY_ID, and NEXTSTIAN_S3_SECRET_ACCESS_KEY',
      );
    }

    const parsedUrl = new URL(endpoint);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('NEXTSTIAN_S3_ENDPOINT must use http:// or https://');
    }

    this.bucket = bucket;
    this.endpointUrl = parsedUrl;
    this.basePath = parsedUrl.pathname.replace(/\/+$/, '');
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.region = region;
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch;
    this.now = config.now ?? (() => new Date());
  }

  private buildSignedRequest(
    method: 'PUT' | 'GET' | 'DELETE' | 'POST',
    key: string | null,
    options: { payloadHash: string; contentType?: string; query?: Record<string, string>; headers?: Record<string, string> },
  ): { url: string; headers: Record<string, string> } {
    const bucketPath = `${this.basePath}/${encodeRfc3986(this.bucket)}`;
    const canonicalUri =
      key === null ? bucketPath : `${bucketPath}/${validateStorageKey(key).split('/').map(encodeRfc3986).join('/')}`;
    const canonicalQuery = Object.entries(options.query ?? {})
      .map(([name, value]) => [encodeRfc3986(name), encodeRfc3986(value)] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, value]) => `${name}=${value}`)
      .join('&');
    const url = `${this.endpointUrl.origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ''}`;

    const { amzDate, dateStamp } = formatAmzDate(this.now());
    const host = this.endpointUrl.host.toLowerCase();

    const headersToSign: Record<string, string> = {
      host,
      'x-amz-content-sha256': options.payloadHash,
      'x-amz-date': amzDate,
    };
    if (options.contentType) {
      headersToSign['content-type'] = options.contentType;
    }
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      headersToSign[name.toLowerCase()] = value;
    }

    const sortedNames = Object.keys(headersToSign).sort();
    const canonicalHeaders = sortedNames
      .map((name) => `${name}:${headersToSign[name].trim().replace(/\s+/g, ' ')}\n`)
      .join('');
    const signedHeaders = sortedNames.join(';');

    const canonicalRequest = [
      method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      options.payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmacSha256(`AWS4${this.secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, this.region);
    const kService = hmacSha256(kRegion, 's3');
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = hmacSha256(kSigning, stringToSign).toString('hex');

    const authorization =
      `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const requestHeaders: Record<string, string> = {
      Authorization: authorization,
      'x-amz-content-sha256': options.payloadHash,
      'x-amz-date': amzDate,
    };
    if (options.contentType) {
      requestHeaders['Content-Type'] = options.contentType;
    }
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      requestHeaders[name] = value;
    }

    return { url, headers: requestHeaders };
  }

  async put(key: string, bytes: Uint8Array, mimeType: string): Promise<void> {
    await this.putWithTimeout(key, bytes, mimeType, S3_REQUEST_TIMEOUT_MS);
  }

  private async putWithTimeout(key: string, bytes: Uint8Array, mimeType: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const payloadHash = sha256Hex(bytes);
    const { url, headers } = this.buildSignedRequest('PUT', key, {
      payloadHash,
      contentType: mimeType,
    });
    const res = await this.fetchImpl(url, {
      method: 'PUT',
      headers,
      body: bytes.buffer instanceof ArrayBuffer ? (bytes as Uint8Array<ArrayBuffer>) : Buffer.from(bytes),
      signal: withTimeout(timeoutMs, signal),
    });
    if (!res.ok) {
      throw new Error(`S3 PUT failed with HTTP ${res.status}`);
    }
    await res.body?.cancel().catch(() => undefined);
  }

  /**
   * Objects up to {@link S3_PART_BYTES} go up in one PUT; larger ones as a multipart upload. Each
   * upload holds one part plus the network chunk that follows it; parts are sent without copying.
   * A failed multipart upload is aborted so no parts are left behind.
   */
  async putStream(
    key: string,
    body: AsyncIterable<Uint8Array>,
    mimeType: string,
    options?: AssetPutStreamOptions,
  ): Promise<void> {
    const parts = chunkInto(body, S3_PART_BYTES);
    const first = await parts.next();
    if (first.done || first.value.last) {
      const bytes = first.done ? new Uint8Array(0) : first.value.bytes;
      await this.putWithTimeout(key, bytes, mimeType, S3_PART_TIMEOUT_MS, options?.signal);
      return;
    }

    const uploadId = await this.createMultipartUpload(key, mimeType, options?.signal);
    const etags: string[] = [];
    let total = 0;
    try {
      let part: IteratorResult<{ bytes: Uint8Array<ArrayBuffer>; last: boolean }> = first;
      while (!part.done) {
        total += part.value.bytes.byteLength;
        etags.push(await this.uploadPart(key, uploadId, etags.length + 1, part.value.bytes, options?.signal));
        part = await parts.next();
      }
      await this.completeMultipartUpload(key, uploadId, etags, total, options?.signal);
    } catch (error) {
      await parts.return?.(undefined).catch(() => undefined);
      await this.abortMultipartUpload(key, uploadId).catch(() => undefined);
      throw error;
    }
  }

  private async createMultipartUpload(key: string, mimeType: string, signal?: AbortSignal): Promise<string> {
    const { url, headers } = this.buildSignedRequest('POST', key, {
      payloadHash: EMPTY_SHA256,
      contentType: mimeType,
      query: { uploads: '' },
    });
    const res = await this.fetchImpl(url, { method: 'POST', headers, signal: withTimeout(S3_REQUEST_TIMEOUT_MS, signal) });
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`S3 CreateMultipartUpload failed with HTTP ${res.status}`);
    const uploadId = /<UploadId>\s*([^<]+?)\s*<\/UploadId>/.exec(text)?.[1];
    if (!uploadId) throw new Error('S3 CreateMultipartUpload returned no UploadId');
    return decodeXmlText(uploadId);
  }

  private async uploadPart(key: string, uploadId: string, partNumber: number, bytes: Uint8Array<ArrayBuffer>, signal?: AbortSignal): Promise<string> {
    const { url, headers } = this.buildSignedRequest('PUT', key, {
      payloadHash: sha256Hex(bytes),
      query: { partNumber: String(partNumber), uploadId },
    });
    const res = await this.fetchImpl(url, {
      method: 'PUT',
      headers,
      body: bytes,
      signal: withTimeout(S3_PART_TIMEOUT_MS, signal),
    });
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) throw new Error(`S3 UploadPart failed with HTTP ${res.status}`);
    const etag = res.headers.get('etag');
    if (!etag) throw new Error('S3 UploadPart returned no ETag');
    return etag;
  }

  private async completeMultipartUpload(key: string, uploadId: string, etags: string[], totalBytes: number, signal?: AbortSignal): Promise<void> {
    const xml = `<CompleteMultipartUpload>${etags
      .map((etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>${escapeXmlText(etag)}</ETag></Part>`)
      .join('')}</CompleteMultipartUpload>`;
    const payload = Buffer.from(xml, 'utf8');
    const { url, headers } = this.buildSignedRequest('POST', key, {
      payloadHash: sha256Hex(payload),
      contentType: 'application/xml',
      query: { uploadId },
    });
    const timeoutMs = Math.max(S3_COMPLETE_MIN_TIMEOUT_MS, Math.ceil(totalBytes / (1024 * 1024)) * S3_COMPLETE_MS_PER_MIB);
    const res = await this.fetchImpl(url, { method: 'POST', headers, body: payload, signal: withTimeout(timeoutMs, signal) });
    const text = await res.text().catch(() => '');
    // S3 may answer 200 and still report a failure in the body.
    if (!res.ok || /<Error>/.test(text)) {
      const code = /<Code>\s*([A-Za-z0-9._-]+)\s*<\/Code>/.exec(text)?.[1];
      throw new Error(`S3 CompleteMultipartUpload failed with HTTP ${res.status}${code ? ` (${code})` : ''}`);
    }
  }

  private async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    const { url, headers } = this.buildSignedRequest('DELETE', key, { payloadHash: EMPTY_SHA256, query: { uploadId } });
    const res = await this.fetchImpl(url, { method: 'DELETE', headers, signal: AbortSignal.timeout(S3_REQUEST_TIMEOUT_MS) });
    await res.body?.cancel().catch(() => undefined);
  }

  /**
   * Lists the bucket's unfinished multipart uploads and aborts those of this app's keys started
   * before `startedBefore`. Covers stores without lifecycle rules for incomplete uploads.
   */
  async abortStaleUploads(startedBefore: Date): Promise<number> {
    let aborted = 0;
    let keyMarker = '';
    let uploadIdMarker = '';
    for (let page = 0; page < LIST_UPLOADS_MAX_PAGES; page += 1) {
      const query: Record<string, string> = { uploads: '' };
      if (keyMarker) query['key-marker'] = keyMarker;
      if (uploadIdMarker) query['upload-id-marker'] = uploadIdMarker;
      const { url, headers } = this.buildSignedRequest('GET', null, { payloadHash: EMPTY_SHA256, query });
      const res = await this.fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(S3_REQUEST_TIMEOUT_MS) });
      const text = await res.text().catch(() => '');
      if (!res.ok) throw new Error(`S3 ListMultipartUploads failed with HTTP ${res.status}`);
      for (const upload of parseMultipartUploads(text)) {
        if (!APP_ASSET_KEY.test(upload.key)) continue;
        const initiated = Date.parse(upload.initiated);
        if (!Number.isFinite(initiated) || initiated >= startedBefore.getTime()) continue;
        await this.abortMultipartUpload(upload.key, upload.uploadId);
        aborted += 1;
      }
      const nextKey = xmlField(text, 'NextKeyMarker');
      const nextUploadId = xmlField(text, 'NextUploadIdMarker');
      if (xmlField(text, 'IsTruncated') !== 'true' || !nextKey || (nextKey === keyMarker && nextUploadId === uploadIdMarker)) break;
      keyMarker = nextKey;
      uploadIdMarker = nextUploadId;
    }
    return aborted;
  }

  /**
   * Streams the object or the inclusive `range` of it. Only waiting for the response headers has a
   * time limit; the body may take as long as the reader needs, but not pause for more than a minute.
   */
  async getStream(key: string, range?: AssetByteRange): Promise<AssetReadStream | null> {
    const controller = new AbortController();
    const { url, headers } = this.buildSignedRequest('GET', key, {
      payloadHash: EMPTY_SHA256,
      ...(range ? { headers: { Range: `bytes=${range.start}-${range.end}` } } : {}),
    });
    const headerTimer = setTimeout(() => controller.abort(new Error('S3 GET timed out')), S3_REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
    } finally {
      clearTimeout(headerTimer);
    }
    if (res.status === 404 || res.status === 403) {
      const errorBody = await res.text().catch(() => '');
      if (res.status === 404 || /\bNoSuchKey\b/.test(errorBody)) return null;
      const s3Code = /<Code>\s*([A-Za-z0-9._-]+)\s*<\/Code>/i.exec(errorBody)?.[1] ?? 'AccessDenied';
      throw new Error(`S3 GET forbidden (HTTP 403: ${s3Code})`);
    }
    if (!res.body || (res.status !== 200 && res.status !== 206)) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`S3 GET failed with HTTP ${res.status}`);
    }

    let size: number;
    let body: ReadableStream<Uint8Array> = res.body;
    if (res.status === 206) {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range')?.trim() ?? '');
      if (!match || !range || Number(match[1]) !== range.start || Number(match[2]) !== range.end) {
        await res.body.cancel().catch(() => undefined);
        throw new Error('S3 GET returned an unexpected Content-Range');
      }
      size = Number(match[3]);
    } else {
      size = Number(res.headers.get('content-length'));
      if (!Number.isSafeInteger(size) || size < 0) {
        await res.body.cancel().catch(() => undefined);
        throw new Error('S3 GET returned no Content-Length');
      }
      // The store ignored the range: cut the part out of the whole object.
      if (range) body = body.pipeThrough(sliceStream(range.start, range.end));
    }
    return { body: body.pipeThrough(idleTimeoutStream(S3_READ_IDLE_TIMEOUT_MS, controller)), size, ...(range ? { range } : {}) };
  }

  async get(key: string): Promise<Uint8Array | null> {
    const { url, headers } = this.buildSignedRequest('GET', key, {
      payloadHash: EMPTY_SHA256,
    });
    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(S3_REQUEST_TIMEOUT_MS),
    });
    if (res.status === 404) {
      return null;
    }
    if (res.status === 403) {
      const errorBody = await res.text().catch(() => '');
      if (/<Code>\s*NoSuchKey\s*<\/Code>/i.test(errorBody) || /\bNoSuchKey\b/.test(errorBody)) {
        return null;
      }
      const codeMatch = /<Code>\s*([A-Za-z0-9._-]+)\s*<\/Code>/i.exec(errorBody);
      const s3Code = codeMatch?.[1] ?? 'AccessDenied';
      throw new Error(`S3 GET forbidden (HTTP 403: ${s3Code})`);
    }
    if (!res.ok) {
      throw new Error(`S3 GET failed with HTTP ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    const { url, headers } = this.buildSignedRequest('DELETE', key, {
      payloadHash: EMPTY_SHA256,
    });
    const res = await this.fetchImpl(url, {
      method: 'DELETE',
      headers,
      signal: AbortSignal.timeout(S3_REQUEST_TIMEOUT_MS),
    });
    if (res.status === 404 || res.status === 204 || res.ok) {
      return;
    }
    throw new Error(`S3 DELETE failed with HTTP ${res.status}`);
  }

  /** Signed GET for a key that normally does not exist. Any answer except an error status means reachable. */
  async probe(signal: AbortSignal): Promise<void> {
    const { url, headers } = this.buildSignedRequest('GET', PROBE_KEY, { payloadHash: EMPTY_SHA256 });
    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(S3_REQUEST_TIMEOUT_MS)]),
    });
    const body = await res.text().catch(() => '');
    if (res.ok || res.status === 404) return;
    if (res.status === 403 && /\bNoSuchKey\b/.test(body)) return;
    throw new Error(`S3 probe failed with HTTP ${res.status}`);
  }
}

export function createLocalAssetStorageDriver(rootDir?: string): LocalAssetStorageDriver {
  return new LocalAssetStorageDriver(rootDir);
}

function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** {@link AssetStorageDriver.getStream}, or a whole read cut to `range` for drivers without it. */
export async function readAssetStream(
  driver: AssetStorageDriver,
  key: string,
  range?: AssetByteRange,
): Promise<AssetReadStream | null> {
  if (driver.getStream) return driver.getStream(key, range);
  const bytes = await driver.get(key);
  if (!bytes) return null;
  if (!range) return { body: bytesToStream(bytes), size: bytes.byteLength };
  return { body: bytesToStream(bytes.subarray(range.start, range.end + 1)), size: bytes.byteLength, range };
}

/** {@link AssetStorageDriver.putStream}, or a buffered put for drivers without it. */
export async function writeAssetStream(
  driver: AssetStorageDriver,
  key: string,
  body: AsyncIterable<Uint8Array>,
  mimeType: string,
  options?: AssetPutStreamOptions,
): Promise<void> {
  if (driver.putStream) return driver.putStream(key, body, mimeType, options);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  await driver.put(key, bytes, mimeType);
}

export function createS3AssetStorageDriver(config: S3StorageConfig): S3AssetStorageDriver {
  return new S3AssetStorageDriver(config);
}

export function readS3ConfigFromEnv(): S3StorageConfig | null {
  const bucket = process.env.NEXTSTIAN_S3_BUCKET?.trim();
  if (!bucket) return null;

  const region = process.env.NEXTSTIAN_S3_REGION?.trim() || 'auto';
  const endpoint =
    process.env.NEXTSTIAN_S3_ENDPOINT?.trim() ||
    (region !== 'auto' ? `https://s3.${region}.amazonaws.com` : '');
  const accessKeyId = process.env.NEXTSTIAN_S3_ACCESS_KEY_ID?.trim() || '';
  const secretAccessKey = process.env.NEXTSTIAN_S3_SECRET_ACCESS_KEY?.trim() || '';

  return {
    bucket,
    endpoint,
    accessKeyId,
    secretAccessKey,
    region,
  };
}

let testDriverOverride: AssetStorageDriver | null = null;
let sharedReadCache: AssetReadCache | null = null;

export function setAssetStorageDriverForTests(driver: AssetStorageDriver | null): void {
  testDriverOverride = driver;
}

/**
 * Local read cache directory: `NEXTSTIAN_ASSET_CACHE_DIR` else `<NEXTSTIAN_DATA_DIR || <cwd>/.nextstian>/asset-cache`.
 * Give every running instance its own directory.
 */
export function resolveAssetCacheDir(): string {
  const explicit = process.env.NEXTSTIAN_ASSET_CACHE_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  const baseDataDir = process.env.NEXTSTIAN_DATA_DIR?.trim()
    ? path.resolve(process.env.NEXTSTIAN_DATA_DIR.trim())
    : path.join(process.cwd(), '.nextstian');
  return path.join(baseDataDir, 'asset-cache');
}

function readCacheFor(rootDir: string, maxBytes: number): AssetReadCache {
  if (sharedReadCache?.rootDir !== rootDir || sharedReadCache.maxBytes !== maxBytes) {
    sharedReadCache = new AssetReadCache(rootDir, maxBytes, new LocalAssetStorageDriver(rootDir));
  }
  return sharedReadCache;
}

/** The configured store without the read cache. Used by the migration command. */
export function getUncachedAssetStorageDriver(): AssetStorageDriver {
  const s3Config = readS3ConfigFromEnv();
  if (s3Config) return new S3AssetStorageDriver(s3Config);
  return new LocalAssetStorageDriver(resolveAssetsDir());
}

/**
 * Returns the active asset storage driver:
 * S3/R2 SigV4 driver when `NEXTSTIAN_S3_BUCKET` is configured, else local disk driver.
 * The S3 driver sits behind a local least-recently-used read cache unless
 * `NEXTSTIAN_ASSET_CACHE_MAX_MB=0`.
 */
export function getAssetStorageDriver(): AssetStorageDriver {
  if (testDriverOverride) return testDriverOverride;
  const s3Config = readS3ConfigFromEnv();
  if (s3Config) {
    const remote = new S3AssetStorageDriver(s3Config);
    const maxBytes = assetCacheMaxBytes();
    if (maxBytes === 0) return remote;
    return new CachingAssetStorageDriver(remote, readCacheFor(resolveAssetCacheDir(), maxBytes));
  }
  return new LocalAssetStorageDriver(resolveAssetsDir());
}
