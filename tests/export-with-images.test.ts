import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as adminExportGet } from '@/app/api/admin/export/route';
import { POST as adminImportPost } from '@/app/api/admin/import/route';
import { deleteAsset, getAssetContent, uploadAsset } from '@/lib/assets/service';
import { createLocalAssetStorageDriver, setAssetStorageDriverForTests } from '@/lib/assets/storage';
import * as principalMod from '@/lib/auth/principal';
import { createUserPrincipal } from '@/lib/auth/types';
import { manifestChecksum, setChecksum, sha256Hex } from '@/lib/backup/bundle';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import {
  exportToZipStreamWithAssets,
  importFromZip,
  importFromZipFile,
  prepareExportWithAssets,
} from '@/lib/docs/import-export';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import { createSpace } from '@/lib/spaces/service';

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);
const png = (tag: number) => new Uint8Array([...PNG, tag]);

/** A minimal MP4: an `ftyp` box with the `isom` brand, then filler. */
const mp4 = (tag: number, filler = 64) =>
  new Uint8Array([
    0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
    ...new Array<number>(filler).fill(tag),
  ]);
const MIB = 1024 * 1024;

const owner = createUserPrincipal({ id: 'img-owner', email: 'owner@example.com', name: 'Owner', role: 'owner' });
const viewer = createUserPrincipal({ id: 'img-viewer', email: 'viewer@example.com', name: 'Viewer', role: 'member' });

let db: AppDb;
let assetsDir: string;

const page = (title: string, body: string) => `---\ntitle: ${title}\n---\n\n${body}\n`;
const url = (space: string, id: string) => `/api/spaces/${space}/assets/${id}`;

async function seedPages(space: string, pages: Record<string, string>) {
  const zip = zipSync(Object.fromEntries(Object.entries(pages).map(([file, body]) => [file, strToU8(body)])));
  const result = await importFromZip(zip, { spaceSlug: space, principal: owner });
  expect(result.errors).toEqual([]);
}

async function docByPath(spaceId: string, docPath: string) {
  const [row] = await db
    .select()
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, spaceId), eq(schema.documents.path, docPath), isNull(schema.documents.deletedAt)));
  return row!;
}

async function exportBytes(principal = owner, space = 'main') {
  return new Uint8Array(await new Response(await exportToZipStreamWithAssets(principal, space)).arrayBuffer());
}

/**
 * Stores a video in the main space without going through upload. `recordedBytes` lets a test
 * claim a large size without writing it: export decides what to pack from the recorded size.
 */
async function addVideo(id: string, bytes: Uint8Array, recordedBytes = bytes.byteLength, filename = `${id}.mp4`) {
  const storageKey = `${DEFAULT_SPACE_ID}/${id}.mp4`;
  await createLocalAssetStorageDriver(assetsDir).put(storageKey, bytes, 'video/mp4');
  await db.insert(schema.assets).values({
    id,
    spaceId: DEFAULT_SPACE_ID,
    filename,
    mimeType: 'video/mp4',
    sizeBytes: recordedBytes,
    sha256: sha256Hex(bytes),
    storageKey,
    uploadedByType: 'user',
    uploadedById: owner.userId,
    uploadedByName: 'Owner',
  });
}

const video = (space: string, id: string, title = 'clip') => `<Video src="${url(space, id)}" title="${title}" />`;

function readManifest(entries: Record<string, Uint8Array>) {
  return JSON.parse(strFromU8(entries['manifest.json'])) as {
    format: string;
    assets: { count: number; files: Array<{ key: string; id: string; filename: string; page: string | null }>; missing: string[] };
  };
}

/** Follows every relative image link in the unzipped pages and checks the file is there. */
function expectLinksResolve(entries: Record<string, Uint8Array>) {
  let links = 0;
  for (const [name, bytes] of Object.entries(entries)) {
    if (!name.endsWith('.mdx')) continue;
    for (const match of strFromU8(bytes).matchAll(/(?:\.\.\/)*assets\/[\w-]+\.png/g)) {
      expect(Object.keys(entries)).toContain(path.posix.normalize(path.posix.join(path.posix.dirname(name), match[0])));
      links += 1;
    }
  }
  return links;
}

