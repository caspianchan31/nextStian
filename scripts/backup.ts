import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getUncachedAssetStorageDriver } from '../lib/assets/storage';
import { loadEnvFileIntoProcess } from '../lib/auth/setup';
import {
  describeFile,
  exportAssets,
  readAppliedMigration,
  readAppVersion,
  readJournal,
  restoreAssets,
  verifyBundle,
  writeManifest,
  type BackupEngine,
} from '../lib/backup/bundle';
import { closeDb, ensureDbReady, lockPgliteDataDir, resolvePgliteDataDir } from '../lib/db';
import { resolveMigrationsDir } from '../lib/db/migrate';
import { backupPglite, restorePglite } from '../lib/db/pglite-backup';

const USAGE = `Usage: npm run backup -- <folder>
       npm run restore -- <folder> --confirm
       tsx scripts/backup.ts verify <folder>

Backs up the database, every attachment and a manifest (version, migration, attachment
count and checksums) into a new folder, and restores such a folder after checking it.
Attachments are read and written through the configured storage (local or S3-compatible).

Embedded PGlite: stop the server first, then run the commands above.
PostgreSQL with Docker Compose: use ./scripts/backup.sh and ./scripts/restore.sh on the host.
BETTER_AUTH_SECRET is not part of the backup; keep it separately.

Options used by the Compose scripts:
  --database-file <name>   backup: the database dump already placed in the folder
  --assets-only            restore: write the attachments only; the database is restored separately`;

const PGLITE_FILE = 'database.tar.gz';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function engineInUse(): BackupEngine {
  return process.env.DATABASE_URL?.trim() ? 'postgres' : 'pglite';
}

function prepareFolder(dir: string, databaseFile: string | undefined): void {
  if (existsSync(dir)) {
    const extra = readdirSync(dir).filter((name) => name !== databaseFile);
    if (extra.length > 0) throw new Error(`"${dir}" is not empty; choose a new folder.`);
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

async function backup(dir: string, databaseFile: string | undefined): Promise<void> {
  const engine = engineInUse();
  if (engine === 'postgres' && !databaseFile) {
    throw new Error('DATABASE_URL is set, so this instance uses PostgreSQL. Run ./scripts/backup.sh on the Docker host.');
  }
  if (engine === 'pglite' && databaseFile) throw new Error('--database-file is only for PostgreSQL.');
  if (databaseFile && !existsSync(path.join(dir, databaseFile))) throw new Error(`"${databaseFile}" is not in "${dir}".`);
  prepareFolder(dir, databaseFile);

  const journal = readJournal(resolveMigrationsDir());
  const db = await ensureDbReady();
  const migration = await readAppliedMigration(db, journal);
  const assets = await exportAssets(db, getUncachedAssetStorageDriver(), dir);
  await closeDb();

  if (engine === 'pglite') await backupPglite(resolvePgliteDataDir(), path.join(dir, PGLITE_FILE));
  const database = await describeFile(dir, databaseFile ?? PGLITE_FILE);
  await writeManifest(dir, { appVersion: readAppVersion(path.join(root, 'package.json')), engine, migration, database, assets });

  console.log(
    `Backup written to ${dir}: ${engine} database ${database.bytes} bytes at ${migration.latest ?? 'no migration'}, ` +
      `${assets.count} attachment(s) ${assets.bytes} bytes.`,
  );
  if (assets.missing.length > 0) {
    console.warn(
      `Warning: ${assets.missing.length} attachment(s) were already missing from storage and are not in the backup: ` +
        assets.missing.slice(0, 10).join(', '),
    );
  }
  console.log('BETTER_AUTH_SECRET is not in the backup. Keep it somewhere else than this folder.');
}

async function verify(dir: string) {
  const result = await verifyBundle(dir, {
    engine: engineInUse(),
    knownMigrations: readJournal(resolveMigrationsDir()).map((entry) => entry.tag),
  });
  if (!result.manifest || result.problems.length > 0) {
    for (const problem of result.problems) console.error(`- ${problem}`);
    throw new Error(`The backup in "${dir}" failed its check. Nothing was changed.`);
  }
  return result.manifest;
}

async function restore(dir: string, assetsOnly: boolean): Promise<void> {
  const engine = engineInUse();
  if (engine === 'postgres' && !assetsOnly) {
    throw new Error('DATABASE_URL is set, so this instance uses PostgreSQL. Run ./scripts/restore.sh on the Docker host.');
  }
  const manifest = await verify(dir);
  const dataDir = resolvePgliteDataDir();
  if (!assetsOnly) lockPgliteDataDir(dataDir)();
  const assets = await restoreAssets(dir, manifest, getUncachedAssetStorageDriver());
  if (assets.failed.length > 0) {
    for (const failure of assets.failed.slice(0, 10)) console.error(`- ${failure}`);
    throw new Error(`${assets.failed.length} attachment(s) could not be written. The database was not restored.`);
  }
  console.log(`Restored ${assets.restored} attachment(s) into the configured storage.`);
  if (assetsOnly) return;
  const previous = await restorePglite(dataDir, path.join(dir, path.basename(manifest.database.file)), { confirm: true });
  console.log(`Restored the database into ${dataDir}.`);
  if (previous) console.log(`The previous data is in ${previous}.`);
}

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      confirm: { type: 'boolean' },
      'assets-only': { type: 'boolean' },
      'database-file': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, folder, ...extra] = positionals;
  const valid =
    folder !== undefined &&
    extra.length === 0 &&
    ((command === 'backup' && !values.confirm && !values['assets-only']) ||
      (command === 'verify' && !values.confirm && !values['assets-only'] && !values['database-file']) ||
      (command === 'restore' && values.confirm === true && !values['database-file']));
  if (values.help || !valid) {
    console.log(USAGE);
    if (!values.help) {
      if (command === 'restore' && !values.confirm) {
        console.log('\nRestoring replaces the current data. Stop writes, check the folder, then add --confirm.');
      }
      process.exitCode = 2;
    }
    return;
  }
  await loadEnvFileIntoProcess('.env.local', process.env);
  await loadEnvFileIntoProcess('.env', process.env);
  const dir = path.resolve(folder);
  const databaseFile = values['database-file'];
  if (databaseFile !== undefined && (databaseFile !== path.basename(databaseFile) || databaseFile.startsWith('.'))) {
    throw new Error('--database-file must be a plain file name inside the folder.');
  }
  if (command === 'backup') await backup(dir, databaseFile);
  else if (command === 'verify') {
    const manifest = await verify(dir);
    console.log(
      `The backup in ${dir} is complete: ${manifest.engine} at ${manifest.migration.latest ?? 'no migration'}, ` +
        `version ${manifest.appVersion}, ${manifest.assets.count} attachment(s), made ${manifest.createdAt}.`,
    );
  } else await restore(dir, values['assets-only'] === true);
}

main(process.argv.slice(2))
  .catch((error) => {
    console.error('Backup tool failed:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
