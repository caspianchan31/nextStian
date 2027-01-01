import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POST as createSpaceRoute } from '@/app/api/admin/spaces/route';
import { POST as postSetupRoute } from '@/app/api/auth/setup/route';
import { POST as postTokenUploadRoute, PUT as putTokenUploadRoute } from '@/app/api/assets/upload/[token]/route';
import { GET as getAssetRoute } from '@/app/api/spaces/[slug]/assets/[id]/route';
import { POST as uploadAssetRoute } from '@/app/api/spaces/[slug]/assets/route';
import { AssetReadCache, CachingAssetStorageDriver } from '@/lib/assets/cache';
import { buildAssetMarkdownRef, detectAssetMagic, maxVideoBytes, MAX_ASSET_BYTES } from '@/lib/assets/magic';
import { PENDING_VIDEO_MAX_COUNT, submitterIdOf } from '@/lib/assets/pending';
import { parseRangeHeader } from '@/lib/assets/range';
import { deleteAsset, issueAssetUploadToken, restoreAsset } from '@/lib/assets/service';
import { abortStaleMultipartUploads } from '@/lib/assets/retention';
import { acquireVideoUploadSlot, activeVideoUploads, MAX_VIDEO_UPLOADS_PER_ACCOUNT, type UploadSlot } from '@/lib/assets/upload-slots';
import {
  chunkInto,
  createLocalAssetStorageDriver,
  createS3AssetStorageDriver,
  removeStaleTempFiles,
  S3_PART_BYTES,
  setAssetStorageDriverForTests,
  type AssetStorageDriver,
} from '@/lib/assets/storage';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { issueKey, verifyToken } from '@/lib/auth/keys';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { createUserPrincipal } from '@/lib/auth/types';
import { closeDb, resetDbForTests } from '@/lib/db';
import { DocsError } from '@/lib/errors';

const ascii = (text: string) => new TextEncoder().encode(text);
const concat = (...parts: Uint8Array[]) => Buffer.concat(parts.map((part) => Buffer.from(part)));
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function ftyp(major: string, compatible: string[]): Uint8Array {
  const size = 16 + compatible.length * 4;
  const header = Buffer.alloc(8);
  header.writeUInt32BE(size, 0);
  header.write('ftyp', 4, 'ascii');
  return concat(header, ascii(major), new Uint8Array(4), ...compatible.map(ascii));
}

function ebml(docType: string): Uint8Array {
  const doc = concat(new Uint8Array([0x42, 0x82, 0x80 | docType.length]), ascii(docType));
  const body = concat(new Uint8Array([0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01]), doc, new Uint8Array([0x42, 0x87, 0x81, 0x04]));
  return concat(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x80 | body.byteLength]), body);
}

const MP4_HEAD = ftyp('isom', ['isom', 'iso2', 'avc1', 'mp41']);
const MOV_HEAD = ftyp('qt  ', ['qt  ']);
const WEBM_HEAD = ebml('webm');
const PNG_HEAD = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);

function fakeVideo(bytes: number, head = MP4_HEAD): Uint8Array {
  const out = new Uint8Array(bytes);
  out.set(randomBytes(Math.min(bytes, 64 * 1024)), 0);
  for (let offset = 64 * 1024; offset < bytes; offset += 64 * 1024) out.set(out.subarray(0, Math.min(64 * 1024, bytes - offset)), offset);
  out.set(head, 0);
  return out;
}

async function* chunked(bytes: Uint8Array, size = 256 * 1024): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.byteLength; offset += size) yield bytes.subarray(offset, offset + size);
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

