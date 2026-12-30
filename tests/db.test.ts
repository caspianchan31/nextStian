import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ANONYMOUS_PRINCIPAL,
  API_KEY_WRITE_MODES,
  canAssignSpaceRole,
  canManageSpace,
  canReadSpace,
  canReadSpaceWithRole,
  canWriteSpace,
  canWriteSpaceWithRole,
  createApiKeyPrincipal,
  createUserPrincipal,
  effectiveSpaceRole,
  hasScope,
  intersectScopes,
  intersectSpaceKeyScopes,
  isValidApiKeyWriteMode,
  isValidProposalAction,
  isValidProposalStatus,
  isValidSpaceRole,
  isValidWebhookEvent,
  PROPOSAL_ACTIONS,
  PROPOSAL_STATUSES,
  SPACE_ROLES,
  spaceRoleScopes,
  WEBHOOK_EVENTS,
} from '@/lib/auth/types';
import {
  closeDb,
  createPgPool,
  DEFAULT_SPACE_ID,
  DEFAULT_SPACE_SLUG,
  ensureDefaultSpace,
  getDbDriver,
  getDbProcessInstanceId,
  getDbTarget,
  getMigrationAdvisoryLockKeys,
  hasAnyDocuments,
  MIGRATION_ADVISORY_LOCK_KEY_1,
  MIGRATION_ADVISORY_LOCK_KEY_2,
  PGLITE_LOCK_FILENAME,
  resetDbForTests,
  runMigrations,
  sanitizeDbErrorMessage,
  schema,
} from '@/lib/db';
import {
  isWithinSpacePrefixes,
  parseDocsRouteSlug,
  parseSpaceDocPath,
  parseSpaceFolderPath,
  RESERVED_SPACE_SLUGS,
  SPACE_SLUG_REGEX,
  spaceDocUrl,
  validateSpaceSlug,
} from '@/lib/docs/paths';

const prevSkipStarterSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

afterAll(async () => {
  await closeDb();
  if (prevSkipStarterSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = prevSkipStarterSeed;
});

describe('database layer (PGlite + Drizzle migrations)', () => {
  it('keeps migration timestamps increasing, because the migrator skips anything older than the last applied one', () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), 'drizzle', 'meta', '_journal.json'), 'utf8')) as {
      entries: Array<{ idx: number; tag: string; when: number }>;
    };
    journal.entries.forEach((entry, index) => {
      expect(entry.idx, entry.tag).toBe(index);
      if (index > 0) expect(entry.when, entry.tag).toBeGreaterThan(journal.entries[index - 1].when);
    });
  });

  it('runs migrations in memory, verifies PostgreSQL version, and seeds main space idempotently', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    expect(getDbDriver()).toBe('pglite');

    const versionResult = await db.execute<{ version: string }>(sql`SELECT version() AS version`);
    const versionRow = versionResult.rows[0];
    expect(versionRow?.version).toMatch(/^PostgreSQL 19\./);

    const [s1, s2] = await Promise.all([ensureDefaultSpace(db), ensureDefaultSpace(db)]);
    expect(s1.id).toBe(DEFAULT_SPACE_ID);
    expect(s1.slug).toBe(DEFAULT_SPACE_SLUG);
    expect(s1.visibility).toBe('public');
    expect(s2.id).toBe(s1.id);

    const stats = await db
      .select()
      .from(schema.spaceStats)
      .where(eq(schema.spaceStats.spaceId, DEFAULT_SPACE_ID));
    expect(stats).toHaveLength(1);
    expect(stats[0].docCount).toBe(0);
    expect(await hasAnyDocuments(db)).toBe(false);
  });

  it('enforces case-insensitive partial unique index on live documents and allows recreation after soft delete', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });

    await db.insert(schema.documents).values({
      id: 'd_0000000000000001',
      spaceId: DEFAULT_SPACE_ID,
      path: 'mcp/overview.mdx',
      title: 'Overview',
      description: 'First version',
      content: '---\ntitle: Overview\n---\n\nHello',
      frontmatter: { title: 'Overview' },
      contentHash: 'hash_1',
      version: 1,
    });

    expect(await hasAnyDocuments(db)).toBe(true);

    // Different casing on a live document in the same space must violate the partial unique index
    await expect(
      db.insert(schema.documents).values({
        id: 'd_0000000000000002',
        spaceId: DEFAULT_SPACE_ID,
        path: 'MCP/Overview.mdx',
        title: 'Duplicate Case',
        description: '',
        content: '---\ntitle: Duplicate\n---\n',
        frontmatter: { title: 'Duplicate' },
        contentHash: 'hash_2',
        version: 1,
      }),
    ).rejects.toThrow();

    // Soft delete the first document
    await db
      .update(schema.documents)
      .set({ deletedAt: new Date() })
      .where(eq(schema.documents.id, 'd_0000000000000001'));

    expect(await hasAnyDocuments(db)).toBe(false);

    // Recreating the same path (even with different casing) now succeeds
    await db.insert(schema.documents).values({
      id: 'd_0000000000000003',
      spaceId: DEFAULT_SPACE_ID,
      path: 'MCP/Overview.mdx',
      title: 'Recreated',
      description: '',
      content: '---\ntitle: Recreated\n---\n',
      frontmatter: { title: 'Recreated' },
      contentHash: 'hash_3',
      version: 1,
    });

    const liveDocs = await db.select().from(schema.documents);
    expect(liveDocs).toHaveLength(2);
    expect(await hasAnyDocuments(db)).toBe(true);
  });

  it('persists data and re-runs migrations idempotently in directory-backed PGlite mode', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'nextstian-pglite-test-'));
    try {
      const db1 = await resetDbForTests({ dataDir: tempDir });
      await db1.insert(schema.folderMeta).values({
        spaceId: DEFAULT_SPACE_ID,
        folder: '',
        meta: { title: 'Main', pages: ['index', '...'] },
        version: 1,
      });
      await closeDb();

      // Reopen the same PGlite directory
      const db2 = await resetDbForTests({ dataDir: tempDir });
      const rows = await db2.select().from(schema.folderMeta);
      expect(rows).toHaveLength(1);
      expect(rows[0].folder).toBe('');
      expect(rows[0].meta).toEqual({ title: 'Main', pages: ['index', '...'] });
      await closeDb();
    } finally {
      await closeDb();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('works end-to-end with Better Auth drizzleAdapter (signUp + signIn)', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });

    const auth = betterAuth({
      database: drizzleAdapter(db, {
        provider: 'pg',
        schema,
      }),
      secret: 'test-secret-for-nextstian-v02-wave1-verification-1234',
      baseURL: 'http://127.0.0.1:3000',
      emailAndPassword: {
        enabled: true,
      },
      user: {
        additionalFields: {
          role: {
            type: 'string',
            required: false,
            defaultValue: 'member',
            input: false,
          },
        },
      },
    });

    const signedUp = await auth.api.signUpEmail({
      body: {
        email: 'owner@example.com',
        password: 'StrongPassword123!',
        name: 'Site Owner',
      },
    });

    expect(signedUp.user.email).toBe('owner@example.com');
    expect(signedUp.user.name).toBe('Site Owner');

    const dbUsers = await db.select().from(schema.user);
    expect(dbUsers).toHaveLength(1);
    expect(dbUsers[0].role).toBe('member');

    const signedIn = await auth.api.signInEmail({
      body: {
        email: 'owner@example.com',
        password: 'StrongPassword123!',
      },
    });
    expect(signedIn.user.id).toBe(signedUp.user.id);
    expect(signedIn.token).toBeTruthy();
  });
});

