import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as createInvitationRoute } from '@/app/api/admin/invitations/route';
import {
  PATCH as patchSpaceMemberRoute,
  POST as createSpaceMemberRoute,
} from '@/app/api/admin/spaces/[slug]/members/route';
import { DELETE as deleteSpaceRoute } from '@/app/api/admin/spaces/[slug]/route';
import { POST as createSpaceRoute } from '@/app/api/admin/spaces/route';
import { POST as postInviteRoute } from '@/app/api/auth/invite/route';
import { POST as postSetupRoute } from '@/app/api/auth/setup/route';
import {
  POST as postTokenUploadRoute,
  PUT as putTokenUploadRoute,
} from '@/app/api/assets/upload/[token]/route';
import {
  DELETE as deleteAssetRoute,
  GET as getAssetRoute,
} from '@/app/api/spaces/[slug]/assets/[id]/route';
import {
  GET as listAssetsRoute,
  POST as uploadAssetRoute,
} from '@/app/api/spaces/[slug]/assets/route';
import {
  AssetStatusError,
  buildAssetMarkdownRef,
  contentDispositionFilename,
  detectImageMagic,
  MAX_ASSET_BYTES,
  maxUploadBytes,
  sanitizeAssetFilename,
  sanitizeMarkdownAlt,
} from '@/lib/assets/magic';
import {
  deleteAsset,
  getAssetContent,
  issueAssetUploadToken,
  listAssets,
  uploadAsset,
} from '@/lib/assets/service';
import { purgeDeletedAssets } from '@/lib/assets/retention';
import {
  createLocalAssetStorageDriver,
  createS3AssetStorageDriver,
  setAssetStorageDriverForTests,
} from '@/lib/assets/storage';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { issueKey, revokeKey, verifyToken } from '@/lib/auth/keys';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { createApiKeyPrincipal, createUserPrincipal } from '@/lib/auth/types';
import { closeDb, getDb, resetDbForTests, schema } from '@/lib/db';
import { DocsError } from '@/lib/errors';
import { removeSpaceMember, updateSpace } from '@/lib/spaces/service';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import * as docs from '@/lib/docs/service';

// Minimal valid raster image byte fixtures
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9,
]);

const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, // RIFF
  0x14, 0x00, 0x00, 0x00, // size
  0x57, 0x45, 0x42, 0x50, // WEBP
  0x56, 0x50, 0x38, 0x20, // VP8
  0x00, 0x00, 0x00, 0x00,
]);

const GIF87A_BYTES = new TextEncoder().encode('GIF87a\x01\x00\x01\x00\x00\x00\x00;');
const GIF89A_BYTES = new TextEncoder().encode('GIF89a\x01\x00\x01\x00\x00\x00\x00;');

// AVIF with major brand 'avif'
const AVIF_MAJOR_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, // box size = 24
  0x66, 0x74, 0x79, 0x70, // 'ftyp'
  0x61, 0x76, 0x69, 0x66, // 'avif'
  0x00, 0x00, 0x00, 0x00, // minor version
  0x6d, 0x69, 0x66, 0x31, // compatible: 'mif1'
  0x6d, 0x69, 0x61, 0x66, // compatible: 'miaf'
]);

// AVIF with major brand 'mif1' and compatible brand 'avif'
const AVIF_COMPAT_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, // box size = 24
  0x66, 0x74, 0x79, 0x70, // 'ftyp'
  0x6d, 0x69, 0x66, 0x31, // 'mif1'
  0x00, 0x00, 0x00, 0x00, // minor version
  0x61, 0x76, 0x69, 0x66, // compatible: 'avif'
  0x6d, 0x69, 0x61, 0x66, // compatible: 'miaf'
]);

// Non-AVIF ISOBMFF (MP4) must be rejected
const MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x14, // box size = 20
  0x66, 0x74, 0x79, 0x70, // 'ftyp'
  0x6d, 0x70, 0x34, 0x32, // 'mp42'
  0x00, 0x00, 0x00, 0x00, // minor version
  0x69, 0x73, 0x6f, 0x6d, // 'isom'
]);

const SVG_BYTES = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);
const XML_SVG_BYTES = new TextEncoder().encode(
  '<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>',
);
const HTML_BYTES = new TextEncoder().encode('<!DOCTYPE html><html><script>alert(1)</script></html>');
const SCRIPT_BYTES = new TextEncoder().encode('<script>alert("xss")</script>');

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'NEXTSTIAN_SETUP_TOKEN',
  'NEXTSTIAN_ALLOWED_HOSTS',
  'NEXTSTIAN_SKIP_STARTER_SEED',
  'NEXTSTIAN_ASSETS_DIR',
  'NEXTSTIAN_S3_BUCKET',
  'NEXTSTIAN_S3_ENDPOINT',
  'NEXTSTIAN_S3_ACCESS_KEY_ID',
  'NEXTSTIAN_S3_SECRET_ACCESS_KEY',
  'NEXTSTIAN_S3_REGION',
] as const;

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
let tempAssetsDir: string | null = null;

