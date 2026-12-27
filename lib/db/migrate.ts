import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import { drizzle as drizzlePg, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate as migratePg } from 'drizzle-orm/node-postgres/migrator';
import type { PgliteDatabase } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import { schema, type Schema } from './schema';
import type { AppDb, DbTarget } from './types';

const DEFAULT_SPACE_ID = 'space_main' as const;

/** Two fixed signed 32-bit integers used with PostgreSQL `pg_advisory_lock(int, int)`. */
export const MIGRATION_ADVISORY_LOCK_KEY_1 = 1852142692;
export const MIGRATION_ADVISORY_LOCK_KEY_2 = 20260201;

const PG_SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/i;

function assertValidPgSchema(schemaName: string): string {
  if (!PG_SCHEMA_RE.test(schemaName)) {
    throw new Error(`Invalid PostgreSQL schema identifier: "${schemaName}"`);
  }
  return schemaName;
}

/**
 * Returns the two signed 32-bit advisory lock keys for migrations.
 * When `migrationsSchema` is specified (e.g. an isolated Vitest worker schema),
 * derives a deterministic schema-scoped second key so parallel workers never
 * contend with `public` or with each other while staying serialized per schema.
 */
export function getMigrationAdvisoryLockKeys(migrationsSchema?: string): [number, number] {
  if (!migrationsSchema) {
    return [MIGRATION_ADVISORY_LOCK_KEY_1, MIGRATION_ADVISORY_LOCK_KEY_2];
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < migrationsSchema.length; i += 1) {
    hash ^= migrationsSchema.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  let key2 = hash | 0;
  if (key2 === MIGRATION_ADVISORY_LOCK_KEY_2) {
    key2 = (key2 ^ 0x5a5a5a5a) | 0;
  }
  return [MIGRATION_ADVISORY_LOCK_KEY_1, key2];
}

/**
 * Prepares a temporary migrations folder whose `"public".` foreign-key references
 * are rewritten to `"<pgSchema>".` so isolated test schemas never reference `public`.
 * Never modifies the repository's `drizzle/` directory on disk.
 */
function prepareSchemaScopedMigrationsFolder(
  folder: string,
  pgSchema: string,
): { folder: string; cleanup: () => void } {
  const safeSchema = assertValidPgSchema(pgSchema);
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'nextstian-mig-'));
  try {
    const journalRaw = readFileSync(path.join(folder, 'meta', '_journal.json'), 'utf8');
    mkdirSync(path.join(tempRoot, 'meta'), { recursive: true });
    writeFileSync(path.join(tempRoot, 'meta', '_journal.json'), journalRaw, 'utf8');

    const journal = JSON.parse(journalRaw) as { entries?: Array<{ tag: string }> };
    for (const entry of journal.entries ?? []) {
      const sqlPath = path.join(folder, `${entry.tag}.sql`);
      const sqlContent = readFileSync(sqlPath, 'utf8');
      const rewritten = sqlContent.replace(/"public"\./g, `"${safeSchema}".`);
      writeFileSync(path.join(tempRoot, `${entry.tag}.sql`), rewritten, 'utf8');
    }

    return {
      folder: tempRoot,
      cleanup: () => rmSync(tempRoot, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(tempRoot, { recursive: true, force: true });
    throw error;
  }
}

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

/**
 * Idempotently migrates legacy bare `api_keys.path_prefixes` entries (e.g. `main`, `main/*`,
 * `main/mcp/*`, `content/docs/main/mcp/*`, `drafts`) to immutable `space:<spaceId>:<rel>` form.
 * Skips rows whose entries are already `space:*`-bound. Revokes any key whose non-empty
 * `path_prefixes` becomes empty after dropping unattributable entries to prevent privilege widening.
 */
export async function migrateLegacyApiKeyPrefixes(
  db: Pick<AppDb, 'select' | 'update'>,
): Promise<number> {
  const keyRows = await db
    .select({
      id: schema.apiKeys.id,
      spaceIds: schema.apiKeys.spaceIds,
      pathPrefixes: schema.apiKeys.pathPrefixes,
      revokedAt: schema.apiKeys.revokedAt,
    })
    .from(schema.apiKeys);

  const candidates = keyRows.filter(
    (row) =>
      Array.isArray(row.pathPrefixes) &&
      row.pathPrefixes.length > 0 &&
      row.pathPrefixes.some((entry) => typeof entry !== 'string' || !entry.startsWith('space:')),
  );

  if (candidates.length === 0) {
    return 0;
  }

  const allSpaces = await db
    .select({ id: schema.spaces.id, slug: schema.spaces.slug })
    .from(schema.spaces);
  const spaceById = new Map(allSpaces.map((space) => [space.id, space]));

  const now = new Date();
  let migratedCount = 0;

  for (const row of candidates) {
    const keySpaceIds = Array.isArray(row.spaceIds)
      ? row.spaceIds.filter((id): id is string => typeof id === 'string')
      : [];
    const hasMain = keySpaceIds.includes(DEFAULT_SPACE_ID);
    const boundSpaces = keySpaceIds
      .map((id) => spaceById.get(id))
      .filter((s): s is { id: string; slug: string } => Boolean(s));
    const boundSpaceBySlug = new Map(boundSpaces.map((s) => [s.slug.toLowerCase(), s]));
    const nonMainBoundSpaces = boundSpaces.filter((s) => s.id !== DEFAULT_SPACE_ID);

    const migrated: string[] = [];
    const seen = new Set<string>();
    const add = (entry: string) => {
      if (!seen.has(entry)) {
        seen.add(entry);
        migrated.push(entry);
      }
    };

    for (const rawEntry of row.pathPrefixes) {
      if (typeof rawEntry !== 'string') continue;
      const trimmed = rawEntry.normalize('NFC').trim();

      if (trimmed.startsWith('space:')) {
        const rest = trimmed.slice('space:'.length);
        const sep = rest.indexOf(':');
        if (sep > 0) {
          const boundId = rest.slice(0, sep).trim();
          if (boundId && keySpaceIds.includes(boundId)) {
            add(trimmed);
          }
        }
        continue;
      }

      if (trimmed.includes('\0') || trimmed.includes('\\') || trimmed.includes(':')) {
        continue;
      }

      let value = trimmed
        .replace(/^\/+|\/+$/g, '')
        .replace(/\/?\*+$/, '')
        .replace(/^\/+|\/+$/g, '');

      const hadContentDocsPrefix =
        value === 'content/docs' || value.startsWith('content/docs/');
      if (value === 'content/docs') {
        value = '';
      } else if (value.startsWith('content/docs/')) {
        value = value.slice('content/docs/'.length);
      }

      value = value
        .replace(/^\/+|\/+$/g, '')
        .replace(/\/?\*+$/, '')
        .replace(/^\/+|\/+$/g, '');

      if (value !== '') {
        const segments = value.split('/');
        if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
          continue;
        }
        value = segments.join('/');
      }

      const lower = value.toLowerCase();
      if (value === '' && !hadContentDocsPrefix) {
        if (boundSpaces.length > 0) {
          for (const space of boundSpaces) {
            add(`space:${space.id}:`);
          }
        } else if (hasMain) {
          add(`space:${DEFAULT_SPACE_ID}:`);
        }
        continue;
      }

      if (value === '' || lower === 'main') {
        if (hasMain) {
          add(`space:${DEFAULT_SPACE_ID}:`);
        }
        continue;
      }

      if (lower.startsWith('main/')) {
        if (hasMain) {
          add(`space:${DEFAULT_SPACE_ID}:${value.slice('main/'.length)}`);
        }
        continue;
      }

      const slash = value.indexOf('/');
      const head = (slash === -1 ? value : value.slice(0, slash)).toLowerCase();
      const rest = slash === -1 ? '' : value.slice(slash + 1);
      const matchedBound = boundSpaceBySlug.get(head);
      if (matchedBound) {
        add(`space:${matchedBound.id}:${rest}`);
      } else if (hasMain) {
        add(`space:${DEFAULT_SPACE_ID}:${value}`);
      } else if (nonMainBoundSpaces.length === 1) {
        add(`space:${nonMainBoundSpaces[0].id}:${value}`);
      }
      // Otherwise unattributable to any bound space -> discard.
    }

    const shouldRevoke = row.pathPrefixes.length > 0 && migrated.length === 0;
    await db
      .update(schema.apiKeys)
      .set({
        pathPrefixes: migrated,
        ...(shouldRevoke ? { revokedAt: row.revokedAt ?? now } : {}),
      })
      .where(eq(schema.apiKeys.id, row.id));
    migratedCount += 1;
  }

  return migratedCount;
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
      await migrateLegacyApiKeyPrefixes(target.db);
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
  const pgSchema = target.pgSchema ? assertValidPgSchema(target.pgSchema) : undefined;
  const migrationsSchema = target.migrationsSchema
    ? assertValidPgSchema(target.migrationsSchema)
    : undefined;
  const [lockKey1, lockKey2] = getMigrationAdvisoryLockKeys(migrationsSchema);

  const runPgMigrate = async (pgDb: NodePgDatabase<Schema>) => {
    const scoped =
      pgSchema && pgSchema !== 'public'
        ? prepareSchemaScopedMigrationsFolder(folder, pgSchema)
        : { folder, cleanup: () => undefined };
    try {
      await migratePg(pgDb, {
        migrationsFolder: scoped.folder,
        ...(migrationsSchema ? { migrationsSchema } : {}),
      });
    } finally {
      scoped.cleanup();
    }
    await migrateLegacyApiKeyPrefixes(pgDb as unknown as Pick<AppDb, 'select' | 'update'>);
  };

  if (target.pool) {
    const client = await target.pool.connect();
    let locked = false;
    try {
      if (pgSchema) {
        await client.query(`CREATE SCHEMA IF NOT EXISTS "${pgSchema}"`);
        await client.query(`SET search_path TO "${pgSchema}"`);
      }
      await client.query('SELECT pg_advisory_lock($1::int, $2::int)', [lockKey1, lockKey2]);
      locked = true;
      const clientDb = drizzlePg(client, { schema });
      await runPgMigrate(clientDb);
    } finally {
      if (locked) {
        await client
          .query('SELECT pg_advisory_unlock($1::int, $2::int)', [lockKey1, lockKey2])
          .catch(() => undefined);
      }
      client.release();
    }
    return;
  }

  await runPgMigrate(target.db as unknown as NodePgDatabase<Schema>);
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