describe('shared auth types & space-aware path helpers', () => {
  it('enforces Key ∩ Creator permission intersection and space visibility rules', () => {
    const member = createUserPrincipal({
      id: 'u_member',
      email: 'member@example.com',
      name: 'Member',
      role: 'member',
    });
    const admin = createUserPrincipal({
      id: 'u_admin',
      email: 'admin@example.com',
      name: 'Admin',
      role: 'admin',
    });
    const memberKeyWithAdminGrant = createApiKeyPrincipal({
      keyId: 'key_1',
      keyName: 'CI Bot',
      userId: member.userId,
      userRole: 'member',
      scopes: ['admin'],
      pathPrefixes: ['mcp'],
    });

    expect(intersectScopes(['admin'], 'member')).toEqual(['read', 'write', 'tree', 'delete']);
    expect(hasScope(memberKeyWithAdminGrant, 'admin')).toBe(false);
    expect(hasScope(memberKeyWithAdminGrant, 'write')).toBe(true);

    expect(canReadSpace(ANONYMOUS_PRINCIPAL, 'public')).toBe(true);
    expect(canReadSpace(ANONYMOUS_PRINCIPAL, 'internal')).toBe(false);
    expect(canReadSpace(ANONYMOUS_PRINCIPAL, 'private')).toBe(false);
    expect(canWriteSpace(ANONYMOUS_PRINCIPAL, 'public', 'write')).toBe(false);

    expect(canReadSpace(member, 'internal')).toBe(true);
    expect(canReadSpace(member, 'private', false)).toBe(false);
    expect(canReadSpace(member, 'private', true)).toBe(true);
    expect(canReadSpace(admin, 'private', false)).toBe(true);
    expect(canWriteSpace(member, 'public', 'write')).toBe(true);
    expect(canWriteSpace(member, 'public', 'admin')).toBe(false);
  });

  it('parses space-aware doc paths, folder paths, route slugs, and prefixes safely', () => {
    expect(parseSpaceDocPath('mcp/overview')).toEqual({
      spaceSlug: 'main',
      path: 'mcp/overview.mdx',
    });
    expect(parseSpaceDocPath('main/mcp/overview')).toEqual({
      spaceSlug: 'main',
      path: 'mcp/overview.mdx',
    });
    expect(parseSpaceDocPath('content/docs/main/index.mdx')).toEqual({
      spaceSlug: 'main',
      path: 'index.mdx',
    });
    expect(parseSpaceFolderPath('main')).toEqual({ spaceSlug: 'main', folder: '' });
    expect(parseSpaceFolderPath('main/mcp')).toEqual({ spaceSlug: 'main', folder: 'mcp' });
    expect(parseSpaceFolderPath('mcp')).toEqual({ spaceSlug: 'main', folder: 'mcp' });

    expect(spaceDocUrl('index.mdx')).toBe('/docs/main');
    expect(spaceDocUrl('mcp/overview.mdx')).toBe('/docs/main/mcp/overview');

    expect(parseDocsRouteSlug(undefined)).toEqual({
      spaceSlug: 'main',
      docSlug: [],
      hasExplicitSpace: false,
    });
    expect(parseDocsRouteSlug(['main', 'mcp', 'overview'])).toEqual({
      spaceSlug: 'main',
      docSlug: ['mcp', 'overview'],
      hasExplicitSpace: true,
    });
    expect(parseDocsRouteSlug(['mcp', 'overview'])).toEqual({
      spaceSlug: 'main',
      docSlug: ['mcp', 'overview'],
      hasExplicitSpace: false,
    });
    expect(() => parseDocsRouteSlug(['..', 'secret'])).toThrow();

    expect(isWithinSpacePrefixes('main', 'mcp/overview.mdx', ['mcp'])).toBe(true);
    expect(isWithinSpacePrefixes('main', 'mcp/overview.mdx', ['main/mcp'])).toBe(true);
    expect(isWithinSpacePrefixes('main', 'ai/llms.mdx', ['main/mcp'])).toBe(false);
    expect(isWithinSpacePrefixes('eng', 'mcp/overview.mdx', ['mcp'])).toBe(false);
    expect(isWithinSpacePrefixes('eng', 'mcp/overview.mdx', ['eng/mcp'], ['main', 'eng'])).toBe(true);
  });
});

function extractPgErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const err = error as { code?: unknown; cause?: unknown };
  if (typeof err.code === 'string') return err.code;
  return extractPgErrorCode(err.cause);
}

