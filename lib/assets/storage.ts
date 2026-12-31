import { createHash, createHmac, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DocsError } from '../errors';
import { AssetReadCache, assetCacheMaxBytes, CachingAssetStorageDriver } from './cache';

export interface AssetStorageDriver {
  put(key: string, bytes: Uint8Array, mimeType: string): Promise<void>;
  get(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
  /** Drops any locally cached copy without touching the stored object. */
  evict?(key: string): Promise<void>;
  /** Throws when the store cannot be reached. Must stop when `signal` aborts. */
  probe?(signal: AbortSignal): Promise<void>;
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
const PROBE_KEY = 'nextstian-health/probe';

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

async function writeBytesAtomic(filePath: string, bytes: Uint8Array): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tempPath, bytes);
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

export class LocalAssetStorageDriver implements AssetStorageDriver {
  readonly rootDir: string;

  constructor(rootDir?: string) {
    this.rootDir = path.resolve(/*turbopackIgnore: true*/ rootDir ?? resolveAssetsDir());
  }

  async put(key: string, bytes: Uint8Array, _mimeType: string): Promise<void> {
    const fullPath = resolveSafeLocalPath(this.rootDir, key);
    await writeBytesAtomic(fullPath, bytes);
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
    method: 'PUT' | 'GET' | 'DELETE',
    key: string,
    options: { payloadHash: string; contentType?: string },
  ): { url: string; headers: Record<string, string> } {
    const cleanKey = validateStorageKey(key);
    const encodedKey = cleanKey.split('/').map(encodeRfc3986).join('/');
    const canonicalUri = `${this.basePath}/${encodeRfc3986(this.bucket)}/${encodedKey}`;
    const url = `${this.endpointUrl.origin}${canonicalUri}`;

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

    const sortedNames = Object.keys(headersToSign).sort();
    const canonicalHeaders = sortedNames
      .map((name) => `${name}:${headersToSign[name].trim().replace(/\s+/g, ' ')}\n`)
      .join('');
    const signedHeaders = sortedNames.join(';');

    const canonicalRequest = [
      method,
      canonicalUri,
      '', // canonical query string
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

    return { url, headers: requestHeaders };
  }

  async put(key: string, bytes: Uint8Array, mimeType: string): Promise<void> {
    const payloadHash = sha256Hex(bytes);
    const { url, headers } = this.buildSignedRequest('PUT', key, {
      payloadHash,
      contentType: mimeType,
    });
    const res = await this.fetchImpl(url, {
      method: 'PUT',
      headers,
      body: Buffer.from(bytes),
      signal: AbortSignal.timeout(S3_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`S3 PUT failed with HTTP ${res.status}`);
    }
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