function extractCookieHeader(response: Response): string {
  const maybeGetSetCookie = (
    response.headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie;
  const setCookies =
    typeof maybeGetSetCookie === 'function'
      ? maybeGetSetCookie.call(response.headers)
      : response.headers.get('set-cookie')
        ? [response.headers.get('set-cookie')!]
        : [];
  return setCookies.map((item) => item.split(';')[0]).join('; ');
}

function makeJsonRequest(
  urlPath: string,
  options: {
    method?: string;
    body?: unknown;
    cookie?: string;
    headers?: Record<string, string>;
    origin?: string;
  } = {},
): Request {
  const origin = options.origin ?? 'http://127.0.0.1:3000';
  const headers = new Headers({
    host: new URL(origin).host,
    ...(options.headers ?? {}),
  });
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json');
  }
  return new Request(`${origin}${urlPath}`, {
    method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

function makeMultipartUploadRequest(
  urlPath: string,
  options: {
    bytes: Uint8Array;
    filename: string;
    contentType?: string;
    alt?: string;
    cookie?: string;
    bearer?: string;
    headers?: Record<string, string>;
    method?: string;
  },
): Request {
  const origin = 'http://127.0.0.1:3000';
  const form = new FormData();
  const file = new File([Buffer.from(options.bytes)], options.filename, {
    type: options.contentType ?? 'application/octet-stream',
  });
  form.set('file', file);
  if (options.alt !== undefined) {
    form.set('alt', options.alt);
  }
  const headers = new Headers({
    host: new URL(origin).host,
    ...(options.headers ?? {}),
  });
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.bearer) headers.set('authorization', `Bearer ${options.bearer}`);
  return new Request(`${origin}${urlPath}`, {
    method: options.method ?? 'POST',
    headers,
    body: form,
  });
}

async function setupOwner() {
  process.env.NEXTSTIAN_SETUP_TOKEN = 'assets-test-setup-token-24-chars-ok';
  const res = await postSetupRoute(
    makeJsonRequest('/api/auth/setup', {
      body: {
        setupToken: 'assets-test-setup-token-24-chars-ok',
        email: 'owner@example.com',
        name: 'Site Owner',
        password: 'OwnerPassword123!',
      },
    }),
  );
  expect(res.status).toBe(201);
  const payload = await res.json();
  return {
    user: payload.user as { id: string; email: string; name: string; role: 'owner' },
    principal: createUserPrincipal({
      id: payload.user.id,
      email: payload.user.email,
      name: payload.user.name,
      role: 'owner',
    }),
    cookie: extractCookieHeader(res),
  };
}

async function inviteUser(
  ownerCookie: string,
  input: { email: string; name: string; role: 'admin' | 'member' },
) {
  const invRes = await createInvitationRoute(
    makeJsonRequest('/api/admin/invitations', {
      cookie: ownerCookie,
      body: { email: input.email, role: input.role },
    }),
  );
  expect(invRes.status).toBe(200);
  const inv = await invRes.json();

  const acceptRes = await postInviteRoute(
    makeJsonRequest('/api/auth/invite', {
      body: {
        token: inv.token,
        email: input.email,
        name: input.name,
        password: 'StrongPassword123!',
      },
    }),
  );
  expect(acceptRes.status).toBe(201);
  const payload = await acceptRes.json();
  return {
    user: payload.user as { id: string; email: string; name: string; role: 'admin' | 'member' },
    principal: createUserPrincipal({
      id: payload.user.id,
      email: payload.user.email,
      name: payload.user.name,
      role: input.role,
    }),
    cookie: extractCookieHeader(acceptRes),
  };
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-nextstian-v04-wave2b-assets-999';
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  tempAssetsDir = mkdtempSync(path.join(tmpdir(), 'nextstian-assets-test-'));
  process.env.NEXTSTIAN_ASSETS_DIR = tempAssetsDir;
  setAssetStorageDriverForTests(null);
});

afterEach(() => {
  setAssetStorageDriverForTests(null);
  if (tempAssetsDir) {
    rmSync(tempAssetsDir, { recursive: true, force: true });
    tempAssetsDir = null;
  }
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

afterAll(async () => {
  await closeDb();
});

describe('magic byte detection, size limits, and filename/alt sanitization', () => {
  it('accepts valid PNG, JPEG, WebP, GIF87a, GIF89a, and AVIF magic bytes', () => {
    expect(detectImageMagic(PNG_BYTES)).toEqual({ mimeType: 'image/png', ext: 'png' });
    expect(detectImageMagic(JPEG_BYTES)).toEqual({ mimeType: 'image/jpeg', ext: 'jpg' });
    expect(detectImageMagic(WEBP_BYTES)).toEqual({ mimeType: 'image/webp', ext: 'webp' });
    expect(detectImageMagic(GIF87A_BYTES)).toEqual({ mimeType: 'image/gif', ext: 'gif' });
    expect(detectImageMagic(GIF89A_BYTES)).toEqual({ mimeType: 'image/gif', ext: 'gif' });
    expect(detectImageMagic(AVIF_MAJOR_BYTES)).toEqual({ mimeType: 'image/avif', ext: 'avif' });
    expect(detectImageMagic(AVIF_COMPAT_BYTES)).toEqual({ mimeType: 'image/avif', ext: 'avif' });
  });

  it('rejects SVG, XML, HTML, scripts, MP4, arbitrary text, and empty buffers with 400', () => {
    const forbiddenSamples = [
      new Uint8Array(0),
      SVG_BYTES,
      XML_SVG_BYTES,
      HTML_BYTES,
      SCRIPT_BYTES,
      MP4_BYTES,
      new TextEncoder().encode('plain text not an image'),
      new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]), // %PDF-1.7
    ];

    for (const sample of forbiddenSamples) {
      let caught: unknown;
      try {
        detectImageMagic(sample);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DocsError);
      expect((caught as DocsError).status).toBe(400);
    }
  });

  it('rejects files larger than 10 MiB with HTTP 413', () => {
    const oversized = new Uint8Array(MAX_ASSET_BYTES + 1);
    oversized.set(PNG_BYTES, 0);

    let caught: unknown;
    try {
      detectImageMagic(oversized);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AssetStatusError);
    expect(caught).toBeInstanceOf(DocsError);
    expect((caught as DocsError).status).toBe(413);
  });

  it('sanitizes filenames against traversal/header-injection and escapes Markdown alt text', () => {
    expect(sanitizeAssetFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeAssetFilename('C:\\evil\\path\\photo.png')).toBe('photo.png');
    expect(sanitizeAssetFilename('bad"\r\nX-Injected: 1;name.png')).not.toMatch(/["\r\n;]/);
    expect(sanitizeAssetFilename('\0\x01\x02', 'png')).toBe('asset.png');
    expect(contentDispositionFilename('foo"\r\n;bar.png')).toBe('foobar.png');

    expect(sanitizeMarkdownAlt('Arch [v1]\n(diagram)')).toBe('Arch \\[v1\\] (diagram)');
    expect(buildAssetMarkdownRef('main', 'ast_0123456789abcdef', 'img [1]\r\n')).toBe(
      '![img \\[1\\]](/api/spaces/main/assets/ast_0123456789abcdef)',
    );
  });
});

describe('storage drivers (Local persistent volume + S3/R2 native SigV4)', () => {
  it('stores, reads, and idempotently deletes files on local disk while blocking traversal', async () => {
    const driver = createLocalAssetStorageDriver(tempAssetsDir!);
    await driver.put('space_main/ast_0001.png', PNG_BYTES, 'image/png');
    const fetched = await driver.get('space_main/ast_0001.png');
    expect(fetched).toEqual(PNG_BYTES);

    await driver.delete('space_main/ast_0001.png');
    expect(await driver.get('space_main/ast_0001.png')).toBeNull();
    // Idempotent delete on missing file should not throw
    await expect(driver.delete('space_main/ast_0001.png')).resolves.toBeUndefined();

    // Path traversal keys must be rejected
    await expect(driver.put('../escape.png', PNG_BYTES, 'image/png')).rejects.toThrow(DocsError);
    await expect(driver.get('/etc/passwd')).rejects.toThrow(DocsError);
    await expect(driver.delete('space_main\\..\\evil.png')).rejects.toThrow(DocsError);
    await expect(driver.get('space_main/bad\0key.png')).rejects.toThrow(DocsError);
  });

  it('signs PUT, GET, and DELETE requests with AWS SigV4 using path-style URLs', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: Uint8Array }> = [];
    const store = new Map<string, Uint8Array>();

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      const hdrs = new Headers(init?.headers);
      const headerMap: Record<string, string> = {};
      hdrs.forEach((v, k) => {
        headerMap[k.toLowerCase()] = v;
      });
      const body =
        init?.body instanceof Uint8Array
          ? new Uint8Array(init.body)
          : init?.body instanceof ArrayBuffer
            ? new Uint8Array(init.body)
            : undefined;
      calls.push({ url, method, headers: headerMap, body });

      if (method === 'PUT') {
        store.set(url, body ?? new Uint8Array(0));
        return new Response(null, { status: 200 });
      }
      if (method === 'GET') {
        const hit = store.get(url);
        if (!hit) return new Response('Not Found', { status: 404 });
        return new Response(Buffer.from(hit), { status: 200 });
      }
      if (method === 'DELETE') {
        store.delete(url);
        return new Response(null, { status: 204 });
      }
      return new Response('Method Not Allowed', { status: 405 });
    });

    const driver = createS3AssetStorageDriver({
      bucket: 'nextstian-assets',
      endpoint: 'https://r2-account.r2.cloudflarestorage.com/',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'auto',
      fetchImpl: mockFetch,
      now: () => new Date('2026-12-26T06:00:00.000Z'),
    });

    const key = 'space_main/ast_abcdef0123456789.png';
    await driver.put(key, PNG_BYTES, 'image/png');

    expect(calls[0].method).toBe('PUT');
    expect(calls[0].url).toBe(
      'https://r2-account.r2.cloudflarestorage.com/nextstian-assets/space_main/ast_abcdef0123456789.png',
    );
    expect(calls[0].headers['x-amz-date']).toBe('20261226T060000Z');
    expect(calls[0].headers['x-amz-content-sha256']).toBe(
      createHash('sha256').update(PNG_BYTES).digest('hex'),
    );
    expect(calls[0].headers['content-type']).toBe('image/png');
    expect(calls[0].headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261226\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );

    const downloaded = await driver.get(key);
    expect(downloaded).toEqual(PNG_BYTES);
    expect(calls[1].method).toBe('GET');
    expect(calls[1].headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261226\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );

    await driver.delete(key);
    expect(calls[2].method).toBe('DELETE');
    expect(calls[2].headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=/);

    const missing = await driver.get(key);
    expect(missing).toBeNull();
  });

  it('attaches AbortSignal timeout on S3 requests and handles 403 NoSuchKey vs 403 AccessDenied', async () => {
    const seenSignals: Array<AbortSignal | null | undefined> = [];
    let nextGetResponse: () => Response = () => new Response(null, { status: 404 });

    const mockFetch: typeof fetch = vi.fn(async (_input, init) => {
      seenSignals.push(init?.signal);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'PUT') return new Response(null, { status: 200 });
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return nextGetResponse();
    });

    const driver = createS3AssetStorageDriver({
      bucket: 'nextstian-assets',
      endpoint: 'https://r2-account.r2.cloudflarestorage.com',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'auto',
      fetchImpl: mockFetch,
    });

    await driver.put('space_main/ast_01.png', PNG_BYTES, 'image/png');
    await driver.delete('space_main/ast_01.png');

    // 403 with NoSuchKey XML (bucket without ListBucket permission) -> gracefully returns null
    nextGetResponse = () =>
      new Response(
        '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>',
        { status: 403, headers: { 'content-type': 'application/xml' } },
      );
    expect(await driver.get('space_main/missing.png')).toBeNull();

    // True 403 AccessDenied -> throws clear sanitized error
    nextGetResponse = () =>
      new Response(
        '<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code><Message>Access Denied secret-bucket-info</Message></Error>',
        { status: 403, headers: { 'content-type': 'application/xml' } },
      );
    await expect(driver.get('space_main/forbidden.png')).rejects.toThrow(
      /S3 GET forbidden \(HTTP 403: AccessDenied\)/,
    );

    // Every PUT/DELETE/GET call passed an AbortSignal instance
    expect(seenSignals).toHaveLength(4);
    for (const sig of seenSignals) {
      expect(sig).toBeInstanceOf(AbortSignal);
    }
  });
});

