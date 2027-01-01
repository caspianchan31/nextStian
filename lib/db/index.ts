import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { getTableName } from 'drizzle-orm';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { Pool, type PoolConfig } from 'pg';
import { instrumentPglite, instrumentPgPool } from '../metrics/db';
import { runMigrations } from './migrate';
import { schema, VIEW_TABLE_NAMES, type SpaceRow } from './schema';
import { ensureDefaultSpace, getPostSeedHookEntries } from './seed';
import type { AppDb, DbDriver, DbTarget } from './types';

export const PGLITE_LOCK_FILENAME = '.nextstian-pglite.lock';

interface DbSingletonState {
  target: DbTarget | null;
  readyPromise: Promise<AppDb> | null;
  ready: boolean;
  defaultSpace: SpaceRow | null;
  executedHooks: Set<string>;
  pendingHooksPromise: Promise<void> | null;
  instanceId: string;
  heldLockPaths: Set<string>;
  exitCleanupRegistered: boolean;
  beforeExitPgCleanupRegistered: boolean;
}

const globalDb = globalThis as typeof globalThis & {
  __nextstianDbState?: DbSingletonState;
};

const state: DbSingletonState = (globalDb.__nextstianDbState ??= {
  target: null,
  readyPromise: null,
  ready: false,
  defaultSpace: null,
  executedHooks: new Set<string>(),
  pendingHooksPromise: null,
  instanceId: randomUUID(),
  heldLockPaths: new Set<string>(),
  exitCleanupRegistered: false,
  beforeExitPgCleanupRegistered: false,
});

// Ensure fields exist even if globalThis state came from an older HMR snapshot.
state.instanceId ??= randomUUID();
state.heldLockPaths ??= new Set<string>();
state.exitCleanupRegistered ??= false;
state.beforeExitPgCleanupRegistered ??= false;

export function getDbProcessInstanceId(): string {
  return state.instanceId;
}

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

/**
 * Redacts embedded credentials in PostgreSQL URLs before logging errors.
 */
export function sanitizeDbErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/(postgres(?:ql)?:\/\/)([^@\s/]+)@/gi, '$1***@')
    .replace(/(password\s*=\s*)([^\s;]+)/gi, '$1***');
}

/**
 * Attaches a safe `error` listener to a `pg.Pool` so idle backend disconnects
 * never trigger an unhandled Node.js EventEmitter crash and never leak credentials.
 */
export function attachPoolErrorHandler(pool: Pool): Pool {
  pool.on('error', (error: Error & { code?: string }) => {
    const codeSuffix = error?.code ? ` (code=${error.code})` : '';
    console.error(
      `[db] PostgreSQL pool idle client error${codeSuffix}: ${sanitizeDbErrorMessage(error)}`,
    );
  });
  return pool;
}

/**
 * Creates a `pg.Pool` with a safe `error` listener attached immediately.
 */
export function createPgPool(
  connectionString: string,
  extraConfig?: Omit<PoolConfig, 'connectionString'>,
): Pool {
  return instrumentPgPool(attachPoolErrorHandler(new Pool({ ...extraConfig, connectionString })));
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

interface LockFilePayload {
  pid: number;
  instanceId: string | null;
}

function parseLockFile(raw: string): LockFilePayload | null {
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; instanceId?: unknown };
    if (typeof parsed?.pid === 'number' && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
      const instanceId =
        typeof parsed.instanceId === 'string' && parsed.instanceId.trim().length > 0
          ? parsed.instanceId.trim()
          : null;
      return { pid: parsed.pid, instanceId };
    }
    return null;
  } catch {
    return null;
  }
}

function releaseLockFileSync(lockPath: string): void {
  state.heldLockPaths.delete(lockPath);
  try {
    const raw = readFileSync(lockPath, 'utf8');
    const parsed = parseLockFile(raw);
    if (
      parsed &&
      parsed.pid === process.pid &&
      (parsed.instanceId === null || parsed.instanceId === state.instanceId)
    ) {
      rmSync(lockPath, { force: true });
    }
  } catch {
    // Already removed or inaccessible; ignore during cleanup.
  }
}