describe('video magic bytes', () => {
  it('accepts MP4, MOV and WebM from their first bytes', () => {
    expect(detectAssetMagic(MP4_HEAD)).toEqual({ mimeType: 'video/mp4', ext: 'mp4' });
    expect(detectAssetMagic(ftyp('mp42', ['mp42', 'isom']))).toEqual({ mimeType: 'video/mp4', ext: 'mp4' });
    expect(detectAssetMagic(MOV_HEAD)).toEqual({ mimeType: 'video/quicktime', ext: 'mov' });
    expect(detectAssetMagic(WEBM_HEAD)).toEqual({ mimeType: 'video/webm', ext: 'webm' });
    expect(detectAssetMagic(PNG_HEAD)).toEqual({ mimeType: 'image/png', ext: 'png' });
    expect(detectAssetMagic(ftyp('avif', ['mif1', 'miaf']))).toEqual({ mimeType: 'image/avif', ext: 'avif' });
  });

  it('refuses still-image HEIF, Matroska, QuickTime without ftyp, markup and unknown containers', () => {
    for (const sample of [
      concat(new Uint8Array([0, 0, 0, 8]), ascii('wide'), new Uint8Array([0, 0, 0, 16]), ascii('mdat')),
      concat(new Uint8Array([0, 0, 0, 16]), ascii('moov'), new Uint8Array(8)),
      ftyp('heic', ['mif1', 'heic']),
      ftyp('mif1', ['mif1', 'iso8']),
      ftyp('M4A ', ['M4A ']),
      ebml('matroska'),
      ascii('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
      ascii('RIFF\0\0\0\0AVI LIST'),
      new Uint8Array(0),
    ]) {
      expect(() => detectAssetMagic(sample)).toThrow(DocsError);
    }
  });

  it('writes video references as the allow-listed <Video> component with a safe title', () => {
    expect(buildAssetMarkdownRef('main', 'ast_1', 'Demo "cut" <b>{x}</b>', 'video/mp4')).toBe(
      '<Video src="/api/spaces/main/assets/ast_1" title="Demo cut bx/b" />',
    );
    expect(buildAssetMarkdownRef('main', 'ast_1', 'shot.png', 'image/png')).toBe('![shot.png](/api/spaces/main/assets/ast_1)');
  });

  it('reads the video limit from NEXTSTIAN_ASSET_MAX_VIDEO_MB within 1..2047', () => {
    const saved = process.env.NEXTSTIAN_ASSET_MAX_VIDEO_MB;
    try {
      delete process.env.NEXTSTIAN_ASSET_MAX_VIDEO_MB;
      expect(maxVideoBytes()).toBe(500 * 1024 * 1024);
      process.env.NEXTSTIAN_ASSET_MAX_VIDEO_MB = '64';
      expect(maxVideoBytes()).toBe(64 * 1024 * 1024);
      process.env.NEXTSTIAN_ASSET_MAX_VIDEO_MB = '999999';
      expect(maxVideoBytes()).toBe(2047 * 1024 * 1024);
    } finally {
      if (saved === undefined) delete process.env.NEXTSTIAN_ASSET_MAX_VIDEO_MB;
      else process.env.NEXTSTIAN_ASSET_MAX_VIDEO_MB = saved;
    }
  });
});

describe('Range header parsing', () => {
  it('handles single, open, suffix, clamped, unsatisfiable and ignored ranges', () => {
    expect(parseRangeHeader(null, 100)).toBeNull();
    expect(parseRangeHeader('bytes=0-9', 100)).toEqual({ kind: 'range', start: 0, end: 9 });
    expect(parseRangeHeader('bytes=90-', 100)).toEqual({ kind: 'range', start: 90, end: 99 });
    expect(parseRangeHeader('bytes=-10', 100)).toEqual({ kind: 'range', start: 90, end: 99 });
    expect(parseRangeHeader('bytes=-500', 100)).toEqual({ kind: 'range', start: 0, end: 99 });
    expect(parseRangeHeader('bytes=50-5000', 100)).toEqual({ kind: 'range', start: 50, end: 99 });
    expect(parseRangeHeader('bytes=99-99', 100)).toEqual({ kind: 'range', start: 99, end: 99 });
    expect(parseRangeHeader('bytes=100-', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseRangeHeader('bytes=-0', 100)).toEqual({ kind: 'unsatisfiable' });
    expect(parseRangeHeader('bytes=0-1,5-6', 100)).toBeNull();
    expect(parseRangeHeader('bytes=9-1', 100)).toBeNull();
    expect(parseRangeHeader('items=0-1', 100)).toBeNull();
    expect(parseRangeHeader('bytes=-', 100)).toBeNull();
  });
});

interface FakeS3 {
  fetch: typeof fetch;
  objects: Map<string, Buffer>;
  calls: Array<{ method: string; url: URL; bytes: number; range: string | null }>;
  uploads: Map<string, Map<number, Buffer>>;
  uploadInfo: Map<string, { key: string; initiated: string }>;
  listPageSize?: number;
  failPart?: number;
  ignoreRange?: boolean;
}

/** Just enough of S3 for the driver: PUT/GET/DELETE objects, single Range, multipart upload and listing. */
function createFakeS3(): FakeS3 {
  const state: FakeS3 = { objects: new Map(), calls: [], uploads: new Map(), uploadInfo: new Map(), fetch: undefined as never };
  let nextUpload = 0;
  state.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toMatch(/^AWS4-HMAC-SHA256 Credential=/);
    const body = init?.body ? Buffer.from(init.body as Buffer) : Buffer.alloc(0);
    const range = headers.get('range');
    state.calls.push({ method, url, bytes: body.byteLength, range });
    const key = decodeURIComponent(url.pathname.replace(/^\/bucket\//, ''));
    const uploadId = url.searchParams.get('uploadId');

    if (method === 'POST' && url.searchParams.has('uploads')) {
      const id = `upload-${String((nextUpload += 1)).padStart(4, '0')}`;
      state.uploads.set(id, new Map());
      state.uploadInfo.set(id, { key, initiated: new Date().toISOString() });
      return new Response(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
    }
    if (method === 'GET' && url.searchParams.has('uploads')) {
      expect(url.pathname).toBe('/bucket');
      const after = `${url.searchParams.get('key-marker') ?? ''}\n${url.searchParams.get('upload-id-marker') ?? ''}`;
      const all = [...state.uploadInfo].sort(([a, infoA], [b, infoB]) => `${infoA.key}\n${a}`.localeCompare(`${infoB.key}\n${b}`));
      const rest = all.filter(([id, info]) => after === '\n' || `${info.key}\n${id}` > after);
      const page = rest.slice(0, state.listPageSize ?? 1000);
      const last = page.at(-1);
      const more = rest.length > page.length && last;
      const uploads = page
        .map(([id, info]) => `<Upload><Key>${info.key}</Key><UploadId>${id}</UploadId><Initiated>${info.initiated}</Initiated></Upload>`)
        .join('');
      const paging = more ? `<IsTruncated>true</IsTruncated><NextKeyMarker>${last[1].key}</NextKeyMarker><NextUploadIdMarker>${last[0]}</NextUploadIdMarker>` : '';
      return new Response(`<ListMultipartUploadsResult><Bucket>bucket</Bucket>${paging}${uploads}</ListMultipartUploadsResult>`);
    }
    if (method === 'PUT' && uploadId) {
      const partNumber = Number(url.searchParams.get('partNumber'));
      if (state.failPart === partNumber) return new Response('boom', { status: 500 });
      state.uploads.get(uploadId)!.set(partNumber, body);
      return new Response(null, { status: 200, headers: { etag: `"etag-${partNumber}"` } });
    }
    if (method === 'POST' && uploadId) {
      const parts = state.uploads.get(uploadId)!;
      const numbers = [...body.toString('utf8').matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((match) => Number(match[1]));
      state.objects.set(key, Buffer.concat(numbers.map((number) => parts.get(number)!)));
      state.uploads.delete(uploadId);
      state.uploadInfo.delete(uploadId);
      return new Response('<CompleteMultipartUploadResult></CompleteMultipartUploadResult>');
    }
    if (method === 'DELETE' && uploadId) {
      state.uploads.delete(uploadId);
      state.uploadInfo.delete(uploadId);
      return new Response(null, { status: 204 });
    }
    if (method === 'PUT') {
      state.objects.set(key, body);
      return new Response(null, { status: 200 });
    }
    if (method === 'DELETE') {
      state.objects.delete(key);
      return new Response(null, { status: 204 });
    }
    const object = state.objects.get(key);
    if (!object) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
    const match = range && !state.ignoreRange ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
    if (match) {
      const start = Number(match[1]);
      const end = Math.min(Number(match[2]), object.byteLength - 1);
      if (start >= object.byteLength) return new Response(null, { status: 416 });
      return new Response(new Uint8Array(object.subarray(start, end + 1)), {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/${object.byteLength}`, 'content-length': String(end - start + 1) },
      });
    }
    return new Response(new Uint8Array(object), { status: 200, headers: { 'content-length': String(object.byteLength) } });
  }) as typeof fetch;
  return state;
}

function s3Driver(fake: FakeS3) {
  return createS3AssetStorageDriver({
    bucket: 'bucket',
    endpoint: 'http://s3.test',
    accessKeyId: 'AKIDTEST',
    secretAccessKey: 'secret-test-key',
    region: 'auto',
    fetchImpl: fake.fetch,
  });
}

describe('streaming storage drivers', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'nextstian-video-driver-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('regroups a stream into fixed-size parts', async () => {
    const parts: Array<[number, boolean]> = [];
    for await (const part of chunkInto(chunked(new Uint8Array(25), 7), 10)) parts.push([part.bytes.byteLength, part.last]);
    expect(parts).toEqual([[10, false], [10, false], [5, true]]);
    const exact: Array<[number, boolean]> = [];
    for await (const part of chunkInto(chunked(new Uint8Array(20), 5), 10)) exact.push([part.bytes.byteLength, part.last]);
    expect(exact).toEqual([[10, false], [10, true]]);
  });

  it('puts a small stream with one PUT and a large one as a multipart upload', async () => {
    const fake = createFakeS3();
    const driver = s3Driver(fake);
    const small = fakeVideo(1024 * 1024);
    await driver.putStream('space/small.mp4', chunked(small), 'video/mp4');
    expect(fake.calls.map((call) => call.method)).toEqual(['PUT']);
    expect(sha256(fake.objects.get('space/small.mp4')!)).toBe(sha256(small));

    fake.calls.length = 0;
    await driver.putStream('space/exact.mp4', chunked(fakeVideo(S3_PART_BYTES)), 'video/mp4');
    expect(fake.calls.map((call) => [call.method, call.bytes])).toEqual([['PUT', S3_PART_BYTES]]);

    fake.calls.length = 0;
    const large = fakeVideo(2 * S3_PART_BYTES + 123_456);
    await driver.putStream('space/large.mp4', chunked(large), 'video/mp4');
    const parts = fake.calls.filter((call) => call.method === 'PUT');
    expect(parts.map((call) => call.bytes)).toEqual([S3_PART_BYTES, S3_PART_BYTES, 123_456]);
    expect(parts.map((call) => call.url.searchParams.get('partNumber'))).toEqual(['1', '2', '3']);
    expect(fake.calls.at(-1)!.method).toBe('POST');
    expect(sha256(fake.objects.get('space/large.mp4')!)).toBe(sha256(large));
  });

  it('aborts the multipart upload when a part fails or the source stream throws', async () => {
    const fake = createFakeS3();
    fake.failPart = 2;
    const driver = s3Driver(fake);
    await expect(driver.putStream('space/fail.mp4', chunked(fakeVideo(3 * S3_PART_BYTES)), 'video/mp4')).rejects.toThrow(/UploadPart/);
    expect(fake.calls.at(-1)).toMatchObject({ method: 'DELETE' });
    expect(fake.uploads.size).toBe(0);
    expect(fake.objects.has('space/fail.mp4')).toBe(false);

    fake.failPart = undefined;
    async function* broken() {
      yield* chunked(fakeVideo(S3_PART_BYTES + 10));
      throw new Error('client went away');
    }
    await expect(driver.putStream('space/broken.mp4', broken(), 'video/mp4')).rejects.toThrow('client went away');
    expect(fake.uploads.size).toBe(0);
  });

  it('reads ranges from S3, and cuts them out itself when the store sends the whole object', async () => {
    const fake = createFakeS3();
    const driver = s3Driver(fake);
    const video = fakeVideo(300_000);
    fake.objects.set('space/v.mp4', Buffer.from(video));

    const part = (await driver.getStream('space/v.mp4', { start: 1000, end: 1999 }))!;
    expect(part).toMatchObject({ size: 300_000, range: { start: 1000, end: 1999 } });
    expect(fake.calls.at(-1)!.range).toBe('bytes=1000-1999');
    expect(Buffer.from(await readAll(part.body)).equals(Buffer.from(video.subarray(1000, 2000)))).toBe(true);

    fake.ignoreRange = true;
    const sliced = (await driver.getStream('space/v.mp4', { start: 299_990, end: 299_999 }))!;
    expect(Buffer.from(await readAll(sliced.body)).equals(Buffer.from(video.subarray(299_990)))).toBe(true);

    const whole = (await driver.getStream('space/v.mp4'))!;
    expect(whole.size).toBe(300_000);
    expect(sha256(await readAll(whole.body))).toBe(sha256(video));
    expect(await driver.getStream('space/missing.mp4')).toBeNull();
  });

  it('streams local files in and out, with ranges, and leaves no temp file after a failure', async () => {
    const driver = createLocalAssetStorageDriver(dir);
    const video = fakeVideo(2 * 1024 * 1024 + 7);
    await driver.putStream('space/v.mp4', chunked(video), 'video/mp4');
    const part = (await driver.getStream('space/v.mp4', { start: 5, end: 14 }))!;
    expect(part.size).toBe(video.byteLength);
    expect(Buffer.from(await readAll(part.body)).equals(Buffer.from(video.subarray(5, 15)))).toBe(true);
    expect(await driver.getStream('space/none.mp4')).toBeNull();

    async function* broken() {
      yield video.subarray(0, 1000);
      throw new Error('stop');
    }
    await expect(driver.putStream('space/broken.mp4', broken(), 'video/mp4')).rejects.toThrow('stop');
    expect(readdirSync(path.join(dir, 'space'))).toEqual(['v.mp4']);
  });

  it('removes upload temp files older than an hour and keeps everything else', async () => {
    mkdirSync(path.join(dir, 'space'), { recursive: true });
    const old = path.join(dir, 'space', 'ast_1.mp4.0123456789ab.tmp');
    const fresh = path.join(dir, 'space', 'ast_2.mp4.ba9876543210.tmp');
    const other = path.join(dir, 'space', 'notes.tmp');
    const stored = path.join(dir, 'space', 'ast_3.mp4');
    for (const file of [old, fresh, other, stored]) writeFileSync(file, 'x');
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const file of [old, other, stored]) utimesSync(file, twoHoursAgo, twoHoursAgo);
    expect(await removeStaleTempFiles(dir)).toBe(1);
    expect(readdirSync(path.join(dir, 'space')).sort()).toEqual(['ast_2.mp4.ba9876543210.tmp', 'ast_3.mp4', 'notes.tmp']);
    expect(await removeStaleTempFiles(path.join(dir, 'missing'))).toBe(0);
  });
  it('streams every video past the read cache and caches small images', async () => {
    const fake = createFakeS3();
    const cacheDir = path.join(dir, 'cache-put');
    const cache = new AssetReadCache(cacheDir, 64 * 1024 * 1024, createLocalAssetStorageDriver(cacheDir));
    const driver = new CachingAssetStorageDriver(s3Driver(fake), cache);
    const small = fakeVideo(100_000);
    await driver.putStream('space/small.mp4', chunked(small), 'video/mp4');
    expect(cache.has('space/small.mp4')).toBe(false);
    expect(sha256(new Uint8Array(fake.objects.get('space/small.mp4')!))).toBe(sha256(small));
    const image = concat(PNG_HEAD, randomBytes(2048));
    await driver.putStream('space/small.png', chunked(image), 'image/png');
    expect(cache.has('space/small.png')).toBe(true);
  });

  it('aborts only this app’s unfinished uploads older than the cutoff, across list pages', async () => {
    const fake = createFakeS3();
    fake.listPageSize = 2;
    const stale = '2026-12-01T00:00:00.000Z';
    const uploads: Array<[string, string, string]> = [
      ['upload-a', 'sp1/ast_0123456789abcdef.mp4', stale],
      ['upload-b', 'sp1/ast_1111111111111111.webm', stale],
      ['upload-c', 'sp2/ast_2222222222222222.mp4', new Date().toISOString()],
      ['upload-d', 'other/backup.tar', stale],
      ['upload-e', 'sp3/ast_3333333333333333.mov', stale],
      ['upload-f', 'sp3/ast_4444444444444444.mp4', 'not a date'],
    ];
    for (const [id, key, initiated] of uploads) {
      fake.uploads.set(id, new Map());
      fake.uploadInfo.set(id, { key, initiated });
    }
    const cacheDir = path.join(dir, 'cache-abort');
    setAssetStorageDriverForTests(
      new CachingAssetStorageDriver(s3Driver(fake), new AssetReadCache(cacheDir, 1024 * 1024, createLocalAssetStorageDriver(cacheDir))),
    );
    try {
      expect(await abortStaleMultipartUploads()).toBe(3);
    } finally {
      setAssetStorageDriverForTests(null);
    }
    expect([...fake.uploads.keys()].sort()).toEqual(['upload-c', 'upload-d', 'upload-f']);
    expect(fake.calls.filter((call) => call.method === 'GET' && call.url.searchParams.has('uploads')).length).toBe(3);
  });

  it('keeps images in the read cache but never videos or ranges', async () => {
    const fake = createFakeS3();
    const cacheDir = path.join(dir, 'cache');
    const cache = new AssetReadCache(cacheDir, 64 * 1024 * 1024, createLocalAssetStorageDriver(cacheDir));
    const driver = new CachingAssetStorageDriver(s3Driver(fake), cache);

    const video = fakeVideo(MAX_ASSET_BYTES + 1024);
    await driver.putStream('space/v.mp4', chunked(video), 'video/mp4');
    expect(sha256(await readAll((await driver.getStream('space/v.mp4'))!.body))).toBe(sha256(video));
    await readAll((await driver.getStream('space/v.mp4', { start: 0, end: 99 }))!.body);
    expect(cache.usedBytes).toBe(0);

    const image = concat(PNG_HEAD, randomBytes(2048));
    fake.objects.set('space/i.png', image);
    await readAll((await driver.getStream('space/i.png', { start: 0, end: 9 }))!.body);
    expect(cache.has('space/i.png')).toBe(false);
    expect(sha256(await readAll((await driver.getStream('space/i.png'))!.body))).toBe(sha256(image));
    expect(cache.has('space/i.png')).toBe(true);
    fake.objects.clear();
    const fromCache = (await driver.getStream('space/i.png', { start: 0, end: 7 }))!;
    expect(Buffer.from(await readAll(fromCache.body)).equals(Buffer.from(PNG_HEAD.subarray(0, 8)))).toBe(true);
  });
});

function catchError(run: () => unknown): DocsError {
  try {
    run();
  } catch (error) {
    if (error instanceof DocsError) return error;
    throw error;
  }
  throw new Error('expected an error');
}

describe('video upload slots', () => {
  const held: UploadSlot[] = [];
  afterEach(() => {
    held.splice(0).forEach((slot) => slot.release());
    delete process.env.NEXTSTIAN_ASSET_MAX_CONCURRENT_UPLOADS;
  });

  it('limits video uploads per account and per process and asks the client to retry later', () => {
    for (let index = 0; index < MAX_VIDEO_UPLOADS_PER_ACCOUNT; index += 1) held.push(acquireVideoUploadSlot('user:a'));
    const perAccount = catchError(() => acquireVideoUploadSlot('user:a'));
    expect(perAccount.status).toBe(429);
    expect(perAccount.responseHeaders).toEqual({ 'Retry-After': '30' });
    expect(perAccount.toJSON()).toMatchObject({ error: 'upload_busy', retryAfterSeconds: 30, maxConcurrentUploadsPerAccount: 2 });

    held.push(acquireVideoUploadSlot('user:b'), acquireVideoUploadSlot('user:b'));
    const perProcess = catchError(() => acquireVideoUploadSlot('user:c'));
    expect(perProcess.status).toBe(429);
    expect(perProcess.toJSON()).toMatchObject({ error: 'upload_busy', maxConcurrentUploads: 4 });

    held.shift()!.release();
    held.push(acquireVideoUploadSlot('user:c'));
    expect(activeVideoUploads()).toBe(4);
  });

  it('reads the process limit from NEXTSTIAN_ASSET_MAX_CONCURRENT_UPLOADS', () => {
    process.env.NEXTSTIAN_ASSET_MAX_CONCURRENT_UPLOADS = '1';
    held.push(acquireVideoUploadSlot('user:a'));
    expect(catchError(() => acquireVideoUploadSlot('user:b')).status).toBe(429);
  });
});

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'NEXTSTIAN_SETUP_TOKEN',
  'NEXTSTIAN_SKIP_STARTER_SEED',
  'NEXTSTIAN_ASSETS_DIR',
  'NEXTSTIAN_ASSET_MAX_VIDEO_MB',
  'NEXTSTIAN_ASSET_MAX_CONCURRENT_UPLOADS',
  'NEXTSTIAN_S3_BUCKET',
] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
const ORIGIN = 'http://127.0.0.1:3000';

function jsonRequest(urlPath: string, body: unknown, cookie?: string): Request {
  const headers = new Headers({ host: '127.0.0.1:3000', 'content-type': 'application/json' });
  if (cookie) headers.set('cookie', cookie);
  return new Request(`${ORIGIN}${urlPath}`, { method: 'POST', headers, body: JSON.stringify(body) });
}

function multipartRequest(
  urlPath: string,
  options: { bytes: Uint8Array; filename: string; alt?: string; cookie?: string; bearer?: string },
): Request {
  const form = new FormData();
  form.set('file', new File([Buffer.from(options.bytes)], options.filename, { type: 'application/octet-stream' }));
  // Sent after the file on purpose: the upload must still pick it up.
  if (options.alt !== undefined) form.set('alt', options.alt);
  const headers = new Headers({ host: '127.0.0.1:3000' });
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.bearer) headers.set('authorization', `Bearer ${options.bearer}`);
  return new Request(`${ORIGIN}${urlPath}`, { method: 'POST', headers, body: form });
}

function getRequest(urlPath: string, headers: Record<string, string> = {}, cookie?: string): Request {
  const all = new Headers({ host: '127.0.0.1:3000', ...headers });
  if (cookie) all.set('cookie', cookie);
  return new Request(`${ORIGIN}${urlPath}`, { headers: all });
}

function streamingPut(urlPath: string, bytes: Uint8Array, contentLength?: number): Request {
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + 512 * 1024));
      offset += 512 * 1024;
    },
  });
  const headers = new Headers({ host: '127.0.0.1:3000', 'content-type': 'video/mp4' });
  if (contentLength !== undefined) headers.set('content-length', String(contentLength));
  return new Request(`${ORIGIN}${urlPath}`, { method: 'PUT', headers, body, duplex: 'half' } as RequestInit);
}

async function setupOwner() {
  process.env.NEXTSTIAN_SETUP_TOKEN = 'video-test-setup-token-24-chars-ok';
  const res = await postSetupRoute(
    jsonRequest('/api/auth/setup', {
      setupToken: 'video-test-setup-token-24-chars-ok',
      email: 'owner@example.com',
      name: 'Site Owner',
      password: 'OwnerPassword123!',
    }),
  );
  expect(res.status).toBe(201);
  const payload = await res.json();
  const cookie = (res.headers.getSetCookie?.() ?? []).map((item) => item.split(';')[0]).join('; ');
  return {
    cookie,
    principal: createUserPrincipal({ id: payload.user.id, email: payload.user.email, name: payload.user.name, role: 'owner' }),
  };
}

function storedFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(root);
  return out;
}

describe.each(['local', 's3'] as const)('video upload and playback routes (%s storage)', (storage) => {
  let assetsDir: string;
  let fake: FakeS3 | null = null;
  const objectCount = () => (fake ? fake.objects.size : storedFiles(assetsDir).length);

  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-nextstian-video-assets-999';
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    assetsDir = mkdtempSync(path.join(tmpdir(), 'nextstian-video-test-'));
    process.env.NEXTSTIAN_ASSETS_DIR = assetsDir;
    fake = null;
    if (storage === 's3') {
      fake = createFakeS3();
      const cacheDir = path.join(assetsDir, 'cache');
      const driver: AssetStorageDriver = new CachingAssetStorageDriver(
        s3Driver(fake),
        new AssetReadCache(cacheDir, 64 * 1024 * 1024, createLocalAssetStorageDriver(cacheDir)),
      );
      setAssetStorageDriverForTests(driver);
    } else {
      setAssetStorageDriverForTests(null);
    }
    resetAuthCache();
    resetRateLimitsForTests();
    await resetDbForTests({ dataDir: 'memory://' });
  });

  afterEach(() => {
    setAssetStorageDriverForTests(null);
    rmSync(assetsDir, { recursive: true, force: true });
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('uploads a video by multipart, serves it whole and by range, and hides it in a private space', async () => {
    const owner = await setupOwner();
    const created = await createSpaceRoute(
      jsonRequest('/api/admin/spaces', { slug: 'film', name: 'Film', visibility: 'private' }, owner.cookie),
    );
    expect(created.status).toBe(201);

    const video = fakeVideo(2 * S3_PART_BYTES + 300_000);
    const uploaded = await uploadAssetRoute(
      multipartRequest('/api/spaces/film/assets', { bytes: video, filename: 'demo.mp4', alt: 'Launch demo', cookie: owner.cookie }),
      { params: Promise.resolve({ slug: 'film' }) },
    );
    expect(uploaded.status).toBe(201);
    const { asset, markdownRef } = await uploaded.json();
    expect(asset).toMatchObject({ mimeType: 'video/mp4', sizeBytes: video.byteLength, sha256: sha256(video) });
    expect(markdownRef).toBe(`<Video src="/api/spaces/film/assets/${asset.id}" title="Launch demo" />`);
    if (fake) expect(fake.calls.filter((call) => call.url.searchParams.has('partNumber'))).toHaveLength(3);

    const url = `/api/spaces/film/assets/${asset.id}`;
    const params = { params: Promise.resolve({ slug: 'film', id: asset.id }) };
    const whole = await getAssetRoute(getRequest(url, {}, owner.cookie), params);
    expect(whole.status).toBe(200);
    expect(whole.headers.get('accept-ranges')).toBe('bytes');
    expect(whole.headers.get('content-type')).toBe('video/mp4');
    expect(whole.headers.get('content-length')).toBe(String(video.byteLength));
    expect(sha256(new Uint8Array(await whole.arrayBuffer()))).toBe(sha256(video));

    const first = await getAssetRoute(getRequest(url, { range: 'bytes=0-1' }, owner.cookie), params);
    expect(first.status).toBe(206);
    expect(first.headers.get('content-range')).toBe(`bytes 0-1/${video.byteLength}`);
    expect(first.headers.get('content-length')).toBe('2');
    expect(Buffer.from(await first.arrayBuffer()).equals(Buffer.from(video.subarray(0, 2)))).toBe(true);

    const middle = await getAssetRoute(getRequest(url, { range: `bytes=${S3_PART_BYTES - 5}-${S3_PART_BYTES + 4}` }, owner.cookie), params);
    expect(middle.status).toBe(206);
    expect(Buffer.from(await middle.arrayBuffer()).equals(Buffer.from(video.subarray(S3_PART_BYTES - 5, S3_PART_BYTES + 5)))).toBe(true);

    const tail = await getAssetRoute(getRequest(url, { range: 'bytes=-10' }, owner.cookie), params);
    expect(tail.headers.get('content-range')).toBe(`bytes ${video.byteLength - 10}-${video.byteLength - 1}/${video.byteLength}`);
    expect(Buffer.from(await tail.arrayBuffer()).equals(Buffer.from(video.subarray(-10)))).toBe(true);

    const beyond = await getAssetRoute(getRequest(url, { range: `bytes=${video.byteLength}-` }, owner.cookie), params);
    expect(beyond.status).toBe(416);
    expect(beyond.headers.get('content-range')).toBe(`bytes */${video.byteLength}`);

    const multi = await getAssetRoute(getRequest(url, { range: 'bytes=0-1,5-6' }, owner.cookie), params);
    expect(multi.status).toBe(200);
    await multi.body?.cancel();
    const staleIfRange = await getAssetRoute(getRequest(url, { range: 'bytes=0-1', 'if-range': '"other"' }, owner.cookie), params);
    expect(staleIfRange.status).toBe(200);
    await staleIfRange.body?.cancel();
    const sameIfRange = await getAssetRoute(getRequest(url, { range: 'bytes=0-1', 'if-range': `"${asset.sha256}"` }, owner.cookie), params);
    expect(sameIfRange.status).toBe(206);
    await sameIfRange.body?.cancel();

    const anonymous = await getAssetRoute(getRequest(url, { range: 'bytes=0-1' }), params);
    expect(anonymous.status).toBe(404);

    await deleteAsset(owner.principal, 'film', asset.id);
    expect((await getAssetRoute(getRequest(url, { range: 'bytes=0-1' }, owner.cookie), params)).status).toBe(404);
    await restoreAsset(owner.principal, 'film', asset.id);
    const restored = await getAssetRoute(getRequest(url, { range: 'bytes=0-1' }, owner.cookie), params);
    expect(restored.status).toBe(206);
    await restored.body?.cancel();
  });

  it('refuses oversized videos and images while streaming and leaves no stored object', async () => {
    const owner = await setupOwner();
    process.env.NEXTSTIAN_ASSET_MAX_VIDEO_MB = '1';
    const before = objectCount();

    const tooBig = await uploadAssetRoute(
      multipartRequest('/api/spaces/main/assets', { bytes: fakeVideo(1024 * 1024 + 1), filename: 'big.mp4', cookie: owner.cookie }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(tooBig.status).toBe(413);
    expect(await tooBig.json()).toMatchObject({ error: 'payload_too_large', maxBytes: 1024 * 1024 });

    const bigImage = new Uint8Array(MAX_ASSET_BYTES + 1);
    bigImage.set(PNG_HEAD, 0);
    const imageRes = await uploadAssetRoute(
      multipartRequest('/api/spaces/main/assets', { bytes: bigImage, filename: 'big.png', cookie: owner.cookie }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(imageRes.status).toBe(413);
    expect(await imageRes.json()).toMatchObject({ maxBytes: MAX_ASSET_BYTES });

    const token = await issueAssetUploadToken(owner.principal, 'main', { filename: 'clip.mp4' });
    const streamed = await putTokenUploadRoute(streamingPut(token.uploadUrl, fakeVideo(3 * 1024 * 1024)), {
      params: Promise.resolve({ token: token.uploadToken }),
    });
    expect(streamed.status).toBe(413);
    expect(objectCount()).toBe(before);
    if (fake) expect(fake.uploads.size).toBe(0);
  });

  it('takes a video through an upload link by raw PUT and by multipart, and spends the link', async () => {
    const owner = await setupOwner();
    const token = await issueAssetUploadToken(owner.principal, 'main', { filename: 'clip.mp4', alt: 'Clip' });
    expect(token).toMatchObject({ maxVideoBytes: 500 * 1024 * 1024, maxImageBytes: MAX_ASSET_BYTES, maxBytes: 500 * 1024 * 1024 });
    expect(token.markdownRef).toBe(`<Video src="/api/spaces/main/assets/${token.assetId}" title="Clip" />`);

    const video = fakeVideo(3 * 1024 * 1024 + 11, WEBM_HEAD);
    const params = { params: Promise.resolve({ token: token.uploadToken }) };
    const res = await putTokenUploadRoute(streamingPut(token.uploadUrl, video, video.byteLength), params);
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.asset).toMatchObject({ id: token.assetId, mimeType: 'video/webm', sizeBytes: video.byteLength, sha256: sha256(video) });
    expect(body.markdownRef).toBe(`<Video src="/api/spaces/main/assets/${token.assetId}" title="clip.mp4" />`);
    expect((await putTokenUploadRoute(streamingPut(token.uploadUrl, video), params)).status).toBe(410);

    const second = await issueAssetUploadToken(owner.principal, 'main', { filename: 'clip.mov' });
    const form = await postTokenUploadRoute(
      multipartRequest(second.uploadUrl, { bytes: fakeVideo(200_000, MOV_HEAD), filename: 'clip.mov' }),
      { params: Promise.resolve({ token: second.uploadToken }) },
    );
    expect(form.status).toBe(201);
    expect((await form.json()).asset.mimeType).toBe('video/quicktime');
  });

  it('holds proposal-mode videos for review and limits how many wait', async () => {
    const owner = await setupOwner();
    const issued = await issueKey(owner.principal, {
      name: 'Propose Video Key',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      spaceSlugs: ['main'],
      writeMode: 'propose',
    });
    const principal = (await verifyToken(issued.token))!;
    const link = await issueAssetUploadToken(principal, 'main', { filename: 'a.mp4' });
    expect(link).toMatchObject({ pendingReview: true, maxImageBytes: 5 * 1024 * 1024, maxVideoBytes: 500 * 1024 * 1024 });

    const ids: string[] = [];
    for (let index = 0; index < PENDING_VIDEO_MAX_COUNT; index += 1) {
      const res = await uploadAssetRoute(
        multipartRequest('/api/spaces/main/assets', { bytes: fakeVideo(100_000), filename: `v${index}.mp4`, bearer: issued.token }),
        { params: Promise.resolve({ slug: 'main' }) },
      );
      expect(res.status).toBe(201);
      const { asset } = await res.json();
      expect(asset.pendingReview).toBe(true);
      ids.push(asset.id);
    }
    const over = await uploadAssetRoute(
      multipartRequest('/api/spaces/main/assets', { bytes: fakeVideo(100_000), filename: 'over.mp4', bearer: issued.token }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(over.status).toBe(413);
    expect(await over.json()).toMatchObject({ error: 'pending_quota_exceeded', maxCount: PENDING_VIDEO_MAX_COUNT });

    // Videos are counted apart from images: an image still goes through.
    const image = await uploadAssetRoute(
      multipartRequest('/api/spaces/main/assets', { bytes: concat(PNG_HEAD, new Uint8Array(64)), filename: 'shot.png', bearer: issued.token }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(image.status).toBe(201);

    const params = { params: Promise.resolve({ slug: 'main', id: ids[0] }) };
    expect((await getAssetRoute(getRequest(`/api/spaces/main/assets/${ids[0]}`, { range: 'bytes=0-1' }), params)).status).toBe(404);
    const own = await getAssetRoute(
      getRequest(`/api/spaces/main/assets/${ids[0]}`, { range: 'bytes=0-1', authorization: `Bearer ${issued.token}` }),
      params,
    );
    expect(own.status).toBe(206);
    await own.body?.cancel();
  });

  it('counts videos still uploading against the review quota', async () => {
    const owner = await setupOwner();
    const issued = await issueKey(owner.principal, {
      name: 'Propose Video Key',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      spaceSlugs: ['main'],
      writeMode: 'propose',
    });
    const principal = (await verifyToken(issued.token))!;
    if (principal.kind !== 'api_key') throw new Error('expected an API key principal');
    const upload = (name: string) =>
      uploadAssetRoute(multipartRequest('/api/spaces/main/assets', { bytes: fakeVideo(100_000), filename: name, bearer: issued.token }), {
        params: Promise.resolve({ slug: 'main' }),
      });
    for (let index = 0; index < PENDING_VIDEO_MAX_COUNT - 1; index += 1) expect((await upload(`v${index}.mp4`)).status).toBe(201);

    const uploading = acquireVideoUploadSlot(`user:${principal.userId}`);
    uploading.holdPending(submitterIdOf(principal), 0);
    try {
      const over = await upload('over.mp4');
      expect(over.status).toBe(413);
      expect(await over.json()).toMatchObject({ error: 'pending_quota_exceeded' });
    } finally {
      uploading.release();
    }
    expect((await upload('last.mp4')).status).toBe(201);
  });

  it('answers 429 with Retry-After while the account is busy, keeps the upload link, and frees slots after failures', async () => {
    const owner = await setupOwner();
    const account = `user:${owner.principal.userId}`;
    const token = await issueAssetUploadToken(owner.principal, 'main', { filename: 'clip.mp4' });
    const tokenParams = { params: Promise.resolve({ token: token.uploadToken }) };
    const before = objectCount();
    const held = Array.from({ length: MAX_VIDEO_UPLOADS_PER_ACCOUNT }, () => acquireVideoUploadSlot(account));
    try {
      const busy = await uploadAssetRoute(
        multipartRequest('/api/spaces/main/assets', { bytes: fakeVideo(100_000), filename: 'busy.mp4', cookie: owner.cookie }),
        { params: Promise.resolve({ slug: 'main' }) },
      );
      expect(busy.status).toBe(429);
      expect(busy.headers.get('retry-after')).toBe('30');
      expect(await busy.json()).toMatchObject({ error: 'upload_busy', retryAfterSeconds: 30 });

      const viaLink = await putTokenUploadRoute(streamingPut(token.uploadUrl, fakeVideo(100_000)), tokenParams);
      expect(viaLink.status).toBe(429);
      expect(viaLink.headers.get('retry-after')).toBe('30');
      expect(objectCount()).toBe(before);

      const image = await uploadAssetRoute(
        multipartRequest('/api/spaces/main/assets', { bytes: concat(PNG_HEAD, new Uint8Array(64)), filename: 'shot.png', cookie: owner.cookie }),
        { params: Promise.resolve({ slug: 'main' }) },
      );
      expect(image.status).toBe(201);
    } finally {
      held.forEach((slot) => slot.release());
    }

    expect((await putTokenUploadRoute(streamingPut(token.uploadUrl, fakeVideo(100_000)), tokenParams)).status).toBe(201);
    process.env.NEXTSTIAN_ASSET_MAX_VIDEO_MB = '1';
    const tooBig = await uploadAssetRoute(
      multipartRequest('/api/spaces/main/assets', { bytes: fakeVideo(1024 * 1024 + 1), filename: 'big.mp4', cookie: owner.cookie }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(tooBig.status).toBe(413);
    expect(activeVideoUploads()).toBe(0);
  });
});

afterAll(async () => {
  await closeDb();
});