describe('Wave R1 database hardening (migration 0001, stem index, directory lock, advisory lock, pool errors)', () => {
  it('supports user.disabledAt and spaces.seededAt columns from migration 0001', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });

    await db.insert(schema.user).values({
      id: 'u_disable_test',
      name: 'Disable Target',
      email: 'disable@example.com',
      emailVerified: true,
      role: 'member',
    });

    const [before] = await db
      .select()
      .from(schema.user)
      .where(eq(schema.user.id, 'u_disable_test'));
    expect(before.disabledAt).toBeNull();

    const disabledAt = new Date('2026-12-25T12:00:00.000Z');
    await db
      .update(schema.user)
      .set({ disabledAt })
      .where(eq(schema.user.id, 'u_disable_test'));

    const [after] = await db
      .select()
      .from(schema.user)
      .where(eq(schema.user.id, 'u_disable_test'));
    expect(after.disabledAt?.toISOString()).toBe(disabledAt.toISOString());

    const [spaceBefore] = await db
      .select()
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    expect(spaceBefore.seededAt).toBeNull();

    const seededAt = new Date('2026-12-25T13:30:00.000Z');
    await db
      .update(schema.spaces)
      .set({ seededAt })
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));

    const [spaceAfter] = await db
      .select()
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    expect(spaceAfter.seededAt?.toISOString()).toBe(seededAt.toISOString());
  });

  it('enforces case-insensitive stem partial unique index across .md and .mdx with PostgreSQL 23505', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });

    await db.insert(schema.documents).values({
      id: 'd_stem_0000000001',
      spaceId: DEFAULT_SPACE_ID,
      path: 'dup/a.md',
      title: 'Doc A (.md)',
      description: '',
      content: '---\ntitle: Doc A\n---\n\nBody',
      frontmatter: { title: 'Doc A' },
      contentHash: 'hash_md',
      version: 1,
    });

    // Same stem with .mdx extension must fail with 23505
    let errMdx: unknown;
    try {
      await db.insert(schema.documents).values({
        id: 'd_stem_0000000002',
        spaceId: DEFAULT_SPACE_ID,
        path: 'dup/a.mdx',
        title: 'Doc A (.mdx)',
        description: '',
        content: '---\ntitle: Doc A\n---\n\nBody',
        frontmatter: { title: 'Doc A' },
        contentHash: 'hash_mdx',
        version: 1,
      });
    } catch (error) {
      errMdx = error;
    }
    expect(extractPgErrorCode(errMdx)).toBe('23505');

    // Mixed-case stem + extension variant must also fail with 23505
    let errUpper: unknown;
    try {
      await db.insert(schema.documents).values({
        id: 'd_stem_0000000003',
        spaceId: DEFAULT_SPACE_ID,
        path: 'Dup/A.MDX',
        title: 'Doc A (upper)',
        description: '',
        content: '---\ntitle: Doc A\n---\n\nBody',
        frontmatter: { title: 'Doc A' },
        contentHash: 'hash_upper',
        version: 1,
      });
    } catch (error) {
      errUpper = error;
    }
    expect(extractPgErrorCode(errUpper)).toBe('23505');

    // Ensure literal dot escaping works: dup/axmdx has stem "dup/axmdx", not "dup/a"
    await db.insert(schema.documents).values({
      id: 'd_stem_0000000004',
      spaceId: DEFAULT_SPACE_ID,
      path: 'dup/axmdx',
      title: 'Distinct Stem',
      description: '',
      content: '---\ntitle: Distinct\n---\n\nBody',
      frontmatter: { title: 'Distinct' },
      contentHash: 'hash_distinct',
      version: 1,
    });

    // Soft deleting dup/a.md allows recreating dup/a.mdx cleanly
    await db
      .update(schema.documents)
      .set({ deletedAt: new Date() })
      .where(eq(schema.documents.id, 'd_stem_0000000001'));

    await db.insert(schema.documents).values({
      id: 'd_stem_0000000005',
      spaceId: DEFAULT_SPACE_ID,
      path: 'dup/a.mdx',
      title: 'Recreated as MDX',
      description: '',
      content: '---\ntitle: Recreated\n---\n\nBody',
      frontmatter: { title: 'Recreated' },
      contentHash: 'hash_recreated',
      version: 1,
    });

    const allRows = await db.select().from(schema.documents);
    expect(allRows).toHaveLength(3);
  });

  it('enforces PGlite directory lock for another live PID, takes over same-PID stale container locks, cleans zombie locks, and releases on closeDb()', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'nextstian-pglite-lock-'));
    const lockPath = path.join(tempDir, PGLITE_LOCK_FILENAME);
    const livePeer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    try {
      expect(livePeer.pid).toBeTruthy();
      expect(livePeer.pid).not.toBe(process.pid);
      await closeDb();

      // 1. Live lock held by ANOTHER active process must block opening with a clear error message
      writeFileSync(
        lockPath,
        JSON.stringify({
          pid: livePeer.pid,
          instanceId: 'other-live-process-instance',
          createdAt: new Date().toISOString(),
        }),
        'utf8',
      );
      await expect(resetDbForTests({ dataDir: tempDir })).rejects.toThrow(/already locked.*DATABASE_URL/i);
      expect(existsSync(lockPath)).toBe(true);

      // 2. Stale lock with SAME process.pid but DIFFERENT instanceId (e.g. Docker PID=1 restart)
      //    must be safely taken over and rewritten with the current process instanceId
      writeFileSync(
        lockPath,
        JSON.stringify({
          pid: process.pid,
          instanceId: 'stale-previous-container-instance-uuid',
          createdAt: '2026-01-01T00:00:00.000Z',
        }),
        'utf8',
      );
      await resetDbForTests({ dataDir: tempDir });
      expect(existsSync(lockPath)).toBe(true);
      const takenOver = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        pid: number;
        instanceId: string;
      };
      expect(takenOver.pid).toBe(process.pid);
      expect(takenOver.instanceId).toBe(getDbProcessInstanceId());
      await closeDb();
      expect(existsSync(lockPath)).toBe(false);

      // 3. Dead / zombie PID lock file is automatically cleaned and replaced
      writeFileSync(
        lockPath,
        JSON.stringify({
          pid: 99999999,
          instanceId: 'dead-process-instance',
          createdAt: '2020-01-01T00:00:00.000Z',
        }),
        'utf8',
      );
      await resetDbForTests({ dataDir: tempDir });
      expect(existsSync(lockPath)).toBe(true);
      const written = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        pid: number;
        instanceId: string;
      };
      expect(written.pid).toBe(process.pid);
      expect(written.instanceId).toBe(getDbProcessInstanceId());

      // 4. closeDb() cleans up the lock file cleanly
      await closeDb();
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      livePeer.kill();
      await closeDb();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('serializes concurrent runMigrations() calls with pg_advisory_lock without errors', async () => {
    await resetDbForTests({ dataDir: 'memory://' });
    const target = getDbTarget();

    await Promise.all([
      runMigrations(target),
      runMigrations(target),
      runMigrations(target),
    ]);

    // Verify advisory lock was cleanly released after migrations completed
    if (target.driver === 'pglite') {
      const probe = await target.pglite!.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock($1::int, $2::int) AS acquired',
        [MIGRATION_ADVISORY_LOCK_KEY_1, MIGRATION_ADVISORY_LOCK_KEY_2],
      );
      expect(probe.rows[0]?.acquired).toBe(true);
      await target.pglite!.query('SELECT pg_advisory_unlock($1::int, $2::int)', [
        MIGRATION_ADVISORY_LOCK_KEY_1,
        MIGRATION_ADVISORY_LOCK_KEY_2,
      ]);
    } else {
      const [lockKey1, lockKey2] = getMigrationAdvisoryLockKeys(target.migrationsSchema);
      const client = await target.pool!.connect();
      try {
        const probe = await client.query<{ acquired: boolean }>(
          'SELECT pg_try_advisory_lock($1::int, $2::int) AS acquired',
          [lockKey1, lockKey2],
        );
        expect(probe.rows[0]?.acquired).toBe(true);
        await client.query('SELECT pg_advisory_unlock($1::int, $2::int)', [lockKey1, lockKey2]);
      } finally {
        client.release();
      }
    }
  });

  it('attaches an error listener to pg.Pool that prevents uncaught crashes and redacts credentials', async () => {
    const secretPassword = 'TopSecretPgPassword987!';
    const pool = createPgPool(`postgresql://nextstian:${secretPassword}@127.0.0.1:5432/nextstian`);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      expect(pool.listenerCount('error')).toBeGreaterThanOrEqual(1);
      const simulated = Object.assign(
        new Error(
          `Connection terminated unexpectedly for postgresql://nextstian:${secretPassword}@127.0.0.1:5432/nextstian`,
        ),
        { code: '57P01' },
      );

      expect(() => pool.emit('error', simulated)).not.toThrow();
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(logged).toContain('57P01');
      expect(logged).not.toContain(secretPassword);
      expect(sanitizeDbErrorMessage(`password=${secretPassword} host=db`)).not.toContain(secretPassword);
    } finally {
      errorSpy.mockRestore();
      await pool.end();
    }
  });
});

