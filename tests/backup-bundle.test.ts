import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalAssetStorageDriver, createS3AssetStorageDriver } from '../lib/assets/storage';
import { restoreAssets, sha256Hex, verifyBundle, type BackupManifest } from '../lib/backup/bundle';
import { closeDb, resetDbForTests, schema } from '../lib/db';

const repo = fileURLToPath(new URL('..', import.meta.url));
const tsx = path.join(repo, 'node_modules', 'tsx', 'dist', 'cli.mjs');

// Backup, wipe, restore and compare on embedded PGlite, through the same command users run.
describe('one-command backup and restore (PGlite)', { timeout: 240_000 }, () => {
  let root = '';
  let dataDir = '';
  let assetsDir = '';
  let bundle = '';
  let counts: Record<string, number> = {};
  let hashes: Record<string, string> = {};

  const run = (...args: string[]) =>
    new Promise<{ code: number; output: string }>((resolve) => {
      execFile(
        process.execPath,
        [tsx, 'scripts/backup.ts', ...args],
        {
          cwd: repo,
          env: {
            ...process.env,
            DATABASE_URL: '',
            NEXTSTIAN_S3_BUCKET: '',
            NEXTSTIAN_DATA_DIR: root,
            NEXTSTIAN_PGLITE_DATA_DIR: dataDir,
            NEXTSTIAN_ASSETS_DIR: assetsDir,
          },
        },
        (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, output: `${stdout}${stderr}` }),
      );
    });

  const rowCounts = async () => {
    const db = await resetDbForTests({ dataDir, forcePglite: true });
    const tables = await db.execute(sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`);
    const result: Record<string, number> = {};
    for (const { tablename } of (tables as unknown as { rows: Array<{ tablename: string }> }).rows) {
      const count = await db.execute(sql`SELECT count(*)::int AS n FROM ${sql.identifier(tablename)}`);
      result[tablename] = (count as unknown as { rows: Array<{ n: number }> }).rows[0]!.n;
    }
    await closeDb();
    return result;
  };

  const storedHashes = async () => {
    const result: Record<string, string> = {};
    const store = createLocalAssetStorageDriver(assetsDir);
    for (const key of ['space_main/asset_a.png', 'space_main/asset_b.webp', 'space_main/purged.png']) {
      const bytes = await store.get(key);
      if (bytes) result[key] = sha256Hex(bytes);
    }
    return result;
  };

  const copyBundle = async (name: string) => {
    const copy = path.join(root, name);
    await cp(bundle, copy, { recursive: true });
    return copy;
  };

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'nextstian-bundle-'));
    dataDir = path.join(root, 'pglite');
    assetsDir = path.join(root, 'assets');
    bundle = path.join(root, 'backup');

    const db = await resetDbForTests({ dataDir, forcePglite: true });
    const store = createLocalAssetStorageDriver(assetsDir);
    const files = { 'space_main/asset_a.png': 'first image', 'space_main/asset_b.webp': 'second image' };
    for (const [index, [storageKey, text]] of Object.entries(files).entries()) {
      const bytes = new TextEncoder().encode(text);
      await store.put(storageKey, bytes, 'image/png');
      await db.insert(schema.assets).values({
        id: `asset_${index}`,
        spaceId: 'space_main',
        filename: path.basename(storageKey),
        mimeType: 'image/png',
        sizeBytes: bytes.byteLength,
        sha256: sha256Hex(bytes),
        storageKey,
        uploadedByType: 'system',
        uploadedByName: 'test',
      });
    }
    await store.put('space_main/purged.png', new TextEncoder().encode('waiting for removal'), 'image/png');
    await db.insert(schema.assetPurges).values({ storageKey: 'space_main/purged.png', purgeAfter: new Date(Date.now() + 86_400_000) });
    await closeDb();
  });

  afterAll(async () => {
    await closeDb();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('backs up the database, attachments and a manifest in one command', async () => {
    const result = await run('backup', bundle);
    expect(result.output).toContain('3 attachment(s)');
    expect(result.code).toBe(0);

    const manifest = JSON.parse(await readFile(path.join(bundle, 'manifest.json'), 'utf8')) as BackupManifest;
    expect(manifest).toMatchObject({ engine: 'pglite', database: { file: 'database.tar.gz' }, assets: { count: 3, missing: [] } });
    expect(manifest.migration.latest).toMatch(/^\d{4}_/);
    expect(manifest.appVersion).toBe(JSON.parse(await readFile(path.join(repo, 'package.json'), 'utf8')).version);

    counts = await rowCounts();
    hashes = await storedHashes();
    expect(counts.assets).toBe(2);
    expect(Object.keys(hashes)).toHaveLength(3);
    expect((await run('backup', bundle)).code).toBe(1);
  });

  it('refuses an edited manifest and a missing attachment before touching anything', async () => {
    const edited = await copyBundle('edited');
    const manifestPath = path.join(edited, 'manifest.json');
    const text = await readFile(manifestPath, 'utf8');
    await writeFile(manifestPath, text.replace(/"count": 3/, '"count": 2'));
    const refusedEdit = await run('restore', edited, '--confirm');
    expect(refusedEdit.code).toBe(1);
    expect(refusedEdit.output).toContain('was changed after the backup was made');

    const incomplete = await copyBundle('incomplete');
    await rm(path.join(incomplete, 'assets', 'space_main', 'asset_b.webp'));
    const refusedMissing = await run('restore', incomplete, '--confirm');
    expect(refusedMissing.code).toBe(1);
    expect(refusedMissing.output).toContain('missing from the backup: space_main/asset_b.webp');

    const unconfirmed = await run('restore', bundle);
    expect(unconfirmed.code).toBe(2);
    expect(readdirSync(root).filter((name) => name.includes('restore'))).toEqual([]);
  });

  it('restores into an emptied instance with the same rows and attachment checksums', async () => {
    await rm(dataDir, { recursive: true, force: true });
    await rm(assetsDir, { recursive: true, force: true });

    const result = await run('restore', bundle, '--confirm');
    expect(result.output).toContain('Restored 3 attachment(s)');
    expect(result.code).toBe(0);

    expect(await rowCounts()).toEqual(counts);
    expect(await storedHashes()).toEqual(hashes);
  });

  it('writes attachments through S3-compatible storage too', async () => {
    const objects = new Map<string, Uint8Array>();
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const key = new URL(String(url)).pathname;
      if (init?.method === 'PUT') {
        objects.set(key, new Uint8Array(init.body as Buffer));
        return new Response(null, { status: 200 });
      }
      const bytes = objects.get(key);
      return bytes ? new Response(Buffer.from(bytes)) : new Response('<Code>NoSuchKey</Code>', { status: 404 });
    }) as typeof fetch;
    const s3 = createS3AssetStorageDriver({
      bucket: 'backup-test',
      endpoint: 'https://s3.example.test',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'secret',
      fetchImpl,
    });
    const { manifest, problems } = await verifyBundle(bundle, { engine: 'pglite', knownMigrations: [] });
    expect(problems.join(' ')).toContain('does not know');

    expect(await restoreAssets(bundle, manifest!, s3)).toEqual({ restored: 3, failed: [] });
    for (const [key, hash] of Object.entries(hashes)) {
      expect(sha256Hex((await s3.get(key))!)).toBe(hash);
    }
    expect(existsSync(path.join(bundle, 'manifest.json'))).toBe(true);
  });
});
