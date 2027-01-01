import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as createInvitationRoute } from '@/app/api/admin/invitations/route';
import { POST as createSpaceRoute } from '@/app/api/admin/spaces/route';
import { POST as postInviteRoute } from '@/app/api/auth/invite/route';
import { POST as postSetupRoute } from '@/app/api/auth/setup/route';
import { PUT as putTokenUploadRoute } from '@/app/api/assets/upload/[token]/route';
import { GET as readyRoute } from '@/app/api/health/ready/route';
import { POST as restoreAssetRoute } from '@/app/api/spaces/[slug]/assets/[id]/restore/route';
import { DELETE as deleteAssetRoute, GET as getAssetRoute } from '@/app/api/spaces/[slug]/assets/[id]/route';
import { POST as uploadAssetRoute } from '@/app/api/spaces/[slug]/assets/route';
import { GET as trashRoute } from '@/app/api/spaces/[slug]/assets/trash/route';
import { AssetReadCache, CachingAssetStorageDriver } from '@/lib/assets/cache';
import { checkAssetStorage } from '@/lib/assets/health';
import { migrateAssetObjects } from '@/lib/assets/migrate';
import { purgeDeletedAssets, queueAssetPurges } from '@/lib/assets/retention';
import {
  deleteAsset,
  getAssetContent,
  issueAssetUploadToken,
  listAssets,
  listDeletedAssets,
  restoreAsset,
  uploadAsset,
} from '@/lib/assets/service';
import {
  createLocalAssetStorageDriver,
  createS3AssetStorageDriver,
  setAssetStorageDriverForTests,
  type AssetStorageDriver,
} from '@/lib/assets/storage';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { issueKey, verifyToken } from '@/lib/auth/keys';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { createUserPrincipal, ANONYMOUS_PRINCIPAL } from '@/lib/auth/types';
import { closeDb, getDb, resetDbForTests, schema } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import * as docs from '@/lib/docs/service';

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);
const DAY_MS = 24 * 60 * 60 * 1000;
const ORIGIN = 'http://127.0.0.1:3000';
const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'NEXTSTIAN_SETUP_TOKEN',
  'NEXTSTIAN_SKIP_STARTER_SEED',
  'NEXTSTIAN_ASSETS_DIR',
  'NEXTSTIAN_S3_BUCKET',
] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
const tempDirs: string[] = [];
let assetsDir = '';

function tempDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `nextstian-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function cookieOf(response: Response): string {
  return response.headers.getSetCookie().map((item) => item.split(';')[0]).join('; ');
}

function jsonRequest(urlPath: string, options: { method?: string; body?: unknown; cookie?: string; bearer?: string } = {}) {
  const headers = new Headers({ host: new URL(ORIGIN).host });
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.bearer) headers.set('authorization', `Bearer ${options.bearer}`);
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  return new Request(`${ORIGIN}${urlPath}`, {
    method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

async function setupOwner() {
  process.env.NEXTSTIAN_SETUP_TOKEN = 'asset-safety-setup-token-24-chars';
  const res = await postSetupRoute(
    jsonRequest('/api/auth/setup', {
      body: { setupToken: 'asset-safety-setup-token-24-chars', email: 'owner@example.com', name: 'Site Owner', password: 'OwnerPassword123!' },
    }),
  );
  expect(res.status).toBe(201);
  const { user } = await res.json();
  return { user, cookie: cookieOf(res), principal: createUserPrincipal({ ...user, role: 'owner' }) };
}

async function inviteMember(ownerCookie: string, email: string) {
  const inv = await createInvitationRoute(jsonRequest('/api/admin/invitations', { cookie: ownerCookie, body: { email, role: 'member' } }));
  expect(inv.status).toBe(200);
  const { token } = await inv.json();
  const accepted = await postInviteRoute(
    jsonRequest('/api/auth/invite', { body: { token, email, name: email.split('@')[0], password: 'StrongPassword123!' } }),
  );
  expect(accepted.status).toBe(201);
  const { user } = await accepted.json();
  return { user, cookie: cookieOf(accepted), principal: createUserPrincipal({ ...user, role: 'member' }) };
}

async function setSpaceRole(userId: string, spaceId: string, role: 'viewer' | 'editor') {
  const db = await getDb();
  await db
    .insert(schema.spaceMembers)
    .values({ spaceId, userId, role })
    .onConflictDoUpdate({ target: [schema.spaceMembers.spaceId, schema.spaceMembers.userId], set: { role } });
}

function params<T extends Record<string, string>>(value: T) {
  return { params: Promise.resolve(value) };
}

/** In-memory store that records calls; `failing` makes every call throw. */
function memoryDriver(options: { failing?: boolean; corruptOnPut?: boolean } = {}) {
  const objects = new Map<string, Uint8Array>();
  const calls = { put: 0, get: 0, delete: 0 };
  const driver: AssetStorageDriver = {
    async put(key, bytes) {
      calls.put += 1;
      if (options.failing) throw new Error('connect ECONNREFUSED secret-host');
      objects.set(key, options.corruptOnPut ? new Uint8Array([...bytes, 0]) : new Uint8Array(bytes));
    },
    async get(key) {
      calls.get += 1;
      if (options.failing) throw new Error('connect ECONNREFUSED secret-host');
      return objects.get(key) ?? null;
    },
    async delete(key) {
      calls.delete += 1;
      objects.delete(key);
    },
  };
  return { driver, objects, calls };
}

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-nextstian-asset-safety-123';
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  assetsDir = tempDir('asset-safety');
  process.env.NEXTSTIAN_ASSETS_DIR = assetsDir;
  setAssetStorageDriverForTests(null);
  resetAuthCache();
  resetRateLimitsForTests();
  await resetDbForTests({ dataDir: 'memory://' });
});

afterEach(() => {
  setAssetStorageDriverForTests(null);
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

afterAll(async () => {
  await closeDb();
});

describe('asset soft delete and restore', () => {
  it('hides a deleted asset, keeps its file, and restores it', async () => {
    const owner = await setupOwner();
    const { asset } = await uploadAsset(owner.principal, 'main', { filename: 'keep.png', bytes: PNG_BYTES });
    const filePath = path.join(assetsDir, 'space_main', `${asset.id}.png`);

    const del = await deleteAssetRoute(
      jsonRequest(`/api/spaces/main/assets/${asset.id}`, { method: 'DELETE', cookie: owner.cookie }),
      params({ slug: 'main', id: asset.id }),
    );
    expect(del.status).toBe(200);
    expect(existsSync(filePath)).toBe(true);
    expect((await listAssets(owner.principal, 'main')).map((item) => item.id)).not.toContain(asset.id);
    const hidden = await getAssetRoute(jsonRequest(`/api/spaces/main/assets/${asset.id}`, { cookie: owner.cookie }), params({ slug: 'main', id: asset.id }));
    expect(hidden.status).toBe(404);
    await expect(deleteAsset(owner.principal, 'main', asset.id)).rejects.toMatchObject({ code: 'not_found' });

    const trash = await trashRoute(jsonRequest('/api/spaces/main/assets/trash', { cookie: owner.cookie }), params({ slug: 'main' }));
    expect(trash.status).toBe(200);
    expect(trash.headers.get('cache-control')).toBe('private, no-store');
    const [listed] = (await trash.json()).assets;
    expect(listed).toMatchObject({ id: asset.id, deletedByName: 'Site Owner' });
    expect(new Date(listed.purgeAfter).getTime() - new Date(listed.deletedAt).getTime()).toBe(30 * DAY_MS);

    const restored = await restoreAssetRoute(
      jsonRequest(`/api/spaces/main/assets/${asset.id}/restore`, { method: 'POST', cookie: owner.cookie }),
      params({ slug: 'main', id: asset.id }),
    );
    expect(restored.status).toBe(200);
    expect((await restored.json()).asset.id).toBe(asset.id);
    expect((await getAssetContent(owner.principal, 'main', asset.id)).bytes).toEqual(PNG_BYTES);
    expect(await listDeletedAssets(owner.principal, 'main')).toHaveLength(0);
    await expect(restoreAsset(owner.principal, 'main', asset.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('enforces permissions and space isolation on the trash list and restore', async () => {
    const owner = await setupOwner();
    const viewer = await inviteMember(owner.cookie, 'viewer@example.com');
    await setSpaceRole(viewer.user.id, 'space_main', 'viewer');
    const created = await createSpaceRoute(
      jsonRequest('/api/admin/spaces', { cookie: owner.cookie, body: { slug: 'secret', name: 'Secret', visibility: 'private' } }),
    );
    expect(created.status).toBe(201);

    const mainAsset = (await uploadAsset(owner.principal, 'main', { filename: 'main.png', bytes: PNG_BYTES })).asset;
    const secretAsset = (await uploadAsset(owner.principal, 'secret', { filename: 'secret.png', bytes: PNG_BYTES })).asset;
    await deleteAsset(owner.principal, 'main', mainAsset.id);
    await deleteAsset(owner.principal, 'secret', secretAsset.id);

    // Anonymous: 401 on the public-readable default space, 404 on a private one.
    await expect(listDeletedAssets(ANONYMOUS_PRINCIPAL, 'main')).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(listDeletedAssets(ANONYMOUS_PRINCIPAL, 'secret')).rejects.toMatchObject({ code: 'not_found' });
    const anonRestore = await restoreAssetRoute(
      jsonRequest(`/api/spaces/secret/assets/${secretAsset.id}/restore`, { method: 'POST' }),
      params({ slug: 'secret', id: secretAsset.id }),
    );
    expect(anonRestore.status).toBe(404);

    // Viewer: can read the space but cannot see or restore deleted assets.
    await expect(listDeletedAssets(viewer.principal, 'main')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(restoreAsset(viewer.principal, 'main', mainAsset.id)).rejects.toMatchObject({ code: 'forbidden' });
    // Not a member of the private space: indistinguishable from a missing space.
    const outsiderTrash = await trashRoute(jsonRequest('/api/spaces/secret/assets/trash', { cookie: viewer.cookie }), params({ slug: 'secret' }));
    expect(outsiderTrash.status).toBe(404);
    await expect(restoreAsset(viewer.principal, 'secret', secretAsset.id)).rejects.toMatchObject({ code: 'not_found' });

    // Cross-space: an asset id from another space is not found through this space.
    await expect(restoreAsset(owner.principal, 'main', secretAsset.id)).rejects.toMatchObject({ code: 'not_found' });
    expect((await listDeletedAssets(owner.principal, 'main')).map((item) => item.id)).toEqual([mainAsset.id]);

    // API keys: propose-only and path-restricted keys cannot restore.
    const propose = (await verifyToken(
      (await issueKey(owner.principal, { name: 'Propose', scopes: ['read', 'write', 'delete'], pathPrefixes: ['*'], spaceSlugs: ['main'], writeMode: 'propose' })).token,
    ))!;
    await expect(restoreAsset(propose, 'main', mainAsset.id)).rejects.toMatchObject({ code: 'forbidden' });
    const scoped = (await verifyToken(
      (await issueKey(owner.principal, { name: 'Scoped', scopes: ['read', 'write', 'delete'], pathPrefixes: ['main/sub/*'], writeMode: 'direct', spaceSlugs: ['main'] })).token,
    ))!;
    await expect(listDeletedAssets(scoped, 'main')).rejects.toMatchObject({ code: 'forbidden' });
    const full = await issueKey(owner.principal, { name: 'Full', scopes: ['read', 'write', 'delete'], pathPrefixes: ['*'], writeMode: 'direct', spaceSlugs: ['main'] });
    const keyRestore = await restoreAssetRoute(
      jsonRequest(`/api/spaces/main/assets/${mainAsset.id}/restore`, { method: 'POST', bearer: full.token }),
      params({ slug: 'main', id: mainAsset.id }),
    );
    expect(keyRestore.status).toBe(200);
    // A key bound to `main` cannot reach the private space.
    await expect(restoreAsset((await verifyToken(full.token))!, 'secret', secretAsset.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('hides deleted assets bound to a restricted page from editors who cannot manage it', async () => {
    const owner = await setupOwner();
    const editor = await inviteMember(owner.cookie, 'editor@example.com');
    await setSpaceRole(editor.user.id, 'space_main', 'editor');
    const page = await docs.createDoc(owner.principal, {
      space: 'main', path: 'restricted.mdx', title: 'Restricted', content: '---\ntitle: Restricted\n---\n\nBody',
    });
    const db = await getDb();
    const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, 'space_main')).limit(1);
    await updatePageAccess(db, owner.principal, space!, 'owner', {
      id: page.docId, spaceId: 'space_main', accessMode: 'inherit', path: page.path,
    }, { accessMode: 'restricted', grants: [] });
    const bound = (await uploadAsset(owner.principal, 'main', { filename: 'bound.png', bytes: PNG_BYTES, documentId: page.docId })).asset;
    const open = (await uploadAsset(owner.principal, 'main', { filename: 'open.png', bytes: PNG_BYTES })).asset;
    await deleteAsset(owner.principal, 'main', bound.id);
    await deleteAsset(editor.principal, 'main', open.id);

    expect((await listDeletedAssets(editor.principal, 'main')).map((item) => item.id)).toEqual([open.id]);
    await expect(restoreAsset(editor.principal, 'main', bound.id)).rejects.toMatchObject({ code: 'not_found' });
    expect((await listDeletedAssets(owner.principal, 'main')).map((item) => item.id).sort()).toEqual([bound.id, open.id].sort());
  });

  it('purges assets deleted more than 30 days ago and leaves newer ones restorable', async () => {
    const owner = await setupOwner();
    const old = (await uploadAsset(owner.principal, 'main', { filename: 'old.png', bytes: PNG_BYTES })).asset;
    const recent = (await uploadAsset(owner.principal, 'main', { filename: 'recent.png', bytes: PNG_BYTES })).asset;
    const live = (await uploadAsset(owner.principal, 'main', { filename: 'live.png', bytes: PNG_BYTES })).asset;
    await deleteAsset(owner.principal, 'main', old.id);
    await deleteAsset(owner.principal, 'main', recent.id);
    const db = await getDb();
    await db.update(schema.assets).set({ deletedAt: new Date(Date.now() - 31 * DAY_MS) }).where(eq(schema.assets.id, old.id));

    await expect(purgeDeletedAssets()).resolves.toEqual({ expired: 1, removed: 1, failed: 0 });
    expect(existsSync(path.join(assetsDir, 'space_main', `${old.id}.png`))).toBe(false);
    expect(existsSync(path.join(assetsDir, 'space_main', `${recent.id}.png`))).toBe(true);
    expect(existsSync(path.join(assetsDir, 'space_main', `${live.id}.png`))).toBe(true);
    await expect(restoreAsset(owner.principal, 'main', old.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(restoreAsset(owner.principal, 'main', recent.id)).resolves.toMatchObject({ asset: { id: recent.id } });
    expect(await db.select().from(schema.assetPurges)).toHaveLength(0);
  });
});

describe('storage failures', () => {
  it('answers uploads with 503 storage_unavailable and saves nothing when the store is down', async () => {
    const owner = await setupOwner();
    const down = memoryDriver({ failing: true });
    setAssetStorageDriverForTests(down.driver);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const form = new FormData();
    form.set('file', new File([Buffer.from(PNG_BYTES)], 'a.png', { type: 'image/png' }));
    const res = await uploadAssetRoute(
      new Request(`${ORIGIN}/api/spaces/main/assets`, { method: 'POST', headers: { host: '127.0.0.1:3000', cookie: owner.cookie }, body: form }),
      params({ slug: 'main' }),
    );
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({ error: 'storage_unavailable', message: 'Asset storage is unavailable. Nothing was saved, try again later' });
    expect(JSON.stringify(body)).not.toContain('secret-host');

    const issued = await issueAssetUploadToken(owner.principal, 'main', { filename: 'b.png' });
    const tokenRes = await putTokenUploadRoute(
      new Request(`${ORIGIN}${issued.uploadUrl}`, { method: 'PUT', headers: { host: '127.0.0.1:3000', 'content-type': 'image/png' }, body: Buffer.from(PNG_BYTES) }),
      params({ token: issued.uploadToken }),
    );
    expect(tokenRes.status).toBe(503);
    const db = await getDb();
    expect(await db.select().from(schema.assets)).toHaveLength(0);
  });

  it('answers reads with 503 when the store is down', async () => {
    const owner = await setupOwner();
    const { asset } = await uploadAsset(owner.principal, 'main', { filename: 'a.png', bytes: PNG_BYTES });
    setAssetStorageDriverForTests(memoryDriver({ failing: true }).driver);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await getAssetRoute(jsonRequest(`/api/spaces/main/assets/${asset.id}`, { cookie: owner.cookie }), params({ slug: 'main', id: asset.id }));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('storage_unavailable');
  });
});

describe('read cache', () => {
  function cachedDriver(maxBytes: number, remote = memoryDriver()) {
    const dir = tempDir('asset-cache');
    const cache = new AssetReadCache(dir, maxBytes, createLocalAssetStorageDriver(dir));
    return { dir, cache, remote, driver: new CachingAssetStorageDriver(remote.driver, cache) };
  }

  it('serves repeat reads locally, evicts the least recently used object, and rebuilds from disk', async () => {
    const { dir, cache, remote, driver } = cachedDriver(100);
    const blob = (fill: number) => new Uint8Array(40).fill(fill);
    remote.objects.set('s/a.png', blob(1));
    remote.objects.set('s/b.png', blob(2));
    remote.objects.set('s/c.png', blob(3));

    expect(await driver.get('s/a.png')).toEqual(blob(1));
    expect(await driver.get('s/a.png')).toEqual(blob(1));
    expect(remote.calls.get).toBe(1);

    await driver.get('s/b.png');
    await driver.get('s/a.png');
    await driver.get('s/c.png');
    expect(cache.has('s/a.png')).toBe(true);
    expect(cache.has('s/b.png')).toBe(false);
    expect(cache.usedBytes).toBeLessThanOrEqual(100);
    await vi.waitFor(() => expect(existsSync(path.join(dir, 's', 'b.png'))).toBe(false));

    const reopened = new AssetReadCache(dir, 100, createLocalAssetStorageDriver(dir));
    expect(await reopened.read('s/c.png')).toEqual(blob(3));
    expect(reopened.has('s/a.png')).toBe(true);
  });

  it('drops cached copies when an object is deleted or evicted, and falls back to the store on cache errors', async () => {
    const { dir, cache, remote, driver } = cachedDriver(1000);
    await driver.put('s/a.png', PNG_BYTES, 'image/png');
    expect(existsSync(path.join(dir, 's', 'a.png'))).toBe(true);
    await driver.evict('s/a.png');
    expect(existsSync(path.join(dir, 's', 'a.png'))).toBe(false);
    expect(remote.objects.has('s/a.png')).toBe(true);

    await driver.get('s/a.png');
    await driver.delete('s/a.png');
    expect(existsSync(path.join(dir, 's', 'a.png'))).toBe(false);
    expect(await driver.get('s/a.png')).toBeNull();

    remote.objects.set('s/b.png', PNG_BYTES);
    vi.spyOn(cache, 'read').mockRejectedValue(new Error('EIO'));
    expect(await driver.get('s/b.png')).toEqual(PNG_BYTES);
  });

  it('checks permissions before a cached read and forgets the copy when the asset is deleted', async () => {
    const owner = await setupOwner();
    const outsider = await inviteMember(owner.cookie, 'outsider@example.com');
    await createSpaceRoute(jsonRequest('/api/admin/spaces', { cookie: owner.cookie, body: { slug: 'vault', name: 'Vault', visibility: 'private' } }));
    const { cache, remote, driver } = cachedDriver(10_000);
    setAssetStorageDriverForTests(driver);

    const { asset } = await uploadAsset(owner.principal, 'vault', { filename: 'v.png', bytes: PNG_BYTES });
    const storageKey = [...remote.objects.keys()][0]!;
    expect(cache.has(storageKey)).toBe(true);
    const readSpy = vi.spyOn(cache, 'read');

    await expect(getAssetContent(outsider.principal, 'vault', asset.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(getAssetContent(ANONYMOUS_PRINCIPAL, 'vault', asset.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(getAssetContent(owner.principal, 'main', asset.id)).rejects.toMatchObject({ code: 'not_found' });
    expect(readSpy).not.toHaveBeenCalled();

    expect((await getAssetContent(owner.principal, 'vault', asset.id)).bytes).toEqual(PNG_BYTES);
    expect(readSpy).toHaveBeenCalledOnce();
    expect(remote.calls.get).toBe(0);

    await deleteAsset(owner.principal, 'vault', asset.id);
    expect(cache.has(storageKey)).toBe(false);
    expect(remote.objects.has(storageKey)).toBe(true);
    await expect(getAssetContent(owner.principal, 'vault', asset.id)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('storage migration', () => {
  it('copies every object, verifies checksums, keeps the source, and resumes', async () => {
    const owner = await setupOwner();
    const live = (await uploadAsset(owner.principal, 'main', { filename: 'live.png', bytes: PNG_BYTES })).asset;
    const trashed = (await uploadAsset(owner.principal, 'main', { filename: 'trashed.png', bytes: PNG_BYTES })).asset;
    await deleteAsset(owner.principal, 'main', trashed.id);
    const db = await getDb();
    const source = createLocalAssetStorageDriver(assetsDir);
    await source.put('space_gone/ast_queued.png', PNG_BYTES, 'image/png');
    await queueAssetPurges(db, ['space_gone/ast_queued.png'], new Date(Date.now() + DAY_MS));

    const target = memoryDriver();
    const dry = await migrateAssetObjects(db, source, target.driver, { dryRun: true });
    expect(dry).toMatchObject({ total: 3, copied: 0, failed: 0 });
    expect(target.objects.size).toBe(0);

    const report = await migrateAssetObjects(db, source, target.driver);
    expect(report).toMatchObject({ total: 3, copied: 3, present: 0, failed: 0 });
    for (const id of [live.id, trashed.id]) {
      expect(sha256(target.objects.get(`space_main/${id}.png`)!)).toBe(sha256(PNG_BYTES));
      expect(existsSync(path.join(assetsDir, 'space_main', `${id}.png`))).toBe(true);
    }
    expect(target.objects.has('space_gone/ast_queued.png')).toBe(true);

    await expect(migrateAssetObjects(db, source, target.driver)).resolves.toMatchObject({ copied: 0, present: 3, failed: 0 });
  });

  it('fails when a copy does not match, a source object is missing, or the source is corrupt', async () => {
    const owner = await setupOwner();
    const first = (await uploadAsset(owner.principal, 'main', { filename: 'a.png', bytes: PNG_BYTES })).asset;
    const second = (await uploadAsset(owner.principal, 'main', { filename: 'b.png', bytes: PNG_BYTES })).asset;
    const db = await getDb();
    const source = createLocalAssetStorageDriver(assetsDir);

    const corrupting = await migrateAssetObjects(db, source, memoryDriver({ corruptOnPut: true }).driver);
    expect(corrupting.failed).toBe(2);
    expect(corrupting.results.every((result) => result.status === 'mismatch')).toBe(true);

    await source.delete(`space_main/${first.id}.png`);
    await source.put(`space_main/${second.id}.png`, new Uint8Array([...PNG_BYTES, 1]), 'image/png');
    const target = memoryDriver();
    const broken = await migrateAssetObjects(db, source, target.driver);
    expect(broken.failed).toBe(2);
    expect(broken.results.map((result) => result.status).sort()).toEqual(['mismatch', 'missing']);
    expect(target.objects.size).toBe(0);

    // A queued file that is already gone is reported but does not fail the run.
    await db.delete(schema.assets);
    await queueAssetPurges(db, ['space_gone/ast_gone.png'], new Date());
    await expect(migrateAssetObjects(db, source, target.driver)).resolves.toMatchObject({ total: 1, failed: 0 });
  });
});

describe('storage probe', () => {
  it('reports a hung store as a timeout without failing readiness', async () => {
    let aborted = false;
    setAssetStorageDriverForTests({
      ...memoryDriver().driver,
      probe: (signal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        }),
    });
    const startedAt = Date.now();
    await expect(checkAssetStorage(50)).resolves.toBe('timeout');
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(aborted).toBe(true);

    const res = await readyRoute(new Request(`${ORIGIN}/api/health/ready`, { headers: { host: '127.0.0.1:3000' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', storage: 'timeout' });
  });

  it('reports an unreachable store and a working store', async () => {
    setAssetStorageDriverForTests({ ...memoryDriver().driver, probe: async () => Promise.reject(new Error('down')) });
    await expect(checkAssetStorage(500)).resolves.toBe('unavailable');
    setAssetStorageDriverForTests(createLocalAssetStorageDriver(tempDir('probe')));
    await expect(checkAssetStorage(500)).resolves.toBe('ok');
  });

  it('probes S3 with a signed GET and treats a missing key as reachable', async () => {
    const statuses = [404, 403];
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response('<Error><Code>AccessDenied</Code></Error>', { status: statuses.shift() });
    });
    const s3 = createS3AssetStorageDriver({
      bucket: 'b', endpoint: 'https://s3.example.test', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret', fetchImpl: fetchImpl as typeof fetch,
    });
    await expect(s3.probe(new AbortController().signal)).resolves.toBeUndefined();
    await expect(s3.probe(new AbortController().signal)).rejects.toThrow('HTTP 403');
    expect(String(fetchImpl.mock.calls[0]![0])).toBe('https://s3.example.test/b/nextstian-health/probe');
  });
});
