import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  DEFAULT_SPACE_ID,
  DEFAULT_SPACE_SLUG,
  ensureDefaultSpace,
  getDbDriver,
  hasAnyDocuments,
  resetDbForTests,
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
