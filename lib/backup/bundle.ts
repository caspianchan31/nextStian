import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { contentTypeFor, copyStoredObject, digestStoredObject, migrateAssetObjects } from '../assets/migrate';
import { LocalAssetStorageDriver, type AssetStorageDriver } from '../assets/storage';
import type { AppDbOrTx } from '../db';

export const MANIFEST_FILE = 'manifest.json';
export const BUNDLE_ASSETS_DIR = 'assets';
const FORMAT = 'nextstian-backup';
const FORMAT_VERSION = 1;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_LISTED = 10;

export type BackupEngine = 'postgres' | 'pglite';

export interface BundleFile {
  file: string;
  bytes: number;
  sha256: string;
}

export interface BundleAsset {
  key: string;
  bytes: number;
  sha256: string;
}

export interface BackupManifest {
  format: typeof FORMAT;
  formatVersion: typeof FORMAT_VERSION;
  createdAt: string;
  appVersion: string;
  engine: BackupEngine;
  migration: { applied: number; latest: string | null };
  database: BundleFile;
  assets: {
    count: number;
    bytes: number;
    /** SHA-256 over the sorted `key sha256` lines, one value for the whole set. */
    sha256: string;
    files: BundleAsset[];
    /** Asset rows whose stored file was already gone when the backup ran. */
    missing: string[];
  };
  /** SHA-256 of the manifest without this field. Catches edits and truncation; it is not a signature. */
  checksum: string;
}

export interface JournalEntry {
  tag: string;
  when: number;
}

export function readJournal(migrationsDir: string): JournalEntry[] {
  const journal = JSON.parse(readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf8')) as {
    entries?: JournalEntry[];
  };
  return journal.entries ?? [];
}

export function readAppVersion(packageJson: string): string {
  return (JSON.parse(readFileSync(packageJson, 'utf8')) as { version?: string }).version ?? 'unknown';
}