describe('v0.3 Wave 1: migration 0002, space_members backfill, space RBAC contracts & space slug validation', () => {
  it('smoothly upgrades a v0.2 database (0000+0001) to v0.3 (0002), backfilling space_members and defaulting api_keys.space_ids to ["space_main"]', async () => {
    const pglite = new PGlite('memory://');
    const drizzleDir = path.join(process.cwd(), 'drizzle');
    const execMigrationFile = async (fileName: string) => {
      const content = readFileSync(path.join(drizzleDir, fileName), 'utf8');
      for (const stmt of content.split('--> statement-breakpoint')) {
        const trimmed = stmt.trim();
        if (trimmed) await pglite.exec(trimmed);
      }
    };

    try {
      // 1. Apply v0.2 schema (0000 + 0001)
      await execMigrationFile('0000_sloppy_domino.sql');
      await execMigrationFile('0001_graceful_scourge.sql');

      // Seed existing v0.2 data: main space, owner/admin/member users, and a legacy v0.2 API key
      await pglite.exec(`
        INSERT INTO "spaces" ("id", "slug", "name", "description", "visibility", "version")
        VALUES ('space_main', 'main', 'Main', 'Default', 'public', 1);

        INSERT INTO "user" ("id", "name", "email", "email_verified", "role") VALUES
          ('u_v02_owner', 'Owner', 'owner@example.com', true, 'owner'),
          ('u_v02_admin', 'Admin', 'admin@example.com', true, 'admin'),
          ('u_v02_member', 'Member', 'member@example.com', true, 'member');

        INSERT INTO "api_keys" ("id", "user_id", "name", "key_prefix", "key_hash", "scopes", "path_prefixes")
        VALUES ('key_v02_legacy', 'u_v02_owner', 'Legacy Bot', 'sk_doc_leg1', 'hash_legacy_001', '["read","write"]'::jsonb, '[""]'::jsonb);
      `);

      // 2. Apply v0.3 migration (0002)
      await execMigrationFile('0002_silly_silver_sable.sql');

      // Verify spaces defaults
      const spaceRes = await pglite.query<{ allow_mcp_write: boolean; created_by: string | null }>(
        `SELECT "allow_mcp_write", "created_by" FROM "spaces" WHERE "id" = 'space_main'`,
      );
      expect(spaceRes.rows[0]).toEqual({ allow_mcp_write: true, created_by: null });

      // Verify legacy API key defaulted strictly to ["space_main"]
      const keyRes = await pglite.query<{ space_ids: string[] }>(
        `SELECT "space_ids" FROM "api_keys" WHERE "id" = 'key_v02_legacy'`,
      );
      expect(keyRes.rows[0]?.space_ids).toEqual(['space_main']);

      // Verify space_members backfill mapping: owner->owner, admin->admin, member->editor
      const membersRes = await pglite.query<{ user_id: string; role: string }>(
        `SELECT "user_id", "role" FROM "space_members" WHERE "space_id" = 'space_main' ORDER BY "user_id"`,
      );
      expect(membersRes.rows).toEqual([
        { user_id: 'u_v02_admin', role: 'admin' },
        { user_id: 'u_v02_member', role: 'editor' },
        { user_id: 'u_v02_owner', role: 'owner' },
      ]);

      // Verify backfill statement is idempotent and preserves customized roles
      await pglite.exec(
        `UPDATE "space_members" SET "role" = 'viewer' WHERE "space_id" = 'space_main' AND "user_id" = 'u_v02_member'`,
      );
      await pglite.exec(`
        INSERT INTO "space_members" ("space_id", "user_id", "role")
        SELECT s."id", u."id",
          CASE u."role" WHEN 'owner' THEN 'owner' WHEN 'admin' THEN 'admin' ELSE 'editor' END
        FROM "user" u
        INNER JOIN "spaces" s ON s."id" = 'space_main'
        ON CONFLICT ("space_id", "user_id") DO NOTHING;
      `);
      const afterIdempotent = await pglite.query<{ role: string }>(
        `SELECT "role" FROM "space_members" WHERE "space_id" = 'space_main' AND "user_id" = 'u_v02_member'`,
      );
      expect(afterIdempotent.rows[0]?.role).toBe('viewer');
    } finally {
      await pglite.close();
    }
  });

  it('idempotently syncs site owners into space_members during ensureDefaultSpace() without overwriting existing roles', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });

    await db.insert(schema.user).values([
      {
        id: 'u_seed_owner',
        name: 'Seed Owner',
        email: 'seed-owner@example.com',
        emailVerified: true,
        role: 'owner',
      },
      {
        id: 'u_seed_member',
        name: 'Seed Member',
        email: 'seed-member@example.com',
        emailVerified: true,
        role: 'member',
      },
    ]);

    await ensureDefaultSpace(db);
    await ensureDefaultSpace(db);

    const rows = await db
      .select()
      .from(schema.spaceMembers)
      .where(eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID));
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe('u_seed_owner');
    expect(rows[0].role).toBe('owner');

    // If a member row already exists on main, ensureDefaultSpace must NOT overwrite its role
    await db
      .update(schema.spaceMembers)
      .set({ role: 'admin' })
      .where(
        and(
          eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID),
          eq(schema.spaceMembers.userId, 'u_seed_owner'),
        ),
      );
    await ensureDefaultSpace(db);
    const [preserved] = await db
      .select()
      .from(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID),
          eq(schema.spaceMembers.userId, 'u_seed_owner'),
        ),
      );
    expect(preserved.role).toBe('admin');
  });

  it('enforces pure space RBAC contracts (effectiveSpaceRole, intersectSpaceKeyScopes, canRead/Write/Manage/Assign)', () => {
    expect(SPACE_ROLES).toEqual(['owner', 'admin', 'editor', 'viewer']);
    expect(isValidSpaceRole('owner')).toBe(true);
    expect(isValidSpaceRole('editor')).toBe(true);
    expect(isValidSpaceRole('member')).toBe(false);

    expect(spaceRoleScopes('viewer')).toEqual(['read']);
    expect(spaceRoleScopes('editor')).toEqual(['read', 'write', 'tree', 'delete']);
    expect(spaceRoleScopes('admin')).toEqual(['read', 'write', 'tree', 'delete', 'admin']);
    expect(spaceRoleScopes('owner')).toEqual(['read', 'write', 'tree', 'delete', 'admin']);

    // Site owner always resolves to space 'owner'; site admin/member do NOT bypass private space membership
    expect(effectiveSpaceRole('owner', null)).toBe('owner');
    expect(effectiveSpaceRole('owner', 'viewer')).toBe('owner');
    expect(effectiveSpaceRole('admin', null)).toBeNull();
    expect(effectiveSpaceRole('admin', 'editor')).toBe('editor');
    expect(effectiveSpaceRole('member', null)).toBeNull();
    expect(effectiveSpaceRole('member', 'admin')).toBe('admin');

    const siteOwner = createUserPrincipal({
      id: 'u_o',
      email: 'o@example.com',
      name: 'Owner',
      role: 'owner',
    });
    const siteAdmin = createUserPrincipal({
      id: 'u_a',
      email: 'a@example.com',
      name: 'Admin',
      role: 'admin',
    });
    const siteMember = createUserPrincipal({
      id: 'u_m',
      email: 'm@example.com',
      name: 'Member',
      role: 'member',
    });

    const publicSpace = { id: 'space_main', visibility: 'public' as const, allowMcpWrite: true };
    const internalSpace = { id: 'space_int', visibility: 'internal' as const, allowMcpWrite: true };
    const privateSpace = { id: 'space_priv', visibility: 'private' as const, allowMcpWrite: false };

    // Read checks
    expect(canReadSpaceWithRole(ANONYMOUS_PRINCIPAL, publicSpace, null)).toBe(true);
    expect(canReadSpaceWithRole(ANONYMOUS_PRINCIPAL, internalSpace, null)).toBe(false);
    expect(canReadSpaceWithRole(ANONYMOUS_PRINCIPAL, privateSpace, null)).toBe(false);

    expect(canReadSpaceWithRole(siteMember, internalSpace, null)).toBe(true);
    expect(canReadSpaceWithRole(siteMember, privateSpace, null)).toBe(false);
    expect(canReadSpaceWithRole(siteAdmin, privateSpace, null)).toBe(false);
    expect(canReadSpaceWithRole(siteAdmin, privateSpace, 'viewer')).toBe(true);
    expect(canReadSpaceWithRole(siteOwner, privateSpace, null)).toBe(true);

    // Default API key spaceIds = ['space_main'] cannot touch newly created spaces
    const defaultKey = createApiKeyPrincipal({
      keyId: 'k_default',
      keyName: 'Legacy Key',
      userId: siteOwner.userId,
      userRole: 'owner',
      scopes: ['admin'],
      pathPrefixes: [''],
    });
    expect(defaultKey.spaceIds).toEqual(['space_main']);
    expect(canReadSpaceWithRole(defaultKey, publicSpace, 'owner')).toBe(true);
    expect(canReadSpaceWithRole(defaultKey, privateSpace, null)).toBe(false);
    expect(intersectSpaceKeyScopes(defaultKey, privateSpace, 'owner', false)).toEqual([]);

    // API key explicitly scoped to privateSpace with allowMcpWrite=false
    const adminScopedKey = createApiKeyPrincipal({
      keyId: 'k_scoped',
      keyName: 'Scoped Key',
      userId: siteAdmin.userId,
      userRole: 'admin',
      scopes: ['admin'],
      pathPrefixes: [''],
      spaceIds: ['space_main', 'space_int', 'space_priv'],
    });

    // Non-member creator on privateSpace -> []
    expect(intersectSpaceKeyScopes(adminScopedKey, privateSpace, null, false)).toEqual([]);
    expect(canReadSpaceWithRole(adminScopedKey, privateSpace, null)).toBe(false);

    // Non-member creator on internalSpace -> read only
    expect(intersectSpaceKeyScopes(adminScopedKey, internalSpace, null, false)).toEqual(['read']);
    expect(canReadSpaceWithRole(adminScopedKey, internalSpace, null)).toBe(true);
    expect(canWriteSpaceWithRole(adminScopedKey, internalSpace, 'write', null, false)).toBe(false);

    // Editor/owner creator on privateSpace (allowMcpWrite=false):
    // allow_mcp_write=false strips all non-read scopes for API keys regardless of viaMcp (MCP AND REST)!
    expect(intersectSpaceKeyScopes(adminScopedKey, privateSpace, 'editor', false)).toEqual(['read']);
    expect(intersectSpaceKeyScopes(adminScopedKey, privateSpace, 'owner', false)).toEqual(['read']);
    expect(intersectSpaceKeyScopes(adminScopedKey, privateSpace, 'owner', true)).toEqual(['read']);
    expect(canWriteSpaceWithRole(adminScopedKey, privateSpace, 'write', 'owner', true)).toBe(false);
    expect(canWriteSpaceWithRole(adminScopedKey, privateSpace, 'admin', 'owner', true)).toBe(false);
    expect(canWriteSpaceWithRole(adminScopedKey, privateSpace, 'write', 'editor', false)).toBe(false);
    expect(canWriteSpaceWithRole(adminScopedKey, privateSpace, 'admin', 'editor', false)).toBe(false);

    // When allowMcpWrite=true, editor creator on private space still grants write/tree/delete to API key
    const privateWritableSpace = { id: 'space_priv', visibility: 'private' as const, allowMcpWrite: true };
    expect(intersectSpaceKeyScopes(adminScopedKey, privateWritableSpace, 'editor', false)).toEqual([
      'read',
      'write',
      'tree',
      'delete',
    ]);
    expect(canWriteSpaceWithRole(adminScopedKey, privateWritableSpace, 'write', 'editor', false)).toBe(true);
    expect(canWriteSpaceWithRole(adminScopedKey, privateWritableSpace, 'admin', 'editor', false)).toBe(false);

    // User write checks
    expect(canWriteSpaceWithRole(ANONYMOUS_PRINCIPAL, publicSpace, 'write', null)).toBe(false);
    expect(canWriteSpaceWithRole(siteMember, publicSpace, 'write', null)).toBe(false);
    expect(canWriteSpaceWithRole(siteMember, publicSpace, 'write', 'viewer')).toBe(false);
    expect(canWriteSpaceWithRole(siteMember, publicSpace, 'write', 'editor')).toBe(true);
    expect(canWriteSpaceWithRole(siteMember, publicSpace, 'admin', 'editor')).toBe(false);
    expect(canWriteSpaceWithRole(siteMember, publicSpace, 'admin', 'admin')).toBe(true);
    expect(canWriteSpaceWithRole(siteOwner, privateSpace, 'admin', null, false)).toBe(true);

    // Governance & role assignment checks
    expect(canManageSpace(siteOwner, null)).toBe(true);
    expect(canManageSpace(siteAdmin, null)).toBe(false);
    expect(canManageSpace(siteAdmin, 'editor')).toBe(false);
    expect(canManageSpace(siteMember, 'admin')).toBe(true);
    expect(canManageSpace(siteMember, 'owner')).toBe(true);
    expect(canManageSpace(defaultKey, 'owner')).toBe(false);
    expect(canManageSpace(ANONYMOUS_PRINCIPAL, null)).toBe(false);

    expect(canAssignSpaceRole('owner', null, 'owner')).toBe(true);
    expect(canAssignSpaceRole('owner', null, 'admin')).toBe(true);
    expect(canAssignSpaceRole('member', 'owner', 'admin')).toBe(true);
    expect(canAssignSpaceRole('member', 'admin', 'editor')).toBe(true);
    expect(canAssignSpaceRole('member', 'admin', 'viewer')).toBe(true);
    expect(canAssignSpaceRole('member', 'admin', 'admin')).toBe(false);
    expect(canAssignSpaceRole('member', 'admin', 'owner')).toBe(false);
    expect(canAssignSpaceRole('admin', null, 'viewer')).toBe(false);
    expect(canAssignSpaceRole('member', 'editor', 'viewer')).toBe(false);
  });

  it('validates space slugs strictly against SPACE_SLUG_REGEX and RESERVED_SPACE_SLUGS', () => {
    expect(SPACE_SLUG_REGEX.test('engineering-wiki')).toBe(true);
    expect(validateSpaceSlug('main')).toBe('main');
    expect(validateSpaceSlug('engineering-wiki')).toBe('engineering-wiki');
    expect(validateSpaceSlug('a')).toBe('a');
    expect(validateSpaceSlug(`a${'0'.repeat(62)}`)).toBe(`a${'0'.repeat(62)}`);

    const invalidInputs = [
      '',
      ' ',
      'Main',
      'ENG-WIKI',
      'eng\0wiki',
      '-leading-hyphen',
      'eng_wiki',
      'eng.wiki',
      'eng/wiki',
      'a'.repeat(64),
    ];
    for (const bad of invalidInputs) {
      expect(() => validateSpaceSlug(bad)).toThrow();
    }

    for (const reserved of RESERVED_SPACE_SLUGS) {
      expect(() => validateSpaceSlug(reserved)).toThrow();
    }
    expect(RESERVED_SPACE_SLUGS.has('spaces')).toBe(true);
    expect(RESERVED_SPACE_SLUGS.has('llms.txt')).toBe(true);
    expect(RESERVED_SPACE_SLUGS.has('admin')).toBe(true);
  });
});