describe('HTTP asset routes, strict 404 cross-space isolation, security headers & RBAC', () => {
  beforeEach(async () => {
    resetAuthCache();
    resetRateLimitsForTests();
    await resetDbForTests({ dataDir: 'memory://' });
  });
  it('enforces cross-space 404 isolation for identical sha256 PNGs and verifies security headers', async () => {
    const owner = await setupOwner();
    const outsider = await inviteUser(owner.cookie, {
      email: 'outsider@example.com',
      name: 'Outsider',
      role: 'member',
    });

    // Create private space "secret" and internal space "team"
    const secretRes = await createSpaceRoute(
      makeJsonRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'secret', name: 'Secret Space', visibility: 'private' },
      }),
    );
    expect(secretRes.status).toBe(201);

    const teamRes = await createSpaceRoute(
      makeJsonRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'team', name: 'Team Internal', visibility: 'internal' },
      }),
    );
    expect(teamRes.status).toBe(201);

    // Upload the EXACT same PNG bytes into both `main` (public) and `secret` (private) and `team` (internal)
    // Intentionally send deceptive Content-Type `image/svg+xml` and dirty filename to verify magic-byte override
    const upMain = await uploadAssetRoute(
      makeMultipartUploadRequest('/api/spaces/main/assets', {
        bytes: PNG_BYTES,
        filename: '../../evil"\r\n;logo.svg',
        contentType: 'image/svg+xml',
        alt: 'Logo [Main]',
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(upMain.status).toBe(201);
    const mainPayload = await upMain.json();
    expect(mainPayload.asset.mimeType).toBe('image/png');
    expect(mainPayload.markdownRef).toBe(
      `![Logo \\[Main\\]](/api/spaces/main/assets/${mainPayload.asset.id})`,
    );

    const upSecret = await uploadAssetRoute(
      makeMultipartUploadRequest('/api/spaces/secret/assets', {
        bytes: PNG_BYTES,
        filename: 'secret-diagram.png',
        contentType: 'image/png',
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ slug: 'secret' }) },
    );
    expect(upSecret.status).toBe(201);
    const secretPayload = await upSecret.json();
    expect(secretPayload.asset.sha256).toBe(mainPayload.asset.sha256);
    expect(secretPayload.asset.id).not.toBe(mainPayload.asset.id);

    const upTeam = await uploadAssetRoute(
      makeMultipartUploadRequest('/api/spaces/team/assets', {
        bytes: WEBP_BYTES,
        filename: 'team-shot.webp',
        contentType: 'image/webp',
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ slug: 'team' }) },
    );
    expect(upTeam.status).toBe(201);
    const teamPayload = await upTeam.json();

    // 1. Anonymous & non-member accessing private space assets -> unified 404
    const anonSecretList = await listAssetsRoute(
      makeJsonRequest('/api/spaces/secret/assets'),
      { params: Promise.resolve({ slug: 'secret' }) },
    );
    expect(anonSecretList.status).toBe(404);

    const anonSecretGet = await getAssetRoute(
      makeJsonRequest(`/api/spaces/secret/assets/${secretPayload.asset.id}`),
      { params: Promise.resolve({ slug: 'secret', id: secretPayload.asset.id }) },
    );
    expect(anonSecretGet.status).toBe(404);

    const outsiderSecretGet = await getAssetRoute(
      makeJsonRequest(`/api/spaces/secret/assets/${secretPayload.asset.id}`, {
        cookie: outsider.cookie,
      }),
      { params: Promise.resolve({ slug: 'secret', id: secretPayload.asset.id }) },
    );
    expect(outsiderSecretGet.status).toBe(404);

    const outsiderSecretDelete = await deleteAssetRoute(
      makeJsonRequest(`/api/spaces/secret/assets/${secretPayload.asset.id}`, {
        method: 'DELETE',
        cookie: outsider.cookie,
      }),
      { params: Promise.resolve({ slug: 'secret', id: secretPayload.asset.id }) },
    );
    expect(outsiderSecretDelete.status).toBe(404);

    // 2. Cross-space assetId probe: asking `main` for `secret`'s assetId -> unified 404!
    const crossSpaceProbe = await getAssetRoute(
      makeJsonRequest(`/api/spaces/main/assets/${secretPayload.asset.id}`),
      { params: Promise.resolve({ slug: 'main', id: secretPayload.asset.id }) },
    );
    expect(crossSpaceProbe.status).toBe(404);

    // 3. Anonymous GET on public `main` asset -> 200 with strict security headers, short revalidated cache & magic-normalized extension
    const anonMainGet = await getAssetRoute(
      makeJsonRequest(`/api/spaces/main/assets/${mainPayload.asset.id}`),
      { params: Promise.resolve({ slug: 'main', id: mainPayload.asset.id }) },
    );
    expect(anonMainGet.status).toBe(200);
    expect(anonMainGet.headers.get('content-type')).toBe('image/png');
    expect(anonMainGet.headers.get('x-content-type-options')).toBe('nosniff');
    expect(anonMainGet.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    const mainDisposition = anonMainGet.headers.get('content-disposition') ?? '';
    expect(mainDisposition).toMatch(/^inline; filename="[^"\r\n;]+\.png"$/);
    expect(mainDisposition).not.toContain('.svg');
    expect(anonMainGet.headers.get('cache-control')).toBe('public, max-age=60, must-revalidate');
    expect(anonMainGet.headers.get('cache-control')).not.toContain('immutable');
    expect(new Uint8Array(await anonMainGet.arrayBuffer())).toEqual(PNG_BYTES);

    // Also verify anonymous GET /api/spaces/main/assets strips internal member ID & real name,
    // while authenticated callers still receive full uploader metadata
    const anonMainList = await listAssetsRoute(
      makeJsonRequest('/api/spaces/main/assets'),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(anonMainList.status).toBe(200);
    const anonListRaw = await anonMainList.text();
    expect(anonListRaw).not.toContain(owner.user.id);
    expect(anonListRaw).not.toContain(owner.user.name);
    const anonListParsed = JSON.parse(anonListRaw) as {
      assets: Array<{ id: string; uploadedById: string | null; uploadedByName: string }>;
    };
    expect(anonListParsed.assets).toHaveLength(1);
    expect(anonListParsed.assets[0].uploadedById).toBeNull();
    expect(anonListParsed.assets[0].uploadedByName).toBe('Maintainer');

    const authedMainList = await listAssetsRoute(
      makeJsonRequest('/api/spaces/main/assets', { cookie: owner.cookie }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(authedMainList.status).toBe(200);
    const authedListParsed = (await authedMainList.json()) as {
      assets: Array<{ id: string; uploadedById: string | null; uploadedByName: string }>;
    };
    expect(authedListParsed.assets[0].uploadedById).toBe(owner.user.id);
    expect(authedListParsed.assets[0].uploadedByName).toBe(owner.user.name);

    // 4. Logged-in user or any Authorization header on public space -> `private, no-store`
    const authedMainGet = await getAssetRoute(
      makeJsonRequest(`/api/spaces/main/assets/${mainPayload.asset.id}`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ slug: 'main', id: mainPayload.asset.id }) },
    );
    expect(authedMainGet.status).toBe(200);
    expect(authedMainGet.headers.get('cache-control')).toBe('private, no-store');

    const badBearerMainGet = await getAssetRoute(
      makeJsonRequest(`/api/spaces/main/assets/${mainPayload.asset.id}`, {
        headers: { authorization: 'Bearer invalid_token' },
      }),
      { params: Promise.resolve({ slug: 'main', id: mainPayload.asset.id }) },
    );
    expect(badBearerMainGet.status).toBe(200);
    expect(badBearerMainGet.headers.get('cache-control')).toBe('private, no-store');

    // 5. Private & internal spaces -> ALWAYS `private, no-store` + strict security headers
    const ownerSecretGet = await getAssetRoute(
      makeJsonRequest(`/api/spaces/secret/assets/${secretPayload.asset.id}`, {
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ slug: 'secret', id: secretPayload.asset.id }) },
    );
    expect(ownerSecretGet.status).toBe(200);
    expect(ownerSecretGet.headers.get('x-content-type-options')).toBe('nosniff');
    expect(ownerSecretGet.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(ownerSecretGet.headers.get('cache-control')).toBe('private, no-store');

    const memberTeamGet = await getAssetRoute(
      makeJsonRequest(`/api/spaces/team/assets/${teamPayload.asset.id}`, {
        cookie: outsider.cookie,
      }),
      { params: Promise.resolve({ slug: 'team', id: teamPayload.asset.id }) },
    );
    expect(memberTeamGet.status).toBe(200);
    expect(memberTeamGet.headers.get('content-type')).toBe('image/webp');
    expect(memberTeamGet.headers.get('cache-control')).toBe('private, no-store');

    // 6. Deleting `main` asset does NOT break `secret`'s identical-sha256 asset (independent storage keys)
    const delMain = await deleteAssetRoute(
      makeJsonRequest(`/api/spaces/main/assets/${mainPayload.asset.id}`, {
        method: 'DELETE',
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ slug: 'main', id: mainPayload.asset.id }) },
    );
    expect(delMain.status).toBe(200);
    expect(await delMain.json()).toEqual({ deleted: true, id: mainPayload.asset.id });

    const stillThere = await getAssetContent(owner.principal, 'secret', secretPayload.asset.id);
    expect(stillThere.bytes).toEqual(PNG_BYTES);
  });

  it('rejects disguised SVG uploads (400), oversized Content-Length (413), untrusted hosts (403), and propose-mode deletes (403)', async () => {
    const owner = await setupOwner();
    const viewer = await inviteUser(owner.cookie, {
      email: 'viewer@example.com',
      name: 'Space Viewer',
      role: 'member',
    });

    const demoteRes = await patchSpaceMemberRoute(
      makeJsonRequest('/api/admin/spaces/main/members', {
        method: 'PATCH',
        cookie: owner.cookie,
        body: { userId: viewer.user.id, role: 'viewer' },
      }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(demoteRes.status).toBe(200);

    // SVG disguised as .png with image/png Content-Type -> 400
    const svgUpload = await uploadAssetRoute(
      makeMultipartUploadRequest('/api/spaces/main/assets', {
        bytes: SVG_BYTES,
        filename: 'disguised.png',
        contentType: 'image/png',
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(svgUpload.status).toBe(400);

    // Oversized Content-Length header pre-check -> 413
    const hugeHeaderReq = makeMultipartUploadRequest('/api/spaces/main/assets', {
      bytes: PNG_BYTES,
      filename: 'huge.png',
      contentType: 'image/png',
      cookie: owner.cookie,
      headers: { 'content-length': String(maxUploadBytes() + 1024 * 1024) },
    });
    const hugeRes = await uploadAssetRoute(hugeHeaderReq, {
      params: Promise.resolve({ slug: 'main' }),
    });
    expect(hugeRes.status).toBe(413);

    // Viewer cannot upload -> 403
    const viewerUpload = await uploadAssetRoute(
      makeMultipartUploadRequest('/api/spaces/main/assets', {
        bytes: PNG_BYTES,
        filename: 'viewer.png',
        contentType: 'image/png',
        cookie: viewer.cookie,
      }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(viewerUpload.status).toBe(403);

    // API key upload blocked with 403 when allowMcpWrite = false
    const noMcpKey = await issueKey(owner.principal, {
      name: 'Blocked Upload Key',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'direct',
      spaceSlugs: ['main'],
    });
    await updateSpace(owner.principal, 'main', { allowMcpWrite: false });
    const blockedKeyUpload = await uploadAssetRoute(
      makeMultipartUploadRequest('/api/spaces/main/assets', {
        bytes: PNG_BYTES,
        filename: 'key-blocked.png',
        contentType: 'image/png',
        bearer: noMcpKey.token,
      }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(blockedKeyUpload.status).toBe(403);
    await updateSpace(owner.principal, 'main', { allowMcpWrite: true });

    // Untrusted Host rejected directly (since excluded from proxy.ts) -> 403
    const evilHostReq = makeJsonRequest('/api/spaces/main/assets', {
      headers: { host: 'evil.attacker.example' },
    });
    const evilRes = await listAssetsRoute(evilHostReq, {
      params: Promise.resolve({ slug: 'main' }),
    });
    expect(evilRes.status).toBe(403);

    // Propose-mode API key cannot delete assets -> 403
    const uploaded = await uploadAsset(owner.principal, 'main', {
      filename: 'keep.png',
      bytes: PNG_BYTES,
    });
    const proposeKey = createApiKeyPrincipal({
      keyId: 'key_propose_01',
      keyName: 'Propose Bot',
      userId: owner.user.id,
      userRole: 'owner',
      scopes: ['read', 'write', 'delete'],
      pathPrefixes: [''],
      spaceIds: ['space_main'],
      writeMode: 'propose',
    });
    await expect(deleteAsset(proposeKey, 'main', uploaded.asset.id)).rejects.toMatchObject({
      code: 'forbidden',
      status: 403,
    });
  });
});

describe('MCP single-use upload tokens, 5-way concurrent replay protection & post-issuance revocation', () => {
  beforeEach(async () => {
    resetAuthCache();
    resetRateLimitsForTests();
    await resetDbForTests({ dataDir: 'memory://' });
  });
  it('issues hashed token, accepts PUT & POST multipart upload, and makes pre-allocated assetId immediately readable', async () => {
    const owner = await setupOwner();
    const { token: apiToken } = await issueKey(owner.principal, {
      name: 'MCP Uploader',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'direct',
      spaceSlugs: ['main'],
    });
    const apiPrincipal = await verifyToken(apiToken);
    expect(apiPrincipal).not.toBeNull();

    // 1. Issue token and verify DB only stores SHA-256 hash (never plaintext token)
    const issued = await issueAssetUploadToken(apiPrincipal!, 'main', {
      filename: 'architecture.png',
      ttlSeconds: 300,
    });
    expect(issued.assetId).toMatch(/^ast_[0-9a-f]{16}$/);
    expect(issued.uploadUrl).toBe(`/api/assets/upload/${issued.uploadToken}`);
    expect(issued.markdownRef).toBe(`![architecture.png](/api/spaces/main/assets/${issued.assetId})`);

    const db = getDb();
    const tokenRows = await db.select().from(schema.assetUploadTokens);
    expect(tokenRows).toHaveLength(1);
    expect(tokenRows[0].tokenHash).toBe(
      createHash('sha256').update(issued.uploadToken, 'utf8').digest('hex'),
    );
    expect(tokenRows[0].tokenHash).not.toBe(issued.uploadToken);

    // 2. PUT raw PNG bytes to /api/assets/upload/[token]
    const putReq = new Request(`http://127.0.0.1:3000${issued.uploadUrl}`, {
      method: 'PUT',
      headers: { host: '127.0.0.1:3000', 'content-type': 'image/png' },
      body: Buffer.from(PNG_BYTES),
    });
    const putRes = await putTokenUploadRoute(putReq, {
      params: Promise.resolve({ token: issued.uploadToken }),
    });
    expect(putRes.status).toBe(201);
    expect(putRes.headers.get('cache-control')).toBe('private, no-store');
    const putPayload = await putRes.json();
    expect(putPayload.asset.id).toBe(issued.assetId);
    expect(putPayload.markdownRef).toBe(issued.markdownRef);

    // 3. Asset is immediately readable via GET /api/spaces/main/assets/[assetId]
    const getRes = await getAssetRoute(
      makeJsonRequest(`/api/spaces/main/assets/${issued.assetId}`),
      { params: Promise.resolve({ slug: 'main', id: issued.assetId }) },
    );
    expect(getRes.status).toBe(200);
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(PNG_BYTES);

    // 4. POST multipart/form-data to a second token also succeeds
    const issued2 = await issueAssetUploadToken(apiPrincipal!, 'main', {
      filename: 'chart.jpg',
    });
    const postReq = makeMultipartUploadRequest(issued2.uploadUrl, {
      bytes: JPEG_BYTES,
      filename: 'chart.jpg',
      contentType: 'image/jpeg',
    });
    const postRes = await postTokenUploadRoute(postReq, {
      params: Promise.resolve({ token: issued2.uploadToken }),
    });
    expect(postRes.status).toBe(201);
    const postPayload = await postRes.json();
    expect(postPayload.asset.id).toBe(issued2.assetId);
    expect(postPayload.asset.mimeType).toBe('image/jpeg');
  });

  it('allows strictly 1 success under 5-way concurrent replay of the same upload token', async () => {
    const owner = await setupOwner();
    const issued = await issueAssetUploadToken(owner.principal, 'main', {
      filename: 'race.png',
    });

    const responses = await Promise.all(
      Array.from({ length: 5 }, () => {
        const req = new Request(`http://127.0.0.1:3000${issued.uploadUrl}`, {
          method: 'PUT',
          headers: { host: '127.0.0.1:3000', 'content-type': 'image/png' },
          body: Buffer.from(PNG_BYTES),
        });
        return putTokenUploadRoute(req, {
          params: Promise.resolve({ token: issued.uploadToken }),
        });
      }),
    );

    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses).toEqual([201, 410, 410, 410, 410]);

    const assets = await listAssets(owner.principal, 'main');
    expect(assets).toHaveLength(1);
    expect(assets[0].id).toBe(issued.assetId);
  });

  it('rejects unknown tokens (404), expired tokens (410), and oversized streaming bodies (413)', async () => {
    const owner = await setupOwner();

    // Unknown token -> 404
    const unknownReq = new Request('http://127.0.0.1:3000/api/assets/upload/nonexistent_tok', {
      method: 'PUT',
      headers: { host: '127.0.0.1:3000' },
      body: Buffer.from(PNG_BYTES),
    });
    const unknownRes = await putTokenUploadRoute(unknownReq, {
      params: Promise.resolve({ token: 'nonexistent_tok' }),
    });
    expect(unknownRes.status).toBe(404);

    // Expired token -> 410
    const issued = await issueAssetUploadToken(owner.principal, 'main', {
      filename: 'expired.png',
    });
    const db = getDb();
    await db
      .update(schema.assetUploadTokens)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(schema.assetUploadTokens.assetId, issued.assetId));

    const expiredReq = new Request(`http://127.0.0.1:3000${issued.uploadUrl}`, {
      method: 'PUT',
      headers: { host: '127.0.0.1:3000' },
      body: Buffer.from(PNG_BYTES),
    });
    const expiredRes = await putTokenUploadRoute(expiredReq, {
      params: Promise.resolve({ token: issued.uploadToken }),
    });
    expect(expiredRes.status).toBe(410);

    // Oversized stream without Content-Length header -> aborted mid-stream with 413
    const issuedHuge = await issueAssetUploadToken(owner.principal, 'main', {
      filename: 'huge.png',
    });
    let chunksPulled = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled > 20) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(1024 * 1024); // 1 MiB per chunk
        if (chunksPulled === 1) chunk.set(PNG_BYTES, 0);
        controller.enqueue(chunk);
      },
    });
    const streamReq = new Request(`http://127.0.0.1:3000${issuedHuge.uploadUrl}`, {
      method: 'PUT',
      headers: { host: '127.0.0.1:3000', 'content-type': 'image/png' },
      body: hugeStream,
      duplex: 'half',
    } as RequestInit);
    const streamRes = await putTokenUploadRoute(streamReq, {
      params: Promise.resolve({ token: issuedHuge.uploadToken }),
    });
    expect(streamRes.status).toBe(413);
    // Aborted as soon as 11th 1 MiB chunk exceeded 10 MiB (never drained all 20 chunks)
    expect(chunksPulled).toBeLessThanOrEqual(12);
  });

  it('blocks token consumption when API key is revoked, allow_mcp_write is disabled, or member is removed', async () => {
    const owner = await setupOwner();
    const editor = await inviteUser(owner.cookie, {
      email: 'editor@example.com',
      name: 'Space Editor',
      role: 'member',
    });

    // Create private space and add editor
    const privRes = await createSpaceRoute(
      makeJsonRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'eng', name: 'Engineering', visibility: 'private', allowMcpWrite: true },
      }),
    );
    expect(privRes.status).toBe(201);

    const addMemRes = await createSpaceMemberRoute(
      makeJsonRequest('/api/admin/spaces/eng/members', {
        cookie: owner.cookie,
        body: { userId: editor.user.id, role: 'editor' },
      }),
      { params: Promise.resolve({ slug: 'eng' }) },
    );
    expect(addMemRes.status).toBe(201);

    // 1. Revoke API key after issuing token -> 403
    const issuedKey1 = await issueKey(owner.principal, {
      name: 'Revocable Key',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'direct',
      spaceSlugs: ['eng'],
    });
    const principal1 = (await verifyToken(issuedKey1.token))!;
    const tokRevoked = await issueAssetUploadToken(principal1, 'eng', { filename: 'revoked.png' });
    await revokeKey(owner.principal, issuedKey1.key.id);

    const revokedRes = await putTokenUploadRoute(
      new Request(`http://127.0.0.1:3000${tokRevoked.uploadUrl}`, {
        method: 'PUT',
        headers: { host: '127.0.0.1:3000' },
        body: Buffer.from(PNG_BYTES),
      }),
      { params: Promise.resolve({ token: tokRevoked.uploadToken }) },
    );
    expect(revokedRes.status).toBe(403);

    // 2. Disable allow_mcp_write after issuing token -> 403
    const issuedKey2 = await issueKey(owner.principal, {
      name: 'MCP Toggle Key',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'direct',
      spaceSlugs: ['eng'],
    });
    const principal2 = (await verifyToken(issuedKey2.token))!;
    const tokNoMcp = await issueAssetUploadToken(principal2, 'eng', { filename: 'nomcp.png' });
    await updateSpace(owner.principal, 'eng', { allowMcpWrite: false });

    const noMcpRes = await putTokenUploadRoute(
      new Request(`http://127.0.0.1:3000${tokNoMcp.uploadUrl}`, {
        method: 'PUT',
        headers: { host: '127.0.0.1:3000' },
        body: Buffer.from(PNG_BYTES),
      }),
      { params: Promise.resolve({ token: tokNoMcp.uploadToken }) },
    );
    expect(noMcpRes.status).toBe(403);

    // 3. Re-enable allow_mcp_write, issue token as editor, then remove editor from private space -> 404
    await updateSpace(owner.principal, 'eng', { allowMcpWrite: true });
    const tokRemovedMember = await issueAssetUploadToken(editor.principal, 'eng', {
      filename: 'removed.png',
    });
    await removeSpaceMember(owner.principal, 'eng', editor.user.id);

    const removedRes = await putTokenUploadRoute(
      new Request(`http://127.0.0.1:3000${tokRemovedMember.uploadUrl}`, {
        method: 'PUT',
        headers: { host: '127.0.0.1:3000' },
        body: Buffer.from(PNG_BYTES),
      }),
      { params: Promise.resolve({ token: tokRemovedMember.uploadToken }) },
    );
    expect(removedRes.status).toBe(404);

    // Verify ZERO assets were persisted from any of the 3 blocked uploads
    expect(await listAssets(owner.principal, 'eng')).toHaveLength(0);
  });

  it('blocks path-prefix-restricted keys across upload, delete & tokens, and keeps propose-mode uploads pending (403)', async () => {
    const owner = await setupOwner();

    // Seed an existing asset via owner so deleteAsset can be tested against restricted keys
    const existing = await uploadAsset(owner.principal, 'main', {
      filename: 'existing.png',
      bytes: PNG_BYTES,
    });

    // 1. Path-prefix-restricted key (`main/mcp`) -> 403 on uploadAsset, HTTP POST, deleteAsset, issueAssetUploadToken
    const scopedKey = await issueKey(owner.principal, {
      name: 'MCP Subtree Only Key',
      scopes: ['read', 'write', 'delete'],
      pathPrefixes: ['main/mcp/*'],
      writeMode: 'direct',
      spaceSlugs: ['main'],
    });
    const scopedPrincipal = (await verifyToken(scopedKey.token))!;

    await expect(
      uploadAsset(scopedPrincipal, 'main', { filename: 'a.png', bytes: PNG_BYTES }),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });

    const scopedHttpUpload = await uploadAssetRoute(
      makeMultipartUploadRequest('/api/spaces/main/assets', {
        bytes: PNG_BYTES,
        filename: 'a.png',
        contentType: 'image/png',
        bearer: scopedKey.token,
      }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(scopedHttpUpload.status).toBe(403);

    await expect(
      deleteAsset(scopedPrincipal, 'main', existing.asset.id),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });

    await expect(
      issueAssetUploadToken(scopedPrincipal, 'main', { filename: 'a.png' }),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });

    // 2. Full-space wildcard key (`*`) -> allowed for upload, token issuance, and delete
    const fullKey = await issueKey(owner.principal, {
      name: 'Full Main Key',
      scopes: ['read', 'write', 'delete'],
      pathPrefixes: ['*'],
      writeMode: 'direct',
      spaceSlugs: ['main'],
    });
    const fullPrincipal = (await verifyToken(fullKey.token))!;

    const fullUploaded = await uploadAsset(fullPrincipal, 'main', {
      filename: 'allowed.png',
      bytes: PNG_BYTES,
    });
    expect(fullUploaded.asset.id).toMatch(/^ast_/);

    // Anonymous list should also redact API key ID and key name -> 'Agent'
    const anonList = await listAssetsRoute(
      makeJsonRequest('/api/spaces/main/assets'),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    const anonText = await anonList.text();
    expect(anonText).not.toContain(fullKey.key.id);
    expect(anonText).not.toContain('Full Main Key');
    const anonItems = JSON.parse(anonText).assets as Array<{
      id: string;
      uploadedById: string | null;
      uploadedByName: string;
    }>;
    const apiAssetItem = anonItems.find((item) => item.id === fullUploaded.asset.id);
    expect(apiAssetItem?.uploadedById).toBeNull();
    expect(apiAssetItem?.uploadedByName).toBe('Agent');

    const fullToken = await issueAssetUploadToken(fullPrincipal, 'main', {
      filename: 'from-full.png',
    });
    expect(fullToken.uploadToken).toBeTruthy();

    await expect(deleteAsset(fullPrincipal, 'main', fullUploaded.asset.id)).resolves.toEqual({
      deleted: true,
      id: fullUploaded.asset.id,
    });

    // 3. Propose-mode API key -> uploads wait for review; deleteAsset stays 403
    const proposeIssued = await issueKey(owner.principal, {
      name: 'Propose Mode Key',
      scopes: ['read', 'write', 'delete'],
      pathPrefixes: ['*'],
      spaceSlugs: ['main'],
      writeMode: 'propose',
    });
    const proposePrincipal = (await verifyToken(proposeIssued.token))!;
    expect(proposePrincipal.writeMode).toBe('propose');

    const proposeUploaded = await uploadAsset(proposePrincipal, 'main', { filename: 'p.png', bytes: PNG_BYTES });
    expect(proposeUploaded.asset.pendingReview).toBe(true);

    const proposeHttpUpload = await uploadAssetRoute(
      makeMultipartUploadRequest('/api/spaces/main/assets', {
        bytes: PNG_BYTES,
        filename: 'p.png',
        contentType: 'image/png',
        bearer: proposeIssued.token,
      }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(proposeHttpUpload.status).toBe(201);
    expect((await proposeHttpUpload.json()).asset.pendingReview).toBe(true);

    const proposeToken = await issueAssetUploadToken(proposePrincipal, 'main', { filename: 'p.png' });
    expect(proposeToken).toMatchObject({ pendingReview: true, maxImageBytes: 5 * 1024 * 1024, maxVideoBytes: 500 * 1024 * 1024 });

    await expect(
      deleteAsset(proposePrincipal, 'main', existing.asset.id),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });
    await expect(
      deleteAsset(proposePrincipal, 'main', proposeUploaded.asset.id),
    ).rejects.toMatchObject({ code: 'forbidden', status: 403 });

    // 4. Switching key to `propose` after issuing a token -> the upload waits for review;
    //    adding a path prefix after issuing -> 403 on consumption
    const db = getDb();
    await db
      .update(schema.apiKeys)
      .set({ writeMode: 'propose' })
      .where(eq(schema.apiKeys.id, fullKey.key.id));

    const switchedToProposeRes = await putTokenUploadRoute(
      new Request(`http://127.0.0.1:3000${fullToken.uploadUrl}`, {
        method: 'PUT',
        headers: { host: '127.0.0.1:3000', 'content-type': 'image/png' },
        body: Buffer.from(PNG_BYTES),
      }),
      { params: Promise.resolve({ token: fullToken.uploadToken }) },
    );
    expect(switchedToProposeRes.status).toBe(201);
    const [switchedRow] = await db.select().from(schema.assets).where(eq(schema.assets.id, fullToken.assetId));
    expect(switchedRow.pendingOwner).toBe(`key:${fullKey.key.id}`);

    // Restore direct mode, issue another token, then narrow pathPrefixes to subtree before consumption -> 403
    await db
      .update(schema.apiKeys)
      .set({ writeMode: 'direct' })
      .where(eq(schema.apiKeys.id, fullKey.key.id));
    const fullToken2 = await issueAssetUploadToken(fullPrincipal, 'main', {
      filename: 'narrowed.png',
    });
    await db
      .update(schema.apiKeys)
      .set({ pathPrefixes: ['space:space_main:mcp'] })
      .where(eq(schema.apiKeys.id, fullKey.key.id));

    const narrowedRes = await putTokenUploadRoute(
      new Request(`http://127.0.0.1:3000${fullToken2.uploadUrl}`, {
        method: 'PUT',
        headers: { host: '127.0.0.1:3000', 'content-type': 'image/png' },
        body: Buffer.from(PNG_BYTES),
      }),
      { params: Promise.resolve({ token: fullToken2.uploadToken }) },
    );
    expect(narrowedRes.status).toBe(403);
  });

  it('rejects bogus, expired, and already-used upload tokens BEFORE reading request body bytes', async () => {
    const owner = await setupOwner();

    function makeUnreadableTrackingRequest(urlPath: string, method: 'PUT' | 'POST') {
      const getReaderSpy = vi.fn(() => {
        throw new Error('body.getReader() must NOT be called for invalid tokens');
      });
      const arrayBufferSpy = vi.fn(async () => {
        throw new Error('request.arrayBuffer() must NOT be called for invalid tokens');
      });
      const fakeBody = { getReader: getReaderSpy } as unknown as ReadableStream<Uint8Array>;
      const req = {
        method,
        url: `http://127.0.0.1:3000${urlPath}`,
        headers: new Headers({
          host: '127.0.0.1:3000',
          'content-type': method === 'POST' ? 'multipart/form-data; boundary=---test' : 'image/png',
        }),
        body: fakeBody,
        arrayBuffer: arrayBufferSpy,
      } as unknown as Request;
      return { req, getReaderSpy, arrayBufferSpy };
    }

    // 1. Bogus token on PUT and POST -> 404 without touching body
    const bogusPut = makeUnreadableTrackingRequest('/api/assets/upload/bogus_token_123', 'PUT');
    const bogusPutRes = await putTokenUploadRoute(bogusPut.req, {
      params: Promise.resolve({ token: 'bogus_token_123' }),
    });
    expect(bogusPutRes.status).toBe(404);
    expect(bogusPut.getReaderSpy).not.toHaveBeenCalled();
    expect(bogusPut.arrayBufferSpy).not.toHaveBeenCalled();

    const bogusPost = makeUnreadableTrackingRequest('/api/assets/upload/bogus_token_456', 'POST');
    const bogusPostRes = await postTokenUploadRoute(bogusPost.req, {
      params: Promise.resolve({ token: 'bogus_token_456' }),
    });
    expect(bogusPostRes.status).toBe(404);
    expect(bogusPost.getReaderSpy).not.toHaveBeenCalled();
    expect(bogusPost.arrayBufferSpy).not.toHaveBeenCalled();

    // 2. Expired token -> 410 without touching body
    const issuedExpired = await issueAssetUploadToken(owner.principal, 'main', {
      filename: 'exp.png',
    });
    const db = getDb();
    await db
      .update(schema.assetUploadTokens)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(schema.assetUploadTokens.assetId, issuedExpired.assetId));

    const expiredPut = makeUnreadableTrackingRequest(issuedExpired.uploadUrl, 'PUT');
    const expiredRes = await putTokenUploadRoute(expiredPut.req, {
      params: Promise.resolve({ token: issuedExpired.uploadToken }),
    });
    expect(expiredRes.status).toBe(410);
    expect(expiredPut.getReaderSpy).not.toHaveBeenCalled();
    expect(expiredPut.arrayBufferSpy).not.toHaveBeenCalled();

    // 3. Already-used token -> 410 without touching body
    const issuedUsed = await issueAssetUploadToken(owner.principal, 'main', {
      filename: 'once.png',
    });
    const firstUse = await putTokenUploadRoute(
      new Request(`http://127.0.0.1:3000${issuedUsed.uploadUrl}`, {
        method: 'PUT',
        headers: { host: '127.0.0.1:3000', 'content-type': 'image/png' },
        body: Buffer.from(PNG_BYTES),
      }),
      { params: Promise.resolve({ token: issuedUsed.uploadToken }) },
    );
    expect(firstUse.status).toBe(201);

    const replayPost = makeUnreadableTrackingRequest(issuedUsed.uploadUrl, 'POST');
    const replayRes = await postTokenUploadRoute(replayPost.req, {
      params: Promise.resolve({ token: issuedUsed.uploadToken }),
    });
    expect(replayRes.status).toBe(410);
    expect(replayPost.getReaderSpy).not.toHaveBeenCalled();
    expect(replayPost.arrayBufferSpy).not.toHaveBeenCalled();
  });

  it('keeps asset files of a deleted space for 30 days, then purges them and retries per-object errors', async () => {
    const owner = await setupOwner();

    const createRes = await createSpaceRoute(
      makeJsonRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'cleanup-space', name: 'Cleanup Space', visibility: 'private' },
      }),
    );
    expect(createRes.status).toBe(201);
    const space = (await createRes.json()).space as { id: string; slug: string };

    // Upload two assets into cleanup-space and one control asset into main
    const asset1 = await uploadAsset(owner.principal, 'cleanup-space', {
      filename: 'one.png',
      bytes: PNG_BYTES,
    });
    const asset2 = await uploadAsset(owner.principal, 'cleanup-space', {
      filename: 'two.webp',
      bytes: WEBP_BYTES,
    });
    const mainAsset = await uploadAsset(owner.principal, 'main', {
      filename: 'keep.png',
      bytes: PNG_BYTES,
    });

    const path1 = path.join(tempAssetsDir!, space.id, `${asset1.asset.id}.png`);
    const path2 = path.join(tempAssetsDir!, space.id, `${asset2.asset.id}.webp`);
    const mainPath = path.join(tempAssetsDir!, 'space_main', `${mainAsset.asset.id}.png`);

    expect(existsSync(path1)).toBe(true);
    expect(existsSync(path2)).toBe(true);
    expect(existsSync(mainPath)).toBe(true);

    // Delete the space -> files stay for the trash window and are queued for removal
    const delRes = await deleteSpaceRoute(
      makeJsonRequest('/api/admin/spaces/cleanup-space', {
        method: 'DELETE',
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ slug: 'cleanup-space' }) },
    );
    expect(delRes.status).toBe(200);

    expect(existsSync(path1)).toBe(true);
    expect(existsSync(path2)).toBe(true);
    const db = await getDb();
    const queued = await db.select().from(schema.assetPurges);
    expect(queued.map((row) => row.storageKey).sort()).toEqual(
      [`${space.id}/${asset1.asset.id}.png`, `${space.id}/${asset2.asset.id}.webp`].sort(),
    );
    expect(queued.every((row) => row.purgeAfter.getTime() > Date.now() + 29 * 24 * 60 * 60 * 1000)).toBe(true);

    await expect(purgeDeletedAssets()).resolves.toMatchObject({ removed: 0, failed: 0 });
    expect(existsSync(path1)).toBe(true);

    const later = new Date(Date.now() + 31 * 24 * 60 * 60 * 1000);
    await expect(purgeDeletedAssets(later)).resolves.toMatchObject({ removed: 2, failed: 0 });
    expect(existsSync(path1)).toBe(false);
    expect(existsSync(path2)).toBe(false);
    expect(existsSync(mainPath)).toBe(true);
    expect(await db.select().from(schema.assetPurges)).toHaveLength(0);

    // Also verify evil.svg (real PNG bytes) normalizes Content-Disposition to `evil.png` (no `.svg`)
    const evilUp = await uploadAssetRoute(
      makeMultipartUploadRequest('/api/spaces/main/assets', {
        bytes: PNG_BYTES,
        filename: 'evil.svg',
        contentType: 'image/svg+xml',
        cookie: owner.cookie,
      }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(evilUp.status).toBe(201);
    const evilPayload = await evilUp.json();
    const evilGet = await getAssetRoute(
      makeJsonRequest(`/api/spaces/main/assets/${evilPayload.asset.id}`),
      { params: Promise.resolve({ slug: 'main', id: evilPayload.asset.id }) },
    );
    expect(evilGet.status).toBe(200);
    expect(evilGet.headers.get('content-disposition')).toBe('inline; filename="evil.png"');
    expect(evilGet.headers.get('content-disposition')).not.toContain('.svg');

    // A per-object storage delete failure during the purge does not block remaining files and is retried later
    const createRes2 = await createSpaceRoute(
      makeJsonRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'partial-err-space', name: 'Partial Error Space', visibility: 'private' },
      }),
    );
    expect(createRes2.status).toBe(201);
    const errA1 = await uploadAsset(owner.principal, 'partial-err-space', {
      filename: 'first.png',
      bytes: PNG_BYTES,
    });
    const errA2 = await uploadAsset(owner.principal, 'partial-err-space', {
      filename: 'second.png',
      bytes: PNG_BYTES,
    });

    const deletedKeys: string[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const delRes2 = await deleteSpaceRoute(
        makeJsonRequest('/api/admin/spaces/partial-err-space', {
          method: 'DELETE',
          cookie: owner.cookie,
        }),
        { params: Promise.resolve({ slug: 'partial-err-space' }) },
      );
      expect(delRes2.status).toBe(200);
      setAssetStorageDriverForTests({
        put: async () => undefined,
        get: async () => null,
        delete: async (storageKey) => {
          deletedKeys.push(storageKey);
          if (storageKey.includes(errA1.asset.id)) {
            throw new Error('Transient S3 500 error');
          }
        },
      });
      await expect(purgeDeletedAssets(later)).resolves.toMatchObject({ removed: 1, failed: 1 });
      expect(deletedKeys).toHaveLength(2);
      expect(deletedKeys.some((k) => k.includes(errA1.asset.id))).toBe(true);
      expect(deletedKeys.some((k) => k.includes(errA2.asset.id))).toBe(true);
      expect(errorSpy).toHaveBeenCalled();
      const left = await db.select().from(schema.assetPurges);
      expect(left).toHaveLength(1);
      expect(left[0]).toMatchObject({ attempts: 1 });
      expect(left[0]!.storageKey).toContain(errA1.asset.id);
    } finally {
      errorSpy.mockRestore();
      setAssetStorageDriverForTests(null);
    }
  });
});