function registerExitLockCleanup(): void {
  if (state.exitCleanupRegistered) return;
  state.exitCleanupRegistered = true;
  process.once('exit', () => {
    for (const lockPath of [...state.heldLockPaths]) {
      releaseLockFileSync(lockPath);
    }
  });
}

function buildLockConflictError(dataDir: string, lockPath: string, pid: number | null): Error {
  const holder = pid !== null ? `process PID ${pid}` : 'another active process';
  return new Error(
    `PGlite data directory "${dataDir}" is already locked by ${holder} (${lockPath}). ` +
      'Stop the running NextStian process before starting another instance against the same directory, ' +
      'or configure DATABASE_URL to use PostgreSQL for multi-process access.',
  );
}

/**
 * Atomically acquires `.nextstian-pglite.lock` inside a disk-backed PGlite directory
 * using `O_CREAT | O_EXCL` (`wx`), cleaning up stale locks left by dead processes.
 */
function acquirePgliteDirectoryLock(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, PGLITE_LOCK_FILENAME);
  const payload = `${JSON.stringify({
    pid: process.pid,
    instanceId: state.instanceId,
    createdAt: new Date().toISOString(),
  })}\n`;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeFileSync(fd, payload, 'utf8');
      } finally {
        closeSync(fd);
      }
      state.heldLockPaths.add(lockPath);
      registerExitLockCleanup();
      return lockPath;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') throw error;

      let existingRaw: string;
      try {
        existingRaw = readFileSync(lockPath, 'utf8');
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException)?.code === 'ENOENT') {
          continue;
        }
        throw readError;
      }

      const existing = parseLockFile(existingRaw);
      if (existing !== null) {
        if (existing.pid === process.pid) {
          // Only treat same-PID lock as live if THIS process instance actively holds it.
          // Otherwise it is a stale lock from a previous container run that reused PID (e.g. PID 1).
          const isHeldByCurrentInstance =
            existing.instanceId === state.instanceId && state.heldLockPaths.has(lockPath);
          if (isHeldByCurrentInstance) {
            throw buildLockConflictError(dataDir, lockPath, existing.pid);
          }
        } else if (isPidAlive(existing.pid)) {
          throw buildLockConflictError(dataDir, lockPath, existing.pid);
        }
      }

      // Guard against racing a peer that just created the file moments ago before writing JSON.
      if (existingRaw.trim().length === 0) {
        const mtimeMs = statSync(lockPath, { throwIfNoEntry: false })?.mtimeMs;
        if (mtimeMs !== undefined && Date.now() - mtimeMs < 1500) {
          throw buildLockConflictError(dataDir, lockPath, null);
        }
      }

      // Stale lock from a dead process, container PID reuse, or corrupted lock file: remove and retry once.
      if (attempt === 0) {
        rmSync(lockPath, { force: true });
        continue;
      }

      throw buildLockConflictError(dataDir, lockPath, existing?.pid ?? null);
    }
  }

  throw buildLockConflictError(dataDir, lockPath, null);
}

/** Holds the directory lock for offline tools. Throws while a server or CLI has the directory open. */
export function lockPgliteDataDir(dataDir: string): () => void {
  const lockPath = acquirePgliteDirectoryLock(dataDir);
  return () => releaseLockFileSync(lockPath);
}

