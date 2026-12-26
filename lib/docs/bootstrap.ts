import { stat } from 'node:fs/promises';
import { SYSTEM_ACTOR } from '../auth/types';
import {
  DEFAULT_SPACE_ID,
  DEFAULT_SPACE_SLUG,
  ensureDbReady,
  hasAnyDocuments,
  registerPostSeedHook,
  type AppDb,
} from '../db';
import { importFromDirectory, type ImportResult } from './import-export';
import { docsDir } from './paths';

const STARTER_HOOK_NAME = 'starter-docs';

/**
 * Seeds starter Markdown/MDX documents from `content/docs` into the default `main` space
 * ONLY when:
 * 1. `NEXTSTIAN_SKIP_STARTER_SEED !== '1'`
 * 2. The default `main` space currently has zero live documents
 * 3. The `content/docs` directory exists on disk
 *
 * Completely idempotent: never overwrites existing user documents.
 */
export async function seedStarterDocsIfEmpty(db?: AppDb): Promise<ImportResult | null> {
  if (process.env.NEXTSTIAN_SKIP_STARTER_SEED === '1') {
    return null;
  }

  const activeDb = db ?? (await ensureDbReady());
  if (await hasAnyDocuments(activeDb, DEFAULT_SPACE_ID)) {
    return null;
  }

  const starterDir = docsDir();
  const dirInfo = await stat(starterDir).catch(() => null);
  if (!dirInfo?.isDirectory()) {
    return null;
  }

  return importFromDirectory(starterDir, {
    spaceSlug: DEFAULT_SPACE_SLUG,
    mode: 'skip-existing',
    actor: SYSTEM_ACTOR,
    db: activeDb,
  });
}

/**
 * Registers the empty-DB starter-docs hook into `ensureDbReady()` via `registerPostSeedHook`.
 * Safe to call multiple times (idempotent by hook name).
 */
export function registerStarterDocsBootstrap(): void {
  registerPostSeedHook(STARTER_HOOK_NAME, async (db) => {
    await seedStarterDocsIfEmpty(db);
  });
}