describe('page-bound asset ACL', () => {
  beforeEach(async () => {
    resetAuthCache();
    resetRateLimitsForTests();
    await resetDbForTests({ dataDir: 'memory://' });
  });

  it('hides assets bound to descendants of an unreadable restricted page', async () => {
    const owner = await setupOwner();
    const member = await inviteUser(owner.cookie, { email: 'page-member@example.com', name: 'Page Member', role: 'member' });
    const parent = await docs.createDoc(owner.principal, {
      space: 'main', path: 'asset-acl-parent.mdx', title: 'Asset ACL Parent', content: '---\ntitle: Asset ACL Parent\n---\n\nParent',
    });
    const child = await docs.createDoc(owner.principal, {
      space: 'main', path: 'asset-acl-parent/child.mdx', parentId: parent.docId, title: 'Asset ACL Child', content: '---\ntitle: Asset ACL Child\n---\n\nChild',
    });
    const db = await getDb();
    const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, 'space_main')).limit(1);
    await db.update(schema.spaceMembers).set({ role: 'editor' }).where(eq(schema.spaceMembers.userId, member.user.id));
    await updatePageAccess(db, owner.principal, space!, 'owner', {
      id: parent.docId, spaceId: 'space_main', accessMode: 'inherit', path: parent.path,
    }, { accessMode: 'restricted', grants: [] });

    const uploaded = await uploadAsset(owner.principal, 'main', {
      filename: 'hidden.png', bytes: PNG_BYTES, documentId: child.docId,
    });
    expect(uploaded.asset.documentId).toBe(child.docId);

    const legacy = await uploadAsset(owner.principal, 'main', {
      filename: 'legacy-space.png', bytes: PNG_BYTES,
    });
    expect(legacy.asset.documentId).toBeNull();

    const pageScopedOwnerList = await listAssets(owner.principal, 'main', { documentId: child.docId });
    expect(pageScopedOwnerList.some((item) => item.id === legacy.asset.id && item.documentId === null)).toBe(true);

    const memberList = await listAssets(member.principal, 'main');
    expect(memberList.some((item) => item.id === uploaded.asset.id)).toBe(false);
    await expect(getAssetContent(member.principal, 'main', uploaded.asset.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(deleteAsset(member.principal, 'main', uploaded.asset.id)).rejects.toMatchObject({ code: 'not_found' });

    const ownerList = await listAssets(owner.principal, 'main');
    expect(ownerList.some((item) => item.id === uploaded.asset.id && item.documentId === child.docId)).toBe(true);
  });
});
