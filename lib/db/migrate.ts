import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle as drizzlePg, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator';
import type { PgliteDatabase } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import { schema, type Schema } from './schema';
import type { DbTarget } from './types';

/** Two fixed signed 32-bit integers used with PostgreSQL `pg_advisory_lock(int, int)`. */
export const MIGRATION_ADVISORY_LOCK_KEY_1 = 1852142692;
export const MIGRATION_ADVISORY_LOCK_KEY_2 = 20260201;

const inProcessMigrationQueues = new WeakMap<object, Promise<void>>();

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

async function runMigrationsSerialized(target: DbTarget, folder: string): Promise<void> {
  if (target.driver === 'pglite') {
    const pglite = target.pglite;
    if (pglite) {
      await pglite.waitReady;
    }
    let locked = false;
    try {
      if (pglite) {
        await pglite.query('SELECT pg_advisory_lock($1::int, $2::int)', [
          MIGRATION_ADVISORY_LOCK_KEY_1,
          MIGRATION_ADVISORY_LOCK_KEY_2,
        ]);
        locked = true;
      }
      await migratePglite(target.db as unknown as PgliteDatabase<Schema>, {
        migrationsFolder: folder,
      });
    } finally {
      if (locked && pglite && !pglite.closed) {
        await pglite
          .query('SELECT pg_advisory_unlock($1::int, $2::int)', [
            MIGRATION_ADVISORY_LOCK_KEY_1,
            MIGRATION_ADVISORY_LOCK_KEY_2,
          ])
          .catch(() => undefined);
      }
    }
    return;
  }

  // PostgreSQL (node-postgres): borrow one dedicated PoolClient so session-level
  // pg_advisory_lock / pg_advisory_unlock and Drizzle migrate() run on the exact same session.
  if (target.pool) {
    const client = await target.pool.connect();
    let locked = false;
    try {
      await client.query('SELECT pg_advisory_lock($1::int, $2::int)', [
        MIGRATION_ADVISORY_LOCK_KEY_1,
        MIGRATION_ADVISORY_LOCK_KEY_2,
      ]);
      locked = true;
      const clientDb = drizzlePg(client, { schema });
      await migratePg(clientDb, { migrationsFolder: folder });
    } finally {
      if (locked) {
        await client
          .query('SELECT pg_advisory_unlock($1::int, $2::int)', [
            MIGRATION_ADVISORY_LOCK_KEY_1,
            MIGRATION_ADVISORY_LOCK_KEY_2,
          ])
          .catch(() => undefined);
      }
      client.release();
    }
    return;
  }

  await migratePg(target.db as unknown as NodePgDatabase<Schema>, {
    migrationsFolder: folder,
  });
}

/**
 * Runs all pending SQL migrations from `drizzle/` against either PGlite or PostgreSQL,
 * guarded by PostgreSQL session advisory locks (`pg_advisory_lock`) and an in-process
 * queue to prevent concurrent startup `23505` races.
 */
export async function runMigrations(target?: DbTarget, migrationsFolder?: string): Promise<void> {
  const resolvedTarget = target ?? (await import('./index')).getDbTarget();
  const folder = resolveMigrationsDir(migrationsFolder);
  const queueKey: object = resolvedTarget.pglite ?? resolvedTarget.pool ?? resolvedTarget.db;

  const previous = inProcessMigrationQueues.get(queueKey) ?? Promise.resolve();
  let runError: unknown;
  const current = previous
    .catch(() => undefined)
    .then(() => runMigrationsSerialized(resolvedTarget, folder))
    .catch((error) => {
      runError = error;
    });

  inProcessMigrationQueues.set(queueKey, current);
  await current;
  if (inProcessMigrationQueues.get(queueKey) === current) {
    inProcessMigrationQueues.delete(queueKey);
  }
  if (runError !== undefined) {
    throw runError;
  }
}
