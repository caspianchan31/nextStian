import { closeDb, ensureDbReady, getDbDriver } from '../lib/db';

async function main() {
  const driver = getDbDriver();
  await ensureDbReady();
  console.log(`[db:migrate] Migrations and default space seed completed (driver=${driver}).`);
}

main()
  .catch((error) => {
    console.error('[db:migrate] Migration failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
