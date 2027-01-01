import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contentTypeFor, copyStoredObject, digestStoredObject, migrateAssetObjects } from '@/lib/assets/migrate';
import { createLocalAssetStorageDriver, type AssetStorageDriver } from '@/lib/assets/storage';
import { closeDb, resetDbForTests, schema, type AppDb } from '@/lib/db';

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** A 5 MiB MP4-looking file, larger than one read chunk. */
const VIDEO = new Uint8Array(5 * 1024 * 1024 + 3);
VIDEO.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
for (let index = 12; index < VIDEO.length; index += 1) VIDEO[index] = (index * 7) & 0xff;

/** A local driver whose whole-object calls throw, so only the streaming calls can be used. */
function streamOnly(rootDir: string): AssetStorageDriver {
  const local = createLocalAssetStorageDriver(rootDir);
  expect(local.getStream).toBeTypeOf('function');
  expect(local.putStream).toBeTypeOf('function');
  return {
    put: async () => {
      throw new Error('whole-object put must not be used');
    },
    get: async () => {
      throw new Error('whole-object get must not be used');
    },
    putStream: local.putStream!.bind(local),
    getStream: local.getStream!.bind(local),
    delete: (key) => local.delete(key),
  };
}

async function insertVideoRow(db: AppDb, id: string, storageKey: string, recordedSha256: string) {
  await db.insert(schema.assets).values({
    id,
    spaceId: 'space_main',
    filename: 'clip.mp4',
    mimeType: 'video/mp4',
    sizeBytes: VIDEO.byteLength,
    sha256: recordedSha256,
    storageKey,
    uploadedByType: 'system',
    uploadedByName: 'test',
  });
}

let db: AppDb;
const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nextstian-migrate-stream-'));
  dirs.push(dir);
  return dir;
};

beforeEach(async () => {
  db = await resetDbForTests();
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

afterAll(async () => {
  await closeDb();
});

describe('asset migration streams objects', () => {
  it('names video content types by extension', () => {
    expect(contentTypeFor('space/a.mp4')).toBe('video/mp4');
    expect(contentTypeFor('space/a.webm')).toBe('video/webm');
    expect(contentTypeFor('space/a.mov')).toBe('video/quicktime');
    expect(contentTypeFor('space/a.jpg')).toBe('image/jpeg');
    expect(contentTypeFor('space/a.bin')).toBe('application/octet-stream');
  });

  it('copies and verifies a video without whole-object reads or writes', async () => {
    const sourceDir = tempDir();
    const targetDir = tempDir();
    const key = 'space_main/ast_video.mp4';
    await createLocalAssetStorageDriver(sourceDir).put(key, VIDEO, 'video/mp4');
    await insertVideoRow(db, 'ast_video', key, sha256(VIDEO));

    const source = streamOnly(sourceDir);
    const target = streamOnly(targetDir);
    expect(await migrateAssetObjects(db, source, target)).toMatchObject({ total: 1, copied: 1, failed: 0 });
    expect(await digestStoredObject(target, key)).toEqual({ bytes: VIDEO.byteLength, sha256: sha256(VIDEO) });
    expect(await migrateAssetObjects(db, source, target)).toMatchObject({ copied: 0, present: 1, failed: 0 });
  });

  it('reports a source that no longer matches its recorded checksum and copies nothing', async () => {
    const sourceDir = tempDir();
    const targetDir = tempDir();
    const key = 'space_main/ast_changed.mp4';
    await createLocalAssetStorageDriver(sourceDir).put(key, VIDEO, 'video/mp4');
    await insertVideoRow(db, 'ast_changed', key, sha256(new Uint8Array([1])));

    const report = await migrateAssetObjects(db, createLocalAssetStorageDriver(sourceDir), createLocalAssetStorageDriver(targetDir));
    expect(report.results[0]).toMatchObject({ status: 'mismatch' });
    expect(await digestStoredObject(createLocalAssetStorageDriver(targetDir), key)).toBeNull();
  });

  it('returns null when copying a missing object', async () => {
    const local = createLocalAssetStorageDriver(tempDir());
    expect(await copyStoredObject(local, local, 'space_main/none.mp4', 'video/mp4')).toBeNull();
  });
});
