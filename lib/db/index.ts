import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { Pool } from 'pg';
import { runMigrations } from './migrate';
import { schema } from './schema';
import { ensureDefaultSpace, getPostSeedHooks } from './seed';
import type { AppDb, DbDriver, DbTarget } from './types';

interface DbSingletonState {
  target: DbTarget | null;
  readyPromise: Promise<AppDb> | null;
  ready: boolean;
}

const globalDb = globalThis as typeof globalThis & {
  __nextstianDbState?: DbSingletonState;
};

const state: DbSingletonState = (globalDb.__nextstianDbState ??= {
  target: null,
  readyPromise: null,
  ready: false,
});

export interface CreateDbOptions {
  databaseUrl?: string;
  /** PGlite data directory, or `'memory://'` / `':memory:'` for in-memory mode. */
  pgliteDataDir?: string;
}

function isMemoryDir(value: string): boolean {
  return value === ':memory:' || value === 'memory://';
}

export function resolvePgliteDataDir(override?: string): string {
  const explicit = override?.trim() || process.env.NEXTSTIAN_PGLITE_DATA_DIR?.trim();
  if (explicit) {
    return isMemoryDir(explicit) ? 'memory://' : path.resolve(explicit);
  }
  const base = process.env.NEXTSTIAN_DATA_DIR?.trim()
    ? path.resolve(process.env.NEXTSTIAN_DATA_DIR.trim())
    : path.join(process.cwd(), '.nextstian');
  return path.join(base, 'pglite');
}

function createTarget(options: CreateDbOptions = {}): DbTarget {
  const databaseUrl =
    options.databaseUrl !== undefined ? options.databaseUrl.trim() : process.env.DATABASE_URL?.trim();

  if (databaseUrl) {
    const pool = new Pool({ connectionString: databaseUrl });
    const db = drizzlePg(pool, { schema }) as unknown as AppDb;
    return { driver: 'postgres', db, pool };
  }

  const dataDir = resolvePgliteDataDir(options.pgliteDataDir);
  if (isMemoryDir(dataDir)) {
    const pglite = new PGlite();
    const db = drizzlePglite(pglite, { schema }) as unknown as AppDb;
    return { driver: 'pglite', db, pglite, dataDir: 'memory://' };
  }

  mkdirSync(dataDir, { recursive: true });
  const pglite = new PGlite(dataDir);
  const db = drizzlePglite(pglite, { schema }) as unknown as AppDb;
  return { driver: 'pglite', db, pglite, dataDir };
}

export function getDbTarget(): DbTarget {
  if (!state.target) {
    state.target = createTarget();
  }
  return state.target;
}

/** Returns the active Drizzle database instance (singleton cached across HMR). */
export function getDb(): AppDb {
  return getDbTarget().db;
}

/** Returns `'postgres'` when `DATABASE_URL` is configured, otherwise `'pglite'`. */
export function getDbDriver(): DbDriver {
  return getDbTarget().driver;
}

/**
 * Ensures migrations and default space seeding have completed exactly once
 * for the active database instance. Safe under concurrent requests.
 */
export async function ensureDbReady(migrationsFolder?: string): Promise<AppDb> {
  const target = getDbTarget();
  if (state.ready) return target.db;

  if (!state.readyPromise) {
    state.readyPromise = (async () => {
      await runMigrations(target, migrationsFolder);
      const defaultSpace = await ensureDefaultSpace(target.db);
      for (const hook of getPostSeedHooks()) {
        await hook(target.db, defaultSpace);
      }
      state.ready = true;
      return target.db;
    })().catch((error) => {
      state.readyPromise = null;
      state.ready = false;
      throw error;
    });
  }

  return state.readyPromise;
}

/** Closes the active connection pool or PGlite instance and resets singleton state. */
export async function closeDb(): Promise<void> {
  const current = state.target;
  state.target = null;
  state.readyPromise = null;
  state.ready = false;

  if (!current) return;
  if (current.pool) {
    await current.pool.end();
  }
  if (current.pglite && !current.pglite.closed) {
    await current.pglite.close();
  }
}

/**
 * Test helper: closes any active DB, initializes a fresh isolated database
 * (defaults to in-memory PGlite), runs migrations, and seeds the default space.
 */
export async function resetDbForTests(
  options: { dataDir?: string; databaseUrl?: string; migrationsFolder?: string } = {},
): Promise<AppDb> {
  await closeDb();
  state.target = createTarget({
    databaseUrl: options.databaseUrl ?? '',
    pgliteDataDir: options.dataDir ?? 'memory://',
  });
  return ensureDbReady(options.migrationsFolder);
}

export { schema } from './schema';
export { runMigrations, resolveMigrationsDir } from './migrate';
export {
  DEFAULT_SPACE_ID,
  DEFAULT_SPACE_NAME,
  DEFAULT_SPACE_SLUG,
  ensureDefaultSpace,
  getDefaultSpace,
  hasAnyDocuments,
  registerPostSeedHook,
} from './seed';
export type { AppDb, AppDbOrTx, AppTx, DbDriver, DbTarget } from './types';
