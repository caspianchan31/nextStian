import { stat } from 'node:fs/promises';
import { and, eq, isNull } from 'drizzle-orm';
import { SYSTEM_ACTOR } from '../auth/types';
import {
  DEFAULT_SPACE_ID,
  DEFAULT_SPACE_SLUG,
  ensureDbReady,
  hasAnyDocuments,
  registerPostSeedHook,
  schema,
  type AppDb,
} from '../db';
import { importFromDirectory, type ImportResult } from './import-export';
import { docsDir } from './paths';

const STARTER_HOOK_NAME = 'starter-docs';

/**
 * Seeds starter Markdown/MDX documents from `content/docs` into the default `main` space
 * AT MOST ONCE, tracked durably via `spaces.seeded_at`:
 * 1. Returns `null` when `NEXTSTIAN_SKIP_STARTER_SEED === '1'`
 * 2. Returns `null` when `spaces.seeded_at` is already set (even if the user deleted all docs)
 * 3. If the space already has documents (e.g. manual import/migration), marks `seeded_at` and returns `null`
 * 4. Otherwise imports `content/docs` and sets `spaces.seeded_at` atomically in the same transaction
 */
export async function seedStarterDocsIfEmpty(db?: AppDb): Promise<ImportResult | null> {
  if (process.env.NEXTSTIAN_SKIP_STARTER_SEED === '1') {
    return null;
  }

  const activeDb = db ?? (await ensureDbReady());
  const [space] = await activeDb
    .select({
      id: schema.spaces.id,
      slug: schema.spaces.slug,
      seededAt: schema.spaces.seededAt,
    })
    .from(schema.spaces)
    .where(eq(schema.spaces.id, DEFAULT_SPACE_ID))
    .limit(1);

  if (!space || space.seededAt !== null) {
    return null;
  }

  if (await hasAnyDocuments(activeDb, space.id)) {
    const now = new Date();
    await activeDb
      .update(schema.spaces)
      .set({ seededAt: now, updatedAt: now })
      .where(and(eq(schema.spaces.id, space.id), isNull(schema.spaces.seededAt)));
    return null;
  }

  const starterDir = docsDir();
  const dirInfo = await stat(starterDir).catch(() => null);
  if (!dirInfo?.isDirectory()) {
    return null;
  }

  const result = await importFromDirectory(starterDir, {
    spaceSlug: DEFAULT_SPACE_SLUG,
    mode: 'skip-existing',
    actor: SYSTEM_ACTOR,
    db: activeDb,
    markSeeded: true,
  });

  if (result.importedDocs === 0 && result.importedMeta === 0 && result.errors.length === 0) {
    return null;
  }

  return result;
}

/**
 * Registers the one-time starter-docs hook into `ensureDbReady()` via `registerPostSeedHook`.
 * Safe to call multiple times (idempotent by hook name).
 */
export function registerStarterDocsBootstrap(): void {
  registerPostSeedHook(STARTER_HOOK_NAME, async (db) => {
    await seedStarterDocsIfEmpty(db);
  });
}
