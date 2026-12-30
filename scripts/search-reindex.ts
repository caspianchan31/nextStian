import { closeDb, ensureDbReady } from '../lib/db';
import { getSearchIndexHealth, rebuildSearchIndex } from '../lib/search/indexer';

async function main() {
  const force = process.argv.includes('--force');
  const db = await ensureDbReady();
  const result = await rebuildSearchIndex(db, {
    force,
    onProgress: (indexed) => console.log(`[search:reindex] indexed ${indexed} pages`),
  });
  const health = await getSearchIndexHealth(db);
  console.log(
    `[search:reindex] ${health.indexed}/${health.total} pages up to date, ${result.failed} failed (status=${health.status}).`,
  );
  if (result.failed > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error('[search:reindex] failed:', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDb();
  });
