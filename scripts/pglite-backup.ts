import path from 'node:path';
import { loadEnvFileIntoProcess } from '../lib/auth/setup';
import { resolvePgliteDataDir } from '../lib/db';
import { backupPglite, restorePglite } from '../lib/db/pglite-backup';

const USAGE = `Usage: npm run pglite:backup -- <file.tar.gz>
       npm run pglite:restore -- <file.tar.gz> [--confirm]

Embedded PGlite only; stop the server first. Attachments are not included;
use npm run backup / npm run restore for the database and attachments together.`;

async function main(argv: readonly string[]) {
  const [command, ...rest] = argv;
  const confirm = rest.includes('--confirm');
  const files = rest.filter((token) => token !== '--confirm');
  if ((command !== 'backup' && command !== 'restore') || files.length !== 1 || files[0].startsWith('-')) {
    console.log(USAGE);
    process.exitCode = 2;
    return;
  }
  await loadEnvFileIntoProcess('.env.local', process.env);
  await loadEnvFileIntoProcess('.env', process.env);
  if (process.env.DATABASE_URL?.trim()) {
    throw new Error('DATABASE_URL is set, so this instance uses PostgreSQL. Use scripts/backup-postgres.sh or restore-postgres.sh.');
  }
  const dataDir = resolvePgliteDataDir();
  const file = path.resolve(files[0]);
  if (command === 'backup') {
    const bytes = await backupPglite(dataDir, file);
    console.log(`Backed up ${dataDir} to ${file} (${bytes} bytes).`);
    return;
  }
  const previous = await restorePglite(dataDir, file, { confirm });
  console.log(`Restored ${file} into ${dataDir}.`);
  if (previous) console.log(`The previous data is in ${previous}.`);
}

main(process.argv.slice(2)).catch((error) => {
  console.error('PGlite backup tool failed:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
