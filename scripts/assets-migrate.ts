import { parseArgs } from 'node:util';
import { migrateAssetObjects } from '../lib/assets/migrate';
import {
  createLocalAssetStorageDriver,
  createS3AssetStorageDriver,
  readS3ConfigFromEnv,
  resolveAssetsDir,
} from '../lib/assets/storage';
import { closeDb, ensureDbReady } from '../lib/db';

const USAGE = `Usage: npm run assets:migrate -- --to <s3|local> [options]

Copies every stored asset between the local assets directory and S3-compatible storage,
then reads each copy back and compares SHA-256 checksums. Source files are never deleted.
Both stores must be configured while it runs: NEXTSTIAN_ASSETS_DIR (or the default data
directory) for local, and the NEXTSTIAN_S3_* variables for S3. Change the storage settings
only after a run reports every asset as verified.

Options:
  --to <s3|local>        Target store; the other one is the source (required)
  --local-dir <path>     Local assets directory (default: NEXTSTIAN_ASSETS_DIR or <data dir>/assets)
  --dry-run              Check the source and report what would be copied, write nothing
  --concurrency <n>      Objects copied at the same time, 1-16 (default 4)
  -h, --help             Show this help message
`;

async function main() {
  const { values } = parseArgs({
    options: {
      to: { type: 'string' },
      'local-dir': { type: 'string' },
      'dry-run': { type: 'boolean' },
      concurrency: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (values.to !== 's3' && values.to !== 'local') throw new Error(`--to must be s3 or local\n\n${USAGE}`);
  const concurrency = values.concurrency === undefined ? 4 : Number(values.concurrency);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new Error('--concurrency must be a whole number from 1 to 16');
  }
  const s3Config = readS3ConfigFromEnv();
  if (!s3Config) throw new Error('S3 storage is not configured; set the NEXTSTIAN_S3_* variables');

  const local = createLocalAssetStorageDriver(values['local-dir'] ?? resolveAssetsDir());
  const s3 = createS3AssetStorageDriver(s3Config);
  const [source, target] = values.to === 's3' ? [local, s3] : [s3, local];
  const dryRun = values['dry-run'] === true;
  const from = values.to === 's3' ? 'local' : 's3';

  const db = await ensureDbReady();
  let done = 0;
  const report = await migrateAssetObjects(db, source, target, {
    dryRun,
    concurrency,
    onResult: (result) => {
      done += 1;
      if (result.status !== 'copied' && result.status !== 'present' && result.status !== 'would_copy') {
        console.error(`[assets:migrate] ${result.status} ${result.storageKey}${result.detail ? ` (${result.detail})` : ''}`);
      }
      if (done % 100 === 0) console.log(`[assets:migrate] checked ${done} objects`);
    },
  });

  const pending = report.results.filter((result) => result.status === 'would_copy').length;
  console.log(
    `[assets:migrate]${dryRun ? ' (dry run)' : ''} ${from} -> ${values.to}: ${report.total} objects, ` +
      `${report.copied} copied, ${report.present} already verified, ${pending} to copy, ${report.failed} failed.`,
  );
  if (report.failed > 0) {
    console.error('[assets:migrate] Not every asset was verified. Keep the current storage settings and run again.');
    process.exitCode = 1;
  } else if (!dryRun) {
    console.log('[assets:migrate] Every asset is verified in the target. Source files were left in place.');
  }
}

main()
  .catch((error) => {
    console.error('[assets:migrate] failed:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
