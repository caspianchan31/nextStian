import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ANONYMOUS_PRINCIPAL,
  canReadSpace,
  canWriteSpace,
  createApiKeyPrincipal,
  createUserPrincipal,
  hasScope,
  intersectScopes,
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
  spaceDocUrl,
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
  it('runs migrations in memory, verifies PostgreSQL version, and seeds main space idempotently', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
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
    const probe = await target.pglite!.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock($1::int, $2::int) AS acquired',
      [MIGRATION_ADVISORY_LOCK_KEY_1, MIGRATION_ADVISORY_LOCK_KEY_2],
    );
    expect(probe.rows[0]?.acquired).toBe(true);
    await target.pglite!.query('SELECT pg_advisory_unlock($1::int, $2::int)', [
      MIGRATION_ADVISORY_LOCK_KEY_1,
      MIGRATION_ADVISORY_LOCK_KEY_2,
    ]);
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
