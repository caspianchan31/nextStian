import { randomUUID } from 'node:crypto';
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
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { Pool } from 'pg';
import { runMigrations } from './migrate';
import { schema, type SpaceRow } from './schema';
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
});

// Ensure fields exist even if globalThis state came from an older HMR snapshot.
state.instanceId ??= randomUUID();
state.heldLockPaths ??= new Set<string>();
state.exitCleanupRegistered ??= false;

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
export function createPgPool(connectionString: string): Pool {
  return attachPoolErrorHandler(new Pool({ connectionString }));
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
    const pglite = new PGlite();
    const db = drizzlePglite(pglite, { schema }) as unknown as AppDb;
    return { driver: 'pglite', db, pglite, dataDir: 'memory://' };
  }

  const lockPath = acquirePgliteDirectoryLock(dataDir);
  try {
    const pglite = new PGlite(dataDir);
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
export {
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