describe('v0.4 Wave 1: migration 0003, api_keys.write_mode & proposals/assets/asset_upload_tokens schema', () => {
  it('smoothly upgrades a v0.3 DB (0000+0001+0002) to v0.4 (0003), defaulting api_keys.write_mode to direct', async () => {
    const pglite = new PGlite('memory://');
    const drizzleDir = path.join(process.cwd(), 'drizzle');
    const execMigrationFile = async (fileName: string) => {
      const content = readFileSync(path.join(drizzleDir, fileName), 'utf8');
      for (const stmt of content.split('--> statement-breakpoint')) {
        const trimmed = stmt.trim();
        if (trimmed) await pglite.exec(trimmed);
      }
    };

    try {
      await execMigrationFile('0000_sloppy_domino.sql');
      await execMigrationFile('0001_graceful_scourge.sql');
      await execMigrationFile('0002_silly_silver_sable.sql');

      await pglite.exec(`
        INSERT INTO "spaces" ("id", "slug", "name", "description", "visibility", "version")
        VALUES ('space_main', 'main', 'Main', 'Default', 'public', 1);

        INSERT INTO "user" ("id", "name", "email", "email_verified", "role")
        VALUES ('u_v03_owner', 'Owner', 'owner@example.com', true, 'owner');

        INSERT INTO "api_keys" ("id", "user_id", "name", "key_prefix", "key_hash", "scopes", "path_prefixes", "space_ids")
        VALUES ('key_v03_legacy', 'u_v03_owner', 'Legacy Key', 'sk_doc_v03a', 'hash_v03_001', '["read","write"]'::jsonb, '["space:space_main:"]'::jsonb, '["space_main"]'::jsonb);
      `);

      await execMigrationFile('0003_bitter_sinister_six.sql');

      const keyRes = await pglite.query<{ write_mode: string }>(
        `SELECT "write_mode" FROM "api_keys" WHERE "id" = 'key_v03_legacy'`,
      );
      expect(keyRes.rows[0]?.write_mode).toBe('direct');

      // Verify proposals, assets, and asset_upload_tokens tables & defaults
      await pglite.exec(`
        INSERT INTO "proposals" ("id", "space_id", "path", "action", "proposed_content", "author_key_id", "author_name")
        VALUES ('prop_001', 'space_main', 'guides/intro.mdx', 'create', '---\ntitle: Intro\n---\n', 'key_v03_legacy', 'Legacy Key');

        INSERT INTO "assets" ("id", "space_id", "filename", "mime_type", "size_bytes", "sha256", "storage_key", "uploaded_by_type", "uploaded_by_id", "uploaded_by_name")
        VALUES ('ast_001', 'space_main', 'diagram.png', 'image/png', 1024, 'abc123', 'space_main/ast_001.png', 'user', 'u_v03_owner', 'Owner');

        INSERT INTO "asset_upload_tokens" ("id", "token_hash", "space_id", "asset_id", "filename", "principal_type", "principal_id", "principal_name", "expires_at")
        VALUES ('aut_001', 'tok_hash_001', 'space_main', 'ast_002', 'photo.webp', 'api_key', 'key_v03_legacy', 'Legacy Key', now() + interval '5 minutes');
      `);

      const propRow = await pglite.query<{ status: string; title: string; summary: string }>(
        `SELECT "status", "title", "summary" FROM "proposals" WHERE "id" = 'prop_001'`,
      );
      expect(propRow.rows[0]).toEqual({ status: 'pending', title: '', summary: '' });

      const tokRow = await pglite.query<{ max_bytes: number; used_at: string | null }>(
        `SELECT "max_bytes", "used_at" FROM "asset_upload_tokens" WHERE "id" = 'aut_001'`,
      );
      expect(tokRow.rows[0]).toEqual({ max_bytes: 10485760, used_at: null });

      // Duplicate token_hash must fail with unique violation
      await expect(
        pglite.exec(`
          INSERT INTO "asset_upload_tokens" ("id", "token_hash", "space_id", "asset_id", "filename", "principal_type", "principal_id", "principal_name", "expires_at")
          VALUES ('aut_002', 'tok_hash_001', 'space_main', 'ast_003', 'dup.png', 'user', 'u_v03_owner', 'Owner', now() + interval '5 minutes');
        `),
      ).rejects.toThrow();
    } finally {
      await pglite.close();
    }
  });

  it('runs migration 0003 cleanly in directory-backed PGlite and enforces FK cascades & set-null semantics', async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), 'nextstian-v04-m0003-'));
    try {
      const db = await resetDbForTests({ dataDir: tempDir });

      await db.insert(schema.user).values([
        {
          id: 'u_author',
          name: 'Author User',
          email: 'author@example.com',
          emailVerified: true,
          role: 'owner',
        },
        {
          id: 'u_reviewer',
          name: 'Reviewer User',
          email: 'reviewer@example.com',
          emailVerified: true,
          role: 'admin',
        },
      ]);

      await db.insert(schema.spaces).values({
        id: 'space_lab',
        slug: 'lab',
        name: 'Lab Space',
        visibility: 'private',
      });

      await db.insert(schema.documents).values({
        id: 'doc_lab_1',
        spaceId: 'space_lab',
        path: 'notes.mdx',
        title: 'Notes',
        content: '---\ntitle: Notes\n---\n\nInitial',
        frontmatter: { title: 'Notes' },
        contentHash: 'h_lab_1',
        version: 1,
      });

      await db.insert(schema.apiKeys).values({
        id: 'key_propose_1',
        userId: 'u_author',
        name: 'Propose Bot',
        keyPrefix: 'sk_doc_prp1',
        keyHash: 'hash_propose_001',
        scopes: ['read', 'write'],
        pathPrefixes: ['space:space_lab:'],
        spaceIds: ['space_lab'],
        writeMode: 'propose',
      });

      const [insertedKey] = await db
        .select()
        .from(schema.apiKeys)
        .where(eq(schema.apiKeys.id, 'key_propose_1'));
      expect(insertedKey.writeMode).toBe('propose');

      await db.insert(schema.proposals).values({
        id: 'prop_lab_1',
        spaceId: 'space_lab',
        documentId: 'doc_lab_1',
        path: 'notes.mdx',
        title: 'Notes',
        action: 'replace',
        baseVersion: 1,
        proposedContent: '---\ntitle: Notes\n---\n\nUpdated',
        summary: 'Update notes',
        authorKeyId: 'key_propose_1',
        authorName: 'Propose Bot',
        reviewerId: 'u_reviewer',
        reviewerName: 'Reviewer User',
      });

      await db.insert(schema.assets).values({
        id: 'ast_lab_1',
        spaceId: 'space_lab',
        filename: 'arch.png',
        mimeType: 'image/png',
        sizeBytes: 2048,
        sha256: 'deadbeef',
        storageKey: 'space_lab/ast_lab_1.png',
        uploadedByType: 'user',
        uploadedById: 'u_author',
        uploadedByName: 'Author User',
      });

      await db.insert(schema.assetUploadTokens).values({
        id: 'aut_lab_1',
        tokenHash: 'hash_aut_lab_1',
        spaceId: 'space_lab',
        assetId: 'ast_lab_2',
        filename: 'chart.webp',
        principalType: 'api_key',
        principalId: 'key_propose_1',
        principalName: 'Propose Bot',
        creatorUserId: 'u_author',
        expiresAt: new Date(Date.now() + 300_000),
      });

      // Reopen the directory-backed PGlite to confirm migration 0003 is idempotent and data persists
      await closeDb();
      const dbReopened = await resetDbForTests({ dataDir: tempDir });

      // Deleting document, api_key, and reviewer sets proposal FKs to NULL without deleting the proposal
      await dbReopened.delete(schema.documents).where(eq(schema.documents.id, 'doc_lab_1'));
      await dbReopened.delete(schema.apiKeys).where(eq(schema.apiKeys.id, 'key_propose_1'));
      await dbReopened.delete(schema.user).where(eq(schema.user.id, 'u_reviewer'));

      const [propAfterNulls] = await dbReopened
        .select()
        .from(schema.proposals)
        .where(eq(schema.proposals.id, 'prop_lab_1'));
      expect(propAfterNulls).toBeDefined();
      expect(propAfterNulls.documentId).toBeNull();
      expect(propAfterNulls.authorKeyId).toBeNull();
      expect(propAfterNulls.reviewerId).toBeNull();
      expect(propAfterNulls.authorName).toBe('Propose Bot');

      // Deleting the space cascades to proposals, assets, and asset_upload_tokens
      await dbReopened.delete(schema.spaces).where(eq(schema.spaces.id, 'space_lab'));

      expect(
        await dbReopened.select().from(schema.proposals).where(eq(schema.proposals.spaceId, 'space_lab')),
      ).toHaveLength(0);
      expect(
        await dbReopened.select().from(schema.assets).where(eq(schema.assets.spaceId, 'space_lab')),
      ).toHaveLength(0);
      expect(
        await dbReopened
          .select()
          .from(schema.assetUploadTokens)
          .where(eq(schema.assetUploadTokens.spaceId, 'space_lab')),
      ).toHaveLength(0);
    } finally {
      await closeDb();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('exports v0.4 writeMode & proposal type guards and defaults ApiKeyPrincipal.writeMode to direct', () => {
    expect(API_KEY_WRITE_MODES).toEqual(['direct', 'propose']);
    expect(isValidApiKeyWriteMode('direct')).toBe(true);
    expect(isValidApiKeyWriteMode('propose')).toBe(true);
    expect(isValidApiKeyWriteMode('readonly')).toBe(false);

    expect(PROPOSAL_ACTIONS).toEqual(['create', 'patch_section', 'replace', 'update_frontmatter']);
    expect(isValidProposalAction('patch_section')).toBe(true);
    expect(isValidProposalAction('delete')).toBe(false);

    expect(PROPOSAL_STATUSES).toEqual(['pending', 'approved', 'rejected', 'stale']);
    expect(isValidProposalStatus('stale')).toBe(true);
    expect(isValidProposalStatus('merged')).toBe(false);

    const defaultPrincipal = createApiKeyPrincipal({
      keyId: 'k_1',
      keyName: 'Default Key',
      userId: 'u_1',
      userRole: 'owner',
      scopes: ['read', 'write'],
      pathPrefixes: [''],
    });
    expect(defaultPrincipal.writeMode).toBe('direct');

    const proposePrincipal = createApiKeyPrincipal({
      keyId: 'k_2',
      keyName: 'Propose Key',
      userId: 'u_1',
      userRole: 'owner',
      scopes: ['read', 'write'],
      pathPrefixes: [''],
      writeMode: 'propose',
    });
    expect(proposePrincipal.writeMode).toBe('propose');
  });
});