beforeEach(async () => {
  vi.stubEnv('NEXTSTIAN_SKIP_STARTER_SEED', '1');
  assetsDir = mkdtempSync(path.join(tmpdir(), 'nextstian-export-images-'));
  vi.stubEnv('NEXTSTIAN_ASSETS_DIR', assetsDir);
  setAssetStorageDriverForTests(null);
  db = await resetDbForTests();
  await db.insert(schema.user).values(
    [owner, viewer].map((principal) => ({
      id: principal.userId,
      name: principal.actor.name,
      email: `${principal.userId}@example.com`,
      emailVerified: true,
      role: principal.role,
    })),
  );
  await db.insert(schema.spaceMembers).values({ spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' });
});

afterEach(() => {
  setAssetStorageDriverForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(assetsDir, { recursive: true, force: true });
});

afterAll(async () => {
  await closeDb();
});

describe('export with images — round trip', () => {
  it('links images relatively in the ZIP and brings them back into another space', async () => {
    const wide = (await uploadAsset(owner, 'main', { filename: 'wide.png', bytes: png(1) })).asset;
    await seedPages('main', {
      'index.mdx': page('Home', `![wide](${url('main', wide.id)})`),
      'guide/deep/page.mdx': page('Deep', 'placeholder'),
    });
    const deep = await docByPath(DEFAULT_SPACE_ID, 'guide/deep/page.mdx');
    const bound = (await uploadAsset(owner, 'main', { filename: 'bound.png', bytes: png(2), documentId: deep.id })).asset;
    await seedPages('main', {
      'guide/deep/page.mdx': page('Deep', `![b](${url('main', bound.id)})\n\n![w][wide]\n\n[wide]: ${url('main', wide.id)}`),
    });

    const zip = await exportBytes();
    const entries = unzipSync(zip);
    expect(Object.keys(entries).sort()).toEqual(
      ['assets/' + `${bound.id}.png`, `assets/${wide.id}.png`, 'guide/deep/page.mdx', 'index.mdx', 'manifest.json'].sort(),
    );
    expect(strFromU8(entries['index.mdx'])).toContain(`![wide](assets/${wide.id}.png)`);
    expect(strFromU8(entries['guide/deep/page.mdx'])).toContain(`![b](../../assets/${bound.id}.png)`);
    expect(strFromU8(entries['guide/deep/page.mdx'])).toContain(`[wide]: ../../assets/${wide.id}.png`);
    expect(expectLinksResolve(entries)).toBe(3);
    expect(entries[`assets/${wide.id}.png`]).toEqual(png(1));
    const manifest = readManifest(entries);
    expect(manifest.format).toBe('nextstian-export');
    expect(manifest.assets.files.map((file) => [file.id, file.page])).toEqual(
      [[bound.id, 'guide/deep/page.mdx'], [wide.id, null]].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );

    const copy = await createSpace(owner, { slug: 'copy', name: 'Copy', visibility: 'private' });
    const result = await importFromZip(zip, { spaceSlug: 'copy', principal: owner });
    expect(result).toMatchObject({ importedDocs: 2, importedAssets: 2, errors: [] });

    const copyAssets = await db.select().from(schema.assets).where(eq(schema.assets.spaceId, copy.id));
    expect(copyAssets).toHaveLength(2);
    const copyDeep = await docByPath(copy.id, 'guide/deep/page.mdx');
    const copyBound = copyAssets.find((row) => row.documentId === copyDeep.id)!;
    const copyWide = copyAssets.find((row) => row.documentId === null)!;
    expect(copyBound.filename).toBe('bound.png');
    expect(copyDeep.content).toContain(`![b](${url('copy', copyBound.id)})`);
    expect(copyDeep.content).toContain(`[wide]: ${url('copy', copyWide.id)}`);
    expect((await docByPath(copy.id, 'index.mdx')).content).toContain(`![wide](${url('copy', copyWide.id)})`);
    expect((await getAssetContent(owner, 'copy', copyWide.id)).bytes).toEqual(png(1));
    expect((await getAssetContent(owner, 'copy', copyBound.id)).bytes).toEqual(png(2));
  }, 60_000);

  it('reuses images the space already has and reads a spooled ZIP file from disk', async () => {
    const wide = (await uploadAsset(owner, 'main', { filename: 'wide.png', bytes: png(3) })).asset;
    await seedPages('main', { 'index.mdx': page('Home', `![w](${url('main', wide.id)})`) });
    const zip = await exportBytes();

    const back = await importFromZip(zip, { spaceSlug: 'main', principal: owner });
    expect(back).toMatchObject({ importedAssets: 1, errors: [] });
    expect(await db.select().from(schema.assets).where(eq(schema.assets.spaceId, DEFAULT_SPACE_ID))).toHaveLength(1);
    expect((await docByPath(DEFAULT_SPACE_ID, 'index.mdx')).content).toContain(`![w](${url('main', wide.id)})`);

    const other = await createSpace(owner, { slug: 'disk', name: 'Disk', visibility: 'private' });
    const dir = mkdtempSync(path.join(tmpdir(), 'nextstian-export-file-'));
    try {
      const file = path.join(dir, 'export.zip');
      writeFileSync(file, zip);
      const fromDisk = await importFromZipFile(file, { spaceSlug: 'disk', principal: owner });
      expect(fromDisk).toMatchObject({ importedDocs: 1, importedAssets: 1, errors: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const [diskAsset] = await db.select().from(schema.assets).where(eq(schema.assets.spaceId, other.id));
    expect((await getAssetContent(owner, 'disk', diskAsset!.id)).bytes).toEqual(png(3));
  }, 60_000);

  it('still imports old archives and ignores image files without a manifest', async () => {
    const zip = zipSync({ 'a.mdx': strToU8(page('A', '![x](assets/x.png)')), 'assets/x.png': png(4) });
    const result = await importFromZip(zip, { spaceSlug: 'main', principal: owner });
    expect(result).toEqual({
      spaceSlug: 'main',
      importedDocs: 1,
      skippedDocs: 0,
      importedMeta: 0,
      skippedFiles: [{ path: 'assets/x.png', reason: 'image_without_manifest' }],
      errors: [],
    });
    expect(await db.select().from(schema.assets)).toHaveLength(0);
  });
});

describe('export with images — videos', () => {
  it('packs small videos, lists large ones as skipped, and imports both ways', async () => {
    const clip = mp4(1, 200_000);
    await addVideo('ast_clipsmall', clip);
    await addVideo('ast_cliphuge', mp4(2), 30 * MIB, 'huge.mp4');
    await seedPages('main', {
      'index.mdx': page('Home', `${video('main', 'ast_clipsmall')}\n\n${video('main', 'ast_cliphuge', 'huge')}`),
    });

    const { stream, skipped } = await prepareExportWithAssets(owner, 'main');
    expect(skipped).toEqual([
      { id: 'ast_cliphuge', filename: 'huge.mp4', mimeType: 'video/mp4', bytes: 30 * MIB, reason: 'too_large' },
    ]);
    const zip = new Uint8Array(await new Response(stream).arrayBuffer());
    const entries = unzipSync(zip);
    expect(Object.keys(entries).sort()).toEqual(['assets/ast_clipsmall.mp4', 'index.mdx', 'manifest.json']);
    expect(entries['assets/ast_clipsmall.mp4']).toEqual(clip);
    const home = strFromU8(entries['index.mdx']);
    expect(home).toContain('<Video src="assets/ast_clipsmall.mp4" title="clip" />');
    expect(home).toContain(video('main', 'ast_cliphuge', 'huge'));
    const manifest = JSON.parse(strFromU8(entries['manifest.json']));
    expect(manifest.assets.files).toEqual([
      expect.objectContaining({ key: 'ast_clipsmall.mp4', mimeType: 'video/mp4', bytes: clip.byteLength, sha256: sha256Hex(clip) }),
    ]);
    expect(manifest.assets.skipped).toEqual(skipped);
    expect(manifest.checksum).toBe(manifestChecksum(manifest));

    const copy = await createSpace(owner, { slug: 'copy', name: 'Copy', visibility: 'private' });
    const result = await importFromZip(zip, { spaceSlug: 'copy', principal: owner });
    expect(result).toMatchObject({ importedDocs: 1, importedAssets: 1, skippedAssets: skipped, errors: [] });
    const [copied] = await db.select().from(schema.assets).where(eq(schema.assets.spaceId, copy.id));
    expect(copied).toMatchObject({ mimeType: 'video/mp4', sizeBytes: clip.byteLength, sha256: sha256Hex(clip) });
    expect(await createLocalAssetStorageDriver(assetsDir).get(copied!.storageKey)).toEqual(clip);
    const copiedHome = (await docByPath(copy.id, 'index.mdx')).content;
    expect(copiedHome).toContain(video('copy', copied!.id));
    expect(copiedHome).toContain(video('main', 'ast_cliphuge', 'huge'));
  }, 60_000);

  it('skips videos that would take the archive over the bundle limit but keeps every image', async () => {
    const wide = (await uploadAsset(owner, 'main', { filename: 'wide.png', bytes: png(20) })).asset;
    const ids = ['ast_v1', 'ast_v2', 'ast_v3', 'ast_v4', 'ast_v5'];
    for (const [index, id] of ids.entries()) await addVideo(id, mp4(index), 24 * MIB);
    await seedPages('main', { 'index.mdx': page('Home', [`![w](${url('main', wide.id)})`, ...ids.map((id) => video('main', id))].join('\n\n')) });

    const { stream, skipped } = await prepareExportWithAssets(owner, 'main');
    expect(skipped.map((item) => [item.id, item.reason])).toEqual([['ast_v5', 'bundle_limit']]);
    const entries = unzipSync(new Uint8Array(await new Response(stream).arrayBuffer()));
    expect(Object.keys(entries).filter((name) => name.startsWith('assets/')).sort()).toEqual(
      [`assets/${wide.id}.png`, ...ids.slice(0, 4).map((id) => `assets/${id}.mp4`)].sort(),
    );
  });

  it('reports skipped videos from the export route', async () => {
    vi.spyOn(principalMod, 'requireUser').mockResolvedValue(owner);
    await addVideo('ast_routehuge', mp4(3), 26 * MIB);
    await seedPages('main', { 'index.mdx': page('Home', video('main', 'ast_routehuge')) });
    const res = await adminExportGet(
      new Request('http://127.0.0.1:3000/api/admin/export?space=main&assets=1', {
        headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('x-nextstian-skipped-assets')).toBe('1');
    await res.arrayBuffer();
  });

  it('refuses a listed video whose bytes are not a video', async () => {
    await addVideo('ast_fake', mp4(4));
    await seedPages('main', { 'index.mdx': page('Home', video('main', 'ast_fake')) });
    const entries = unzipSync(await exportBytes());
    const junk = new TextEncoder().encode('<html>not a video</html>'.padEnd(88, ' '));
    const forged = JSON.parse(strFromU8(entries['manifest.json']));
    forged.assets.files[0].bytes = junk.byteLength;
    forged.assets.files[0].sha256 = sha256Hex(junk);
    forged.assets.sha256 = setChecksum(forged.assets.files);
    forged.checksum = manifestChecksum(forged);
    const zip = zipSync({ ...entries, 'assets/ast_fake.mp4': junk, 'manifest.json': strToU8(JSON.stringify(forged)) });
    const target = await createSpace(owner, { slug: 'target', name: 'Target', visibility: 'private' });
    await expect(importFromZip(zip, { spaceSlug: 'target', principal: owner })).rejects.toThrow(/not a supported image or video/);
    expect(await db.select().from(schema.assets).where(eq(schema.assets.spaceId, target.id))).toHaveLength(0);
  });

  it('refuses a video entry over the per-video import limit before reading it', async () => {
    const entries = {
      'index.mdx': strToU8(page('Home', '<Video src="assets/ast_big.mp4" title="big" />')),
      'assets/ast_big.mp4': new Uint8Array(25 * MIB + 1),
    };
    await expect(importFromZip(zipSync(entries, { level: 0 }), { spaceSlug: 'main', principal: owner })).rejects.toThrow(
      /25 MiB per video/,
    );
  }, 60_000);
});

describe('export with images — permissions and isolation', () => {
  it('leaves out images of unreadable pages, other spaces and the trash, including from the manifest', async () => {
    await createSpace(owner, { slug: 'secret', name: 'Secret', visibility: 'private' });
    const foreign = (await uploadAsset(owner, 'secret', { filename: 'foreign-plan.png', bytes: png(5) })).asset;
    const open = (await uploadAsset(owner, 'main', { filename: 'open.png', bytes: png(6) })).asset;
    const trashed = (await uploadAsset(owner, 'main', { filename: 'trashed-one.png', bytes: png(7) })).asset;
    await seedPages('main', {
      'public.mdx': page('Public', 'placeholder'),
      'hidden.mdx': page('Hidden', 'placeholder'),
    });
    const hidden = await docByPath(DEFAULT_SPACE_ID, 'hidden.mdx');
    const hiddenOnly = (await uploadAsset(owner, 'main', { filename: 'hidden-only.png', bytes: png(8) })).asset;
    const boundHidden = (
      await uploadAsset(owner, 'main', { filename: 'secret-diagram.png', bytes: png(9), documentId: hidden.id })
    ).asset;
    await seedPages('main', {
      'public.mdx': page(
        'Public',
        [
          `![o](${url('main', open.id)})`,
          `![bound to hidden](${url('main', boundHidden.id)})`,
          `![other space](${url('secret', foreign.id)})`,
          `![forged](${url('main', foreign.id)})`,
          `![trash](${url('main', trashed.id)})`,
        ].join('\n\n'),
      ),
      'hidden.mdx': page('Hidden', `![h](${url('main', hiddenOnly.id)})\n\n![d](${url('main', boundHidden.id)})`),
    });
    await deleteAsset(owner, 'main', trashed.id);
    const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    await updatePageAccess(db, owner, space!, 'owner', hidden, { accessMode: 'restricted', grants: [] });

    const zip = await exportBytes(viewer);
    const entries = unzipSync(zip);
    expect(Object.keys(entries).sort()).toEqual(['assets/' + `${open.id}.png`, 'manifest.json', 'public.mdx']);
    const manifest = readManifest(entries);
    expect(manifest.assets.files.map((file) => file.id)).toEqual([open.id]);
    expect(manifest.assets.missing).toEqual([]);
    const text = [...Object.keys(entries), ...Object.values(entries).map((bytes) => strFromU8(bytes, true))].join('\n');
    for (const leaked of [hiddenOnly.id, 'hidden-only.png', 'secret-diagram.png', 'foreign-plan.png', 'trashed-one.png', 'hidden.mdx']) {
      expect(text).not.toContain(leaked);
    }
    const body = strFromU8(entries['public.mdx']);
    expect(body).toContain(`![o](assets/${open.id}.png)`);
    expect(body).toContain(`![other space](${url('secret', foreign.id)})`);

    const ownerEntries = unzipSync(await exportBytes(owner));
    expect(Object.keys(ownerEntries)).toEqual(
      expect.arrayContaining([`assets/${hiddenOnly.id}.png`, `assets/${boundHidden.id}.png`, 'hidden.mdx']),
    );
    expect(Object.keys(ownerEntries)).not.toContain(`assets/${foreign.id}.png`);
    expect(Object.keys(ownerEntries)).not.toContain(`assets/${trashed.id}.png`);
  }, 60_000);

  it('refuses an export over the image limit before reading storage', async () => {
    await seedPages('main', { 'index.mdx': page('Home', 'placeholder') });
    const ids = ['ast_big1', 'ast_big2', 'ast_big3'];
    await db.insert(schema.assets).values(
      ids.map((id) => ({
        id,
        spaceId: DEFAULT_SPACE_ID,
        filename: `${id}.png`,
        mimeType: 'image/png',
        sizeBytes: 40 * 1024 * 1024,
        sha256: '0'.repeat(64),
        storageKey: `${DEFAULT_SPACE_ID}/${id}.png`,
        uploadedByType: 'user' as const,
        uploadedByName: 'Owner',
      })),
    );
    await seedPages('main', { 'index.mdx': page('Home', ids.map((id) => `![x](${url('main', id)})`).join('\n\n')) });
    const get = vi.fn();
    setAssetStorageDriverForTests({ get, put: vi.fn(), delete: vi.fn() });
    await expect(exportToZipStreamWithAssets(owner, 'main')).rejects.toMatchObject({
      status: 413,
      details: { assetCount: 3, maxBytes: 100 * 1024 * 1024 },
    });
    expect(get).not.toHaveBeenCalled();
  });
});

describe('export with images — tampered archives', () => {
  it('rejects an edited image or manifest without writing pages or images', async () => {
    const wide = (await uploadAsset(owner, 'main', { filename: 'wide.png', bytes: png(10) })).asset;
    await seedPages('main', { 'index.mdx': page('Home', `![w](${url('main', wide.id)})`) });
    const entries = unzipSync(await exportBytes());
    const target = await createSpace(owner, { slug: 'target', name: 'Target', visibility: 'private' });
    const before = readdirSync(assetsDir, { recursive: true }).length;

    const swapped = zipSync({ ...entries, [`assets/${wide.id}.png`]: png(11) });
    await expect(importFromZip(swapped, { spaceSlug: 'target', principal: owner })).rejects.toMatchObject({
      code: 'bad_request',
    });

    const manifest = JSON.parse(strFromU8(entries['manifest.json']));
    manifest.assets.files[0].page = 'index.mdx';
    const edited = zipSync({ ...entries, 'manifest.json': strToU8(JSON.stringify(manifest)) });
    await expect(importFromZip(edited, { spaceSlug: 'target', principal: owner })).rejects.toThrow(/checksum/);

    // A consistent manifest is not a signature: recomputed checksums must still not let markup in.
    const svgBytes = strToU8('<svg onload="x()"/>'.padEnd(34, ' '));
    const forged = JSON.parse(strFromU8(entries['manifest.json']));
    forged.assets.files[0].sha256 = sha256Hex(svgBytes);
    forged.assets.sha256 = setChecksum(forged.assets.files);
    forged.checksum = manifestChecksum(forged);
    const svg = zipSync({ ...entries, [`assets/${wide.id}.png`]: svgBytes, 'manifest.json': strToU8(JSON.stringify(forged)) });
    await expect(importFromZip(svg, { spaceSlug: 'target', principal: owner })).rejects.toThrow(/not a supported image/);

    expect(await db.select().from(schema.documents).where(eq(schema.documents.spaceId, target.id))).toHaveLength(0);
    expect(await db.select().from(schema.assets).where(eq(schema.assets.spaceId, target.id))).toHaveLength(0);
    expect(readdirSync(assetsDir, { recursive: true }).length).toBe(before);
  });
});

describe('export with images — admin routes', () => {
  const headers = { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' };

  it('streams the export and imports the raw ZIP through a temporary file', async () => {
    vi.spyOn(principalMod, 'requireUser').mockResolvedValue(owner);
    const wide = (await uploadAsset(owner, 'main', { filename: 'wide.png', bytes: png(12) })).asset;
    await seedPages('main', { 'index.mdx': page('Home', `![w](${url('main', wide.id)})`) });

    const res = await adminExportGet(new Request('http://127.0.0.1:3000/api/admin/export?space=main&assets=1', { headers }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBeNull();
    expect(res.headers.get('content-disposition')).toMatch(/with-images\.zip/);
    const zip = new Uint8Array(await res.arrayBuffer());
    expect(Object.keys(unzipSync(zip))).toContain(`assets/${wide.id}.png`);

    await createSpace(owner, { slug: 'routed', name: 'Routed', visibility: 'private' });
    const spooledBefore = readdirSync(tmpdir()).filter((name) => name.startsWith('nextstian-import-')).length;
    const importRes = await adminImportPost(
      new Request('http://127.0.0.1:3000/api/admin/import?space=routed', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/zip' },
        body: zip,
      }),
    );
    expect(importRes.status).toBe(200);
    expect(await importRes.json()).toMatchObject({ importedDocs: 1, importedAssets: 1, errors: [] });
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith('nextstian-import-')).length).toBe(spooledBefore);
  }, 60_000);
});
