import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator';
import type { PgliteDatabase } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import type { Schema } from './schema';
import type { DbTarget } from './types';

/**
 * Resolves the `drizzle/` migrations directory across local dev, `next start`,
 * Vitest, and production Docker containers.
 */
export function resolveMigrationsDir(customDir?: string): string {
  const candidates = [
    customDir,
    process.env.NEXTSTIAN_MIGRATIONS_DIR?.trim(),
    path.join(process.cwd(), 'drizzle'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle'),
  ].filter((value): value is string => Boolean(value));

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (existsSync(path.join(resolved, 'meta', '_journal.json'))) {
      return resolved;
    }
  }

  throw new Error(
    `Could not locate Drizzle migrations directory (expected meta/_journal.json). Checked: ${candidates.join(', ')}`,
  );
}

/**
 * Runs all pending SQL migrations from `drizzle/` against either PGlite or PostgreSQL.
 */
export async function runMigrations(target?: DbTarget, migrationsFolder?: string): Promise<void> {
  const resolvedTarget = target ?? (await import('./index')).getDbTarget();
  const folder = resolveMigrationsDir(migrationsFolder);

  if (resolvedTarget.driver === 'pglite') {
    if (resolvedTarget.pglite) {
      await resolvedTarget.pglite.waitReady;
    }
    await migratePglite(resolvedTarget.db as unknown as PgliteDatabase<Schema>, {
      migrationsFolder: folder,
    });
    return;
  }

  await migratePg(resolvedTarget.db as unknown as NodePgDatabase<Schema>, {
    migrationsFolder: folder,
  });
}