/** Reads which Drizzle migration the database is at by matching the recorded timestamp to the journal. */
export async function readAppliedMigration(
  db: AppDbOrTx,
  journal: readonly JournalEntry[],
): Promise<BackupManifest['migration']> {
  const result = await db.execute(
    sql`SELECT count(*)::int AS applied, max(created_at)::text AS latest FROM drizzle.__drizzle_migrations`,
  );
  const row = (result as unknown as { rows: Array<{ applied: number; latest: string | null }> }).rows[0];
  const latest = row?.latest
    ? (journal.find((entry) => String(entry.when) === row.latest)?.tag ?? `unknown-${row.latest}`)
    : null;
  return { applied: Number(row?.applied ?? 0), latest };
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export async function describeFile(dir: string, file: string): Promise<BundleFile> {
  const full = path.join(dir, file);
  return { file, bytes: (await stat(full)).size, sha256: await hashFile(full) };
}

/** One checksum over a set of listed files. Shared with the web export with images. */
export function setChecksum(files: readonly BundleAsset[]): string {
  return sha256Hex(files.map((file) => `${file.key} ${file.sha256}\n`).join(''));
}

/**
 * Copies every stored asset into `<dir>/assets` through the given storage driver and checks each copy.
 * Files already missing from storage are recorded, not fatal. Any other failure throws.
 */
export async function exportAssets(
  db: AppDbOrTx,
  storage: AssetStorageDriver,
  dir: string,
): Promise<BackupManifest['assets']> {
  const bundle = new LocalAssetStorageDriver(path.join(dir, BUNDLE_ASSETS_DIR));
  await mkdir(bundle.rootDir, { recursive: true, mode: 0o700 });
  const report = await migrateAssetObjects(db, storage, bundle);
  const broken = report.results.filter((result) => result.status === 'mismatch' || result.status === 'error');
  if (broken.length > 0) {
    const sample = broken.slice(0, MAX_LISTED).map((result) => `${result.storageKey} (${result.detail ?? result.status})`);
    throw new Error(`${broken.length} attachment(s) could not be copied: ${sample.join(', ')}`);
  }
  const missing = report.results
    .filter((result) => result.status === 'missing' && result.kind === 'asset')
    .map((result) => result.storageKey)
    .sort();
  const files: BundleAsset[] = [];
  for (const result of report.results) {
    if (result.status === 'missing') continue;
    const copy = await digestStoredObject(bundle, result.storageKey);
    if (!copy) throw new Error(`Attachment ${result.storageKey} is not readable in the backup after copying.`);
    files.push({ key: result.storageKey, bytes: copy.bytes, sha256: copy.sha256 });
  }
  files.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return {
    count: files.length,
    bytes: files.reduce((sum, file) => sum + file.bytes, 0),
    sha256: setChecksum(files),
    files,
    missing,
  };
}

/** SHA-256 of a manifest without its `checksum` field. */
export function manifestChecksum(manifest: object): string {
  const { checksum: _checksum, ...body } = manifest as { checksum?: unknown };
  return sha256Hex(JSON.stringify(body));
}

export async function writeManifest(
  dir: string,
  fields: Omit<BackupManifest, 'format' | 'formatVersion' | 'createdAt' | 'checksum'>,
): Promise<BackupManifest> {
  const body = { format: FORMAT, formatVersion: FORMAT_VERSION, createdAt: new Date().toISOString(), ...fields } as const;
  const manifest: BackupManifest = { ...body, checksum: manifestChecksum(body) };
  await writeFile(path.join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return manifest;
}

export interface VerifyExpectations {
  engine: BackupEngine;
  /** Migration tags the running code knows. A backup at a later migration is refused. */
  knownMigrations: readonly string[];
}

export interface VerifyResult {
  manifest: BackupManifest | null;
  problems: string[];
}

function listKeys(keys: readonly string[]): string {
  return `${keys.slice(0, MAX_LISTED).join(', ')}${keys.length > MAX_LISTED ? ', ...' : ''}`;
}

/** Checks the manifest and every file it lists. Never writes. An empty `problems` list means it is safe to restore. */
export async function verifyBundle(dir: string, expected: VerifyExpectations): Promise<VerifyResult> {
  const manifestPath = path.join(dir, MANIFEST_FILE);
  if (!existsSync(manifestPath)) {
    return { manifest: null, problems: [`${MANIFEST_FILE} is missing, so this is not a backup folder.`] };
  }
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as BackupManifest;
  } catch {
    return { manifest: null, problems: [`${MANIFEST_FILE} is not valid JSON; it was edited or is damaged.`] };
  }
  if (manifest?.format !== FORMAT || manifest.formatVersion !== FORMAT_VERSION) {
    return { manifest: null, problems: [`${MANIFEST_FILE} is not a ${FORMAT} v${FORMAT_VERSION} manifest.`] };
  }
  if (manifest.checksum !== manifestChecksum(manifest)) {
    return { manifest: null, problems: [`${MANIFEST_FILE} was changed after the backup was made (its checksum does not match).`] };
  }

  const problems: string[] = [];
  if (manifest.engine !== expected.engine) {
    problems.push(`The backup is from ${manifest.engine}, but this instance uses ${expected.engine}.`);
  }
  if (manifest.migration.latest && !expected.knownMigrations.includes(manifest.migration.latest)) {
    problems.push(
      `The backup is at migration ${manifest.migration.latest}, which this release (up to ${expected.knownMigrations.at(-1) ?? 'none'}) does not know. Restore it with the same or a newer release.`,
    );
  }

  const databaseName = path.basename(manifest.database.file);
  if (!existsSync(path.join(dir, databaseName))) {
    problems.push(`The database file ${databaseName} is missing.`);
  } else {
    const actual = await describeFile(dir, databaseName);
    if (actual.bytes !== manifest.database.bytes || actual.sha256 !== manifest.database.sha256) {
      problems.push(`The database file ${databaseName} does not match the manifest (size or checksum differs).`);
    }
  }

  const files = manifest.assets.files;
  if (files.length !== manifest.assets.count || setChecksum(files) !== manifest.assets.sha256) {
    problems.push('The attachment list does not match its count or checksum.');
  }
  const bundle = new LocalAssetStorageDriver(path.join(dir, BUNDLE_ASSETS_DIR));
  const absent: string[] = [];
  const differing: string[] = [];
  for (const file of files) {
    let copy: { bytes: number; sha256: string } | null = null;
    try {
      copy = await digestStoredObject(bundle, file.key);
    } catch {
      differing.push(file.key);
      continue;
    }
    if (!copy) absent.push(file.key);
    else if (!SHA256.test(file.sha256) || copy.bytes !== file.bytes || copy.sha256 !== file.sha256) {
      differing.push(file.key);
    }
  }
  if (absent.length > 0) problems.push(`${absent.length} attachment file(s) are missing from the backup: ${listKeys(absent)}`);
  if (differing.length > 0) problems.push(`${differing.length} attachment file(s) do not match their checksum: ${listKeys(differing)}`);
  return { manifest, problems };
}

/**
 * Writes every attachment of a verified bundle through the given storage driver and reads each one
 * back. Files are streamed, never held whole. Objects with the same key are overwritten; nothing
 * else in storage is removed.
 */
export async function restoreAssets(
  dir: string,
  manifest: BackupManifest,
  storage: AssetStorageDriver,
): Promise<{ restored: number; failed: string[] }> {
  const bundle = new LocalAssetStorageDriver(path.join(dir, BUNDLE_ASSETS_DIR));
  const failed: string[] = [];
  let restored = 0;
  for (const file of manifest.assets.files) {
    try {
      const before = await digestStoredObject(bundle, file.key);
      if (!before || before.sha256 !== file.sha256) throw new Error('changed in the backup folder');
      const copied = await copyStoredObject(bundle, storage, file.key, contentTypeFor(file.key));
      if (!copied || copied.sha256 !== file.sha256) throw new Error('changed in the backup folder');
      const written = await digestStoredObject(storage, file.key);
      if (!written || written.sha256 !== file.sha256) throw new Error('checksum differs after writing');
      restored += 1;
    } catch (error) {
      failed.push(`${file.key} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return { restored, failed };
}