function createTarget(options: CreateDbOptions = {}): DbTarget {
  const databaseUrl =
    options.databaseUrl !== undefined ? options.databaseUrl.trim() : process.env.DATABASE_URL?.trim();

  if (databaseUrl) {
    const pool = createPgPool(databaseUrl);
    const db = drizzlePg(pool, { schema }) as unknown as AppDb;
    return { driver: 'postgres', db, pool };
  }

  const dataDir = resolvePgliteDataDir(options.pgliteDataDir);
  if (isMemoryDir(dataDir)) {
    const pglite = instrumentPglite(new PGlite());
    const db = drizzlePglite(pglite, { schema }) as unknown as AppDb;
    return { driver: 'pglite', db, pglite, dataDir: 'memory://' };
  }

  const lockPath = acquirePgliteDirectoryLock(dataDir);
  try {
    const pglite = instrumentPglite(new PGlite(dataDir));
    const db = drizzlePglite(pglite, { schema }) as unknown as AppDb;
    return { driver: 'pglite', db, pglite, dataDir, lockPath };
  } catch (error) {
    releaseLockFileSync(lockPath);
    throw error;
  }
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

/**
 * Returns the active Drizzle database instance ONLY if already initialized and ready,
 * without lazily creating a new connection or disk PGlite instance (safe for fire-and-forget
 * post-commit tasks like webhook emission during test/process teardown).
 */
export function getActiveDbIfReady(): AppDb | null {
  if (!state.ready || !state.target) return null;
  if (state.target.pglite?.closed) return null;
  return state.target.db;
}

/** Returns `'postgres'` when `DATABASE_URL` is configured, otherwise `'pglite'`. */
export function getDbDriver(): DbDriver {
  return getDbTarget().driver;
}

async function runPendingPostSeedHooks(db: AppDb, defaultSpace: SpaceRow): Promise<void> {
  const unexecuted = getPostSeedHookEntries().filter(([name]) => !state.executedHooks.has(name));
  if (unexecuted.length === 0) return;

  if (!state.pendingHooksPromise) {
    state.pendingHooksPromise = (async () => {
      while (true) {
        const nextBatch = getPostSeedHookEntries().filter(([name]) => !state.executedHooks.has(name));
        if (nextBatch.length === 0) break;
        for (const [name, hook] of nextBatch) {
          await hook(db, defaultSpace);
          state.executedHooks.add(name);
        }
      }
    })().finally(() => {
      state.pendingHooksPromise = null;
    });
  }

  await state.pendingHooksPromise;
}

/**
 * Ensures migrations, default space seeding, and any registered post-seed hooks
 * (even hooks registered lazily by route chunks loaded later) have completed once
 * for the active database instance. Safe under concurrent requests.
 */
export async function ensureDbReady(migrationsFolder?: string): Promise<AppDb> {
  const target = getDbTarget();

  if (!state.ready) {
    if (!state.readyPromise) {
      state.readyPromise = (async () => {
        await runMigrations(target, migrationsFolder);
        const defaultSpace = await ensureDefaultSpace(target.db);
        state.defaultSpace = defaultSpace;
        state.ready = true;
        return target.db;
      })().catch((error) => {
        state.readyPromise = null;
        state.ready = false;
        state.defaultSpace = null;
        throw error;
      });
    }
    await state.readyPromise;
  }

  if (state.defaultSpace) {
    await runPendingPostSeedHooks(target.db, state.defaultSpace);
  }

  return target.db;
}

/** Closes the active connection pool or PGlite instance and resets singleton state. */
export async function closeDb(): Promise<void> {
  const current = state.target;
  state.target = null;
  state.readyPromise = null;
  state.ready = false;
  state.defaultSpace = null;
  state.executedHooks.clear();
  state.pendingHooksPromise = null;

  if (!current) return;
  try {
    if (current.pool) {
      if (current.pgSchema && current.pgSchema !== 'public') {
        await current.pool
          .query(`DROP SCHEMA IF EXISTS "${current.pgSchema}" CASCADE`)
          .catch(() => undefined);
      }
      await current.pool.end();
    }
    if (current.pglite && !current.pglite.closed) {
      await current.pglite.close();
    }
  } finally {
    if (current.lockPath) {
      releaseLockFileSync(current.lockPath);
    }
  }
}

export interface ResetDbForTestsOptions {
  /** PGlite data directory (disk path forces PGlite; `'memory://'` / `':memory:'` allows PG19 when `DATABASE_URL` is set). */
  dataDir?: string;
  /** Alias for `dataDir`. */
  pgliteDataDir?: string;
  /** Explicit PostgreSQL URL (or `''` to force PGlite). Defaults to `process.env.DATABASE_URL`. */
  databaseUrl?: string;
  migrationsFolder?: string;
  /** Always use PGlite even when `process.env.DATABASE_URL` is set. */
  forcePglite?: boolean;
}

function resolveTestDatabaseUrl(options: ResetDbForTestsOptions): string | null {
  if (options.forcePglite) return null;
  const explicitDir = options.pgliteDataDir?.trim() || options.dataDir?.trim();
  if (explicitDir && !isMemoryDir(explicitDir)) {
    return null;
  }
  if (options.databaseUrl !== undefined) {
    const trimmed = options.databaseUrl.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  const envUrl = process.env.DATABASE_URL?.trim();
  return envUrl && envUrl.length > 0 ? envUrl : null;
}

function allocateTestPgSchema(): string {
  const rawPoolId = (
    process.env.VITEST_POOL_ID ||
    process.env.VITEST_WORKER_ID ||
    String(process.pid)
  ).replace(/[^a-z0-9]/gi, '');
  const suffix = randomBytes(3).toString('hex');
  return `test_w${rawPoolId || '0'}_${suffix}`.toLowerCase();
}

function registerBeforeExitPgCleanup(): void {
  if (state.beforeExitPgCleanupRegistered) return;
  state.beforeExitPgCleanupRegistered = true;
  process.once('beforeExit', () => {
    if (state.target?.driver === 'postgres' && state.target.pgSchema) {
      void closeDb().catch(() => undefined);
    }
  });
}

async function truncatePgTestSchema(target: DbTarget): Promise<void> {
  if (!target.pool || !target.pgSchema) {
    throw new Error('Expected active PostgreSQL test target with an isolated pgSchema');
  }
  const pgSchema = target.pgSchema;
  const tableNames = Object.values(schema).map((table) => getTableName(table)).filter((name) => !VIEW_TABLE_NAMES.includes(name));
  const qualifiedTables = tableNames.map((name) => `"${pgSchema}"."${name}"`).join(', ');

  const client = await target.pool.connect();
  try {
    const triggers = await client.query<{ tgname: string; relname: string }>(
      `SELECT t.tgname, c.relname
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND NOT t.tgisinternal AND t.tgname NOT LIKE '%drop_lapsed' AND t.tgname NOT LIKE '%follow_grant'`,
      [pgSchema],
    );
    for (const trig of triggers.rows) {
      const safeTrig = trig.tgname.replace(/"/g, '""');
      const safeRel = trig.relname.replace(/"/g, '""');
      await client.query(`DROP TRIGGER IF EXISTS "${safeTrig}" ON "${pgSchema}"."${safeRel}"`);
    }
    await client.query(`TRUNCATE TABLE ${qualifiedTables} RESTART IDENTITY CASCADE`);
  } finally {
    client.release();
  }
}

async function truncatePgliteMemory(target: DbTarget): Promise<void> {
  if (!target.pglite || target.pglite.closed) {
    throw new Error('Expected open PGlite test target');
  }
  const tableNames = Object.values(schema).map((table) => getTableName(table)).filter((name) => !VIEW_TABLE_NAMES.includes(name));
  const qualifiedTables = tableNames.map((name) => `"public"."${name}"`).join(', ');
  const triggers = await target.pglite.query<{ tgname: string; relname: string }>(
    `SELECT t.tgname, c.relname
     FROM pg_trigger t
     JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND NOT t.tgisinternal AND t.tgname NOT LIKE '%drop_lapsed' AND t.tgname NOT LIKE '%follow_grant'`,
  );
  for (const trig of triggers.rows) {
    const safeTrig = trig.tgname.replace(/"/g, '""');
    const safeRel = trig.relname.replace(/"/g, '""');
    await target.pglite.query(`DROP TRIGGER IF EXISTS "${safeTrig}" ON "public"."${safeRel}"`);
  }
  await target.pglite.query(`TRUNCATE TABLE ${qualifiedTables} RESTART IDENTITY CASCADE`);
}

/**
 * Test helper: initializes a fresh isolated database, runs migrations, and seeds the default space.
 *
 * Dual-engine behavior:
 * - When `process.env.DATABASE_URL` (or `options.databaseUrl`) is non-empty and no PGlite-specific
 *   option (`forcePglite`, disk `dataDir`/`pgliteDataDir`) is given, connects to real PostgreSQL
 *   using a per-worker isolated schema (`test_w<pool>_<hex>`, `max: 3` connections) and reuses
 *   that schema via fast `TRUNCATE ... RESTART IDENTITY CASCADE` across resets without ever
 *   touching `public`.
 * - Otherwise uses PGlite (defaults to `memory://`, also reusing the migrated in-memory instance
 *   via fast `TRUNCATE ... RESTART IDENTITY CASCADE` across resets in the same worker).
 */
export async function resetDbForTests(options: ResetDbForTestsOptions = {}): Promise<AppDb> {
  const testDatabaseUrl = resolveTestDatabaseUrl(options);
  const resolvedMigrationsFolder = options.migrationsFolder
    ? path.resolve(/*turbopackIgnore: true*/ options.migrationsFolder)
    : undefined;

  if (testDatabaseUrl !== null) {
    const current = state.target;
    const canReusePgSchema =
      current?.driver === 'postgres' &&
      Boolean(current.pgSchema) &&
      Boolean(current.pool) &&
      state.ready &&
      current.connectionString === testDatabaseUrl &&
      current.migrationsFolder === resolvedMigrationsFolder;

    if (canReusePgSchema && current) {
      state.readyPromise = null;
      state.ready = false;
      state.defaultSpace = null;
      state.executedHooks.clear();
      state.pendingHooksPromise = null;

      await truncatePgTestSchema(current);
      const defaultSpace = await ensureDefaultSpace(current.db);
      state.defaultSpace = defaultSpace;
      state.ready = true;
      await runPendingPostSeedHooks(current.db, defaultSpace);
      return current.db;
    }

    await closeDb();
    const pgSchema = allocateTestPgSchema();
    const pool = createPgPool(testDatabaseUrl, {
      max: 3,
      options: `-c search_path=${pgSchema}`,
    });
    try {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS "${pgSchema}"`);
    } catch (error) {
      await pool.end().catch(() => undefined);
      throw error;
    }
    const db = drizzlePg(pool, { schema }) as unknown as AppDb;
    state.target = {
      driver: 'postgres',
      db,
      pool,
      pgSchema,
      migrationsSchema: pgSchema,
      connectionString: testDatabaseUrl,
      migrationsFolder: resolvedMigrationsFolder,
    };
    registerBeforeExitPgCleanup();
    try {
      return await ensureDbReady(resolvedMigrationsFolder);
    } catch (error) {
      await closeDb().catch(() => undefined);
      throw error;
    }
  }

  const explicitDir = options.pgliteDataDir ?? options.dataDir ?? 'memory://';
  if (isMemoryDir(explicitDir)) {
    const current = state.target;
    const canReuseMemoryPglite =
      current?.driver === 'pglite' &&
      current.dataDir === 'memory://' &&
      Boolean(current.pglite) &&
      !current.pglite!.closed &&
      state.ready &&
      current.migrationsFolder === resolvedMigrationsFolder;

    if (canReuseMemoryPglite && current) {
      state.readyPromise = null;
      state.ready = false;
      state.defaultSpace = null;
      state.executedHooks.clear();
      state.pendingHooksPromise = null;

      await truncatePgliteMemory(current);
      const defaultSpace = await ensureDefaultSpace(current.db);
      state.defaultSpace = defaultSpace;
      state.ready = true;
      await runPendingPostSeedHooks(current.db, defaultSpace);
      return current.db;
    }
  }

  await closeDb();
  const created = createTarget({
    databaseUrl: '',
    pgliteDataDir: explicitDir,
  });
  created.migrationsFolder = resolvedMigrationsFolder;
  state.target = created;
  return ensureDbReady(resolvedMigrationsFolder);
}

export { schema } from './schema';
export {
  getMigrationAdvisoryLockKeys,
  MIGRATION_ADVISORY_LOCK_KEY_1,
  MIGRATION_ADVISORY_LOCK_KEY_2,
  resolveMigrationsDir,
  runMigrations,
} from './migrate';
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