describe('v0.5 Wave 1: migration 0004 (webhooks & webhook_deliveries), WEBHOOK_EVENTS & PG19 dual-engine test isolation', () => {
  it('smoothly upgrades a v0.4 DB (0000..0003) to v0.5 (0004) and enforces webhooks FK cascades & set-null semantics', async () => {
    const pglite = new PGlite('memory://');
    const drizzleDir = path.join(process.cwd(), 'drizzle');
    const execMigrationFile = async (fileName: string) => {
      const content = readFileSync(path.join(drizzleDir, fileName), 'utf8');
      for (const stmt of content.split('--> statement-breakpoint')) {
        const trimmed = stmt.trim();
        if (trimmed) await pglite.exec(trimmed);
      }
    };

    try {
      await execMigrationFile('0000_sloppy_domino.sql');
      await execMigrationFile('0001_graceful_scourge.sql');
      await execMigrationFile('0002_silly_silver_sable.sql');
      await execMigrationFile('0003_bitter_sinister_six.sql');

      await pglite.exec(`
        INSERT INTO "spaces" ("id", "slug", "name", "description", "visibility", "version")
        VALUES ('space_main', 'main', 'Main', 'Default', 'public', 1),
               ('space_wh', 'wh-lab', 'Webhook Lab', 'Lab', 'private', 1);

        INSERT INTO "user" ("id", "name", "email", "email_verified", "role")
        VALUES ('u_wh_owner', 'Webhook Owner', 'wh-owner@example.com', true, 'owner');
      `);

      await execMigrationFile('0004_legal_nuke.sql');

      await pglite.exec(`
        INSERT INTO "webhooks" ("id", "space_id", "name", "url", "secret", "created_by")
        VALUES ('wh_001', 'space_wh', 'Deploy Hook', 'https://hooks.example.com/nextstian', 'whsec_test_secret_1234', 'u_wh_owner');

        INSERT INTO "webhook_deliveries" ("id", "webhook_id", "space_id", "event", "request_id", "status_code", "ok", "duration_ms")
        VALUES ('whd_001', 'wh_001', 'space_wh', 'doc.updated', 'req_abc123', 200, true, 42);
      `);

      const whRow = await pglite.query<{ events: string[]; enabled: boolean; created_by: string | null }>(
        `SELECT "events", "enabled", "created_by" FROM "webhooks" WHERE "id" = 'wh_001'`,
      );
      expect(whRow.rows[0]).toEqual({ events: [], enabled: true, created_by: 'u_wh_owner' });

      const delRow = await pglite.query<{ status_code: number; ok: boolean; duration_ms: number; error: string | null }>(
        `SELECT "status_code", "ok", "duration_ms", "error" FROM "webhook_deliveries" WHERE "id" = 'whd_001'`,
      );
      expect(delRow.rows[0]).toEqual({ status_code: 200, ok: true, duration_ms: 42, error: null });

      // Deleting the creator user sets webhooks.created_by to NULL without deleting the webhook
      await pglite.exec(`DELETE FROM "user" WHERE "id" = 'u_wh_owner'`);
      const whAfterUserDel = await pglite.query<{ created_by: string | null }>(
        `SELECT "created_by" FROM "webhooks" WHERE "id" = 'wh_001'`,
      );
      expect(whAfterUserDel.rows[0]?.created_by).toBeNull();

      // Deleting the webhook cascades to webhook_deliveries
      await pglite.exec(`DELETE FROM "webhooks" WHERE "id" = 'wh_001'`);
      const delAfterWhDel = await pglite.query<{ id: string }>(
        `SELECT "id" FROM "webhook_deliveries" WHERE "webhook_id" = 'wh_001'`,
      );
      expect(delAfterWhDel.rows).toHaveLength(0);

      // Re-insert and verify space deletion cascades to both webhooks and webhook_deliveries
      await pglite.exec(`
        INSERT INTO "webhooks" ("id", "space_id", "name", "url", "secret", "events")
        VALUES ('wh_002', 'space_wh', 'Space Cascade Hook', 'https://hooks.example.com/cascade', 'whsec_test_2', '["doc.created","proposal.approved"]'::jsonb);

        INSERT INTO "webhook_deliveries" ("id", "webhook_id", "space_id", "event", "request_id", "status_code", "ok", "duration_ms", "error")
        VALUES ('whd_002', 'wh_002', 'space_wh', 'proposal.approved', 'req_def456', null, false, 1500, 'timeout');
      `);
      await pglite.exec(`DELETE FROM "spaces" WHERE "id" = 'space_wh'`);
      expect((await pglite.query(`SELECT "id" FROM "webhooks" WHERE "space_id" = 'space_wh'`)).rows).toHaveLength(0);
      expect(
        (await pglite.query(`SELECT "id" FROM "webhook_deliveries" WHERE "space_id" = 'space_wh'`)).rows,
      ).toHaveLength(0);
    } finally {
      await pglite.close();
    }
  });

  it('exports WEBHOOK_EVENTS and isValidWebhookEvent type guard', () => {
    expect(WEBHOOK_EVENTS).toEqual([
      'doc.created',
      'doc.updated',
      'doc.deleted',
      'doc.restored',
      'proposal.created',
      'proposal.approved',
      'proposal.rejected',
    ]);
    for (const evt of WEBHOOK_EVENTS) {
      expect(isValidWebhookEvent(evt)).toBe(true);
    }
    expect(isValidWebhookEvent('space.deleted')).toBe(false);
    expect(isValidWebhookEvent('')).toBe(false);
    expect(isValidWebhookEvent(null)).toBe(false);
    expect(isValidWebhookEvent(42)).toBe(false);
  });

  it('derives schema-scoped advisory lock keys and respects forcePglite / disk dataDir even when DATABASE_URL is set', async () => {
    expect(getMigrationAdvisoryLockKeys()).toEqual([
      MIGRATION_ADVISORY_LOCK_KEY_1,
      MIGRATION_ADVISORY_LOCK_KEY_2,
    ]);
    const kA = getMigrationAdvisoryLockKeys('test_w1_abc123');
    const kB = getMigrationAdvisoryLockKeys('test_w2_def456');
    expect(kA[0]).toBe(MIGRATION_ADVISORY_LOCK_KEY_1);
    expect(kA[1]).not.toBe(MIGRATION_ADVISORY_LOCK_KEY_2);
    expect(kA[1]).not.toBe(kB[1]);
    expect(getMigrationAdvisoryLockKeys('test_w1_abc123')).toEqual(kA);

    const prevUrl = process.env.DATABASE_URL;
    const tempDir = mkdtempSync(path.join(tmpdir(), 'nextstian-force-pglite-'));
    try {
      // Even with a bogus DATABASE_URL present, forcePglite and disk dataDir must stay on PGlite without connecting
      process.env.DATABASE_URL = 'postgresql://invalid:invalid@127.0.0.1:1/unreachable';

      await resetDbForTests({ forcePglite: true });
      expect(getDbDriver()).toBe('pglite');

      await resetDbForTests({ dataDir: tempDir });
      expect(getDbDriver()).toBe('pglite');
      await closeDb();
    } finally {
      await closeDb();
      rmSync(tempDir, { recursive: true, force: true });
      if (prevUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevUrl;
    }

    // When a real DATABASE_URL is configured (e.g. CI verify-postgres19), verify isolated PG schema reuse & fast reset
    if (process.env.DATABASE_URL?.trim()) {
      const db1 = await resetDbForTests();
      expect(getDbDriver()).toBe('postgres');
      const t1 = getDbTarget();
      expect(t1.pgSchema).toMatch(/^test_w/);
      expect(t1.pgSchema).not.toBe('public');
      expect(t1.migrationsSchema).toBe(t1.pgSchema);

      const curSchema = await db1.execute<{ current_schema: string }>(sql`SELECT current_schema() AS current_schema`);
      expect(curSchema.rows[0]?.current_schema).toBe(t1.pgSchema);

      await db1.insert(schema.webhooks).values({
        id: 'wh_pg_iso_1',
        spaceId: DEFAULT_SPACE_ID,
        name: 'PG Isolation Check',
        url: 'https://hooks.example.com/iso',
        secret: 'whsec_iso',
        events: ['doc.created'],
      });
      expect(await db1.select().from(schema.webhooks)).toHaveLength(1);

      // Fast-path second reset reuses the exact same isolated schema and truncates all tables cleanly
      const db2 = await resetDbForTests();
      expect(getDbTarget().pgSchema).toBe(t1.pgSchema);
      expect(await db2.select().from(schema.webhooks)).toHaveLength(0);
      expect(await db2.select().from(schema.spaces)).toHaveLength(1);

      await closeDb();
    }
  });
});
