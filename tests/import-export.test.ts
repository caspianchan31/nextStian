import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  ANONYMOUS_PRINCIPAL,
  createApiKeyPrincipal,
  createUserPrincipal,
} from '@/lib/auth/types';
import {
  closeDb,
  DEFAULT_SPACE_ID,
  DEFAULT_SPACE_SLUG,
  hasAnyDocuments,
  resetDbForTests,
  schema,
} from '@/lib/db';
import {
  registerStarterDocsBootstrap,
  seedStarterDocsIfEmpty,
} from '@/lib/docs/bootstrap';
import {
  exportToDirectory,
  exportToZip,
  importFromDirectory,
  importFromZip,
} from '@/lib/docs/import-export';
import { docsDir } from '@/lib/docs/paths';
import { DocsError } from '@/lib/errors';

const ownerPrincipal = createUserPrincipal({
  id: 'u_owner',
  email: 'owner@example.com',
  name: 'Owner',
  role: 'owner',
});

const memberPrincipal = createUserPrincipal({
  id: 'u_member',
  email: 'member@example.com',
  name: 'Member',
  role: 'member',
});

const originalSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

afterEach(() => {
  if (originalSkipSeed === undefined) {
    delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  } else {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = originalSkipSeed;
  }
});

afterAll(async () => {
  await closeDb();
});

async function snapshotSpace(spaceId: string = DEFAULT_SPACE_ID) {
  const db = await resetDbOrGet();
  const docs = await db
    .select({
      path: schema.documents.path,
      title: schema.documents.title,
      description: schema.documents.description,
      content: schema.documents.content,
      frontmatter: schema.documents.frontmatter,
      contentHash: schema.documents.contentHash,
    })
    .from(schema.documents)
    .where(and(eq(schema.documents.spaceId, spaceId), isNull(schema.documents.deletedAt)))
    .orderBy(asc(schema.documents.path));

  const metas = await db
    .select({
      folder: schema.folderMeta.folder,
      meta: schema.folderMeta.meta,
    })
    .from(schema.folderMeta)
    .where(eq(schema.folderMeta.spaceId, spaceId))
    .orderBy(asc(schema.folderMeta.folder));

  return { docs, metas };
}

async function resetDbOrGet() {
  const { getDb } = await import('@/lib/db');
  return getDb();
}

describe('import/export engine — directory & ZIP roundtrip', () => {
  it('roundtrips real content/docs through DB -> directory export -> fresh DB re-import identically', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db1 = await resetDbForTests({ dataDir: 'memory://' });

    const import1 = await importFromDirectory(docsDir(), {
      spaceSlug: DEFAULT_SPACE_SLUG,
      mode: 'merge',
      actor: ownerPrincipal.actor,
    });

    expect(import1.errors).toEqual([]);
    expect(import1.importedDocs).toBe(5);
    expect(import1.skippedDocs).toBe(0);
    expect(import1.importedMeta).toBe(4);

    // Verify revisions and space_stats were updated atomically.
    const revisions = await db1
      .select()
      .from(schema.revisions)
      .where(eq(schema.revisions.spaceId, DEFAULT_SPACE_ID));
    expect(revisions).toHaveLength(5);
    expect(revisions.every((rev) => rev.action === 'import')).toBe(true);
    expect(revisions.every((rev) => rev.actorName === 'Owner')).toBe(true);

    const statsRows = await db1
      .select()
      .from(schema.spaceStats)
      .where(eq(schema.spaceStats.spaceId, DEFAULT_SPACE_ID));
    expect(statsRows).toHaveLength(1);
    expect(statsRows[0].docCount).toBe(5);
    expect(statsRows[0].revisionCount).toBe(5);
    expect(statsRows[0].version).toBe(2);
    expect(statsRows[0].contentSignature).toMatch(/^[0-9a-f]{16}$/);

    const snapshotBefore = await snapshotSpace();

    const tempExportDir = mkdtempSync(path.join(tmpdir(), 'nextstian-export-dir-'));
    try {
      const exported = await exportToDirectory(ownerPrincipal, tempExportDir, DEFAULT_SPACE_SLUG);
      expect(exported).toEqual({ exportedDocs: 5, exportedMeta: 4 });

      // Reset DB completely and re-import from the exported directory.
      await resetDbForTests({ dataDir: 'memory://' });
      const import2 = await importFromDirectory(tempExportDir, {
        spaceSlug: DEFAULT_SPACE_SLUG,
        mode: 'merge',
      });
      expect(import2.errors).toEqual([]);
      expect(import2.importedDocs).toBe(5);
      expect(import2.importedMeta).toBe(4);

      const snapshotAfter = await snapshotSpace();
      expect(snapshotAfter).toEqual(snapshotBefore);
    } finally {
      rmSync(tempExportDir, { recursive: true, force: true });
    }
  });

  it('roundtrips content/docs identically through exportToZip -> importFromZip', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    await resetDbForTests({ dataDir: 'memory://' });

    const first = await importFromDirectory(docsDir());
    expect(first.errors).toEqual([]);
    const snapshotBefore = await snapshotSpace();

    const zipBytes = await exportToZip(ownerPrincipal, DEFAULT_SPACE_SLUG);
    expect(zipBytes.byteLength).toBeGreaterThan(100);

    // Verify deterministic sorted ZIP entries.
    const entries = Object.keys(unzipSync(zipBytes));
    expect(entries).toEqual([...entries].sort((a, b) => a.localeCompare(b)));
    expect(entries).toContain('index.mdx');
    expect(entries).toContain('meta.json');
    expect(entries).toContain('mcp/overview.mdx');
    expect(entries).toContain('mcp/meta.json');

    await resetDbForTests({ dataDir: 'memory://' });
    const reimported = await importFromZip(zipBytes, {
      spaceSlug: DEFAULT_SPACE_SLUG,
      mode: 'merge',
    });

    expect(reimported.errors).toEqual([]);
    expect(reimported.importedDocs).toBe(5);
    expect(reimported.importedMeta).toBe(4);

    const snapshotAfter = await snapshotSpace();
    expect(snapshotAfter).toEqual(snapshotBefore);
  });

  it('unwraps docs/ and content/docs/ ZIP wrappers, ignores __MACOSX/.DS_Store, and preserves single-folder spaces', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    await resetDbForTests({ dataDir: 'memory://' });

    const wrappedZip = zipSync({
      '__MACOSX/docs/._index.mdx': strToU8('junk'),
      'docs/.DS_Store': strToU8('junk'),
      'docs/index.mdx': strToU8('---\ntitle: Home\ndescription: Welcome\n---\n\nHello'),
      'docs/meta.json': strToU8(JSON.stringify({ title: 'Docs', pages: ['index'] })),
    });

    const res1 = await importFromZip(wrappedZip);
    expect(res1.errors).toEqual([]);
    expect(res1.importedDocs).toBe(1);
    expect(res1.importedMeta).toBe(1);

    const snap1 = await snapshotSpace();
    expect(snap1.docs.map((d) => d.path)).toEqual(['index.mdx']);
    expect(snap1.metas.map((m) => m.folder)).toEqual(['']);

    // Single-folder space roundtrip must NOT strip the real folder name.
    await resetDbForTests({ dataDir: 'memory://' });
    const singleFolderZip = zipSync({
      'mcp/overview.mdx': strToU8('---\ntitle: MCP\n---\n\nMCP body'),
      'mcp/meta.json': strToU8(JSON.stringify({ title: 'MCP', pages: ['overview'] })),
    });
    const res2 = await importFromZip(singleFolderZip);
    expect(res2.errors).toEqual([]);

    const exportedSingle = await exportToZip(ownerPrincipal);
    await resetDbForTests({ dataDir: 'memory://' });
    const res3 = await importFromZip(exportedSingle);
    expect(res3.errors).toEqual([]);

    const snap3 = await snapshotSpace();
    expect(snap3.docs.map((d) => d.path)).toEqual(['mcp/overview.mdx']);
    expect(snap3.metas.map((m) => m.folder)).toEqual(['mcp']);
  });

  it('supports skip-existing, merge, and replace import modes accurately', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    const initialZip = zipSync({
      'index.mdx': strToU8('---\ntitle: V1\n---\n\nOriginal'),
      'old.mdx': strToU8('---\ntitle: Old\n---\n\nOld doc'),
      'meta.json': strToU8(JSON.stringify({ title: 'Root', pages: ['index', 'old'] })),
    });
    await importFromZip(initialZip, { mode: 'merge' });

    // skip-existing leaves existing docs untouched and adds new ones.
    const skipZip = zipSync({
      'index.mdx': strToU8('---\ntitle: ShouldNotOverwrite\n---\n\nIgnored'),
      'new.mdx': strToU8('---\ntitle: New\n---\n\nAdded'),
    });
    const skipRes = await importFromZip(skipZip, { mode: 'skip-existing' });
    expect(skipRes).toEqual({
      spaceSlug: 'main',
      importedDocs: 1,
      skippedDocs: 1,
      importedMeta: 0,
      errors: [],
    });

    const [indexAfterSkip] = await db
      .select()
      .from(schema.documents)
      .where(and(eq(schema.documents.path, 'index.mdx'), isNull(schema.documents.deletedAt)));
    expect(indexAfterSkip.title).toBe('V1');
    expect(indexAfterSkip.version).toBe(1);

    // merge updates existing doc version and keeps untouched docs.
    const mergeZip = zipSync({
      'index.mdx': strToU8('---\ntitle: V2\n---\n\nUpdated'),
    });
    const mergeRes = await importFromZip(mergeZip, { mode: 'merge' });
    expect(mergeRes.importedDocs).toBe(1);

    const [indexAfterMerge] = await db
      .select()
      .from(schema.documents)
      .where(and(eq(schema.documents.path, 'index.mdx'), isNull(schema.documents.deletedAt)));
    expect(indexAfterMerge.title).toBe('V2');
    expect(indexAfterMerge.version).toBe(2);

    // replace soft-deletes omitted docs (old.mdx, new.mdx) and upserts included docs.
    const replaceZip = zipSync({
      'index.mdx': strToU8('---\ntitle: V3\n---\n\nReplaced'),
      'meta.json': strToU8(JSON.stringify({ title: 'Clean', pages: ['index'] })),
    });
    const replaceRes = await importFromZip(replaceZip, { mode: 'replace' });
    expect(replaceRes.errors).toEqual([]);
    expect(replaceRes.importedDocs).toBe(1);

    const liveDocs = await db
      .select()
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, DEFAULT_SPACE_ID), isNull(schema.documents.deletedAt)));
    expect(liveDocs.map((d) => d.path)).toEqual(['index.mdx']);
    expect(liveDocs[0].version).toBe(3);

    const deletedDocs = await db
      .select()
      .from(schema.documents)
      .where(eq(schema.documents.spaceId, DEFAULT_SPACE_ID));
    const softDeleted = deletedDocs.filter((d) => d.deletedAt !== null);
    expect(softDeleted.map((d) => d.path).sort()).toEqual(['new.mdx', 'old.mdx']);
  });

  it('throws DocsError(not_found) when target space does not exist', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    await resetDbForTests({ dataDir: 'memory://' });

    const validZip = zipSync({
      'index.mdx': strToU8('---\ntitle: Hi\n---\n\nBody'),
    });

    await expect(
      importFromZip(validZip, { spaceSlug: 'nonexistent' }),
    ).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    });
  });
});

describe('security — Zip-Slip & MDX whitelist protection', () => {
  it.each([
    ['parent traversal', '../evil.mdx'],
    ['absolute POSIX path', '/etc/passwd.mdx'],
    ['nested traversal escape', 'a/../../escape.mdx'],
    ['Windows backslash traversal', 'dir\\..\\bad.mdx'],
    ['Windows drive path', 'C:/evil.mdx'],
  ])('strictly rejects Zip-Slip attack (%s: %s) with zero DB writes', async (_label, maliciousPath) => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    const evilZip = zipSync({
      'good.mdx': strToU8('---\ntitle: Good\n---\n\nSafe'),
      [maliciousPath]: strToU8('---\ntitle: Evil\n---\n\nPwned'),
    });

    let caught: unknown;
    try {
      await importFromZip(evilZip);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(DocsError);
    expect((caught as DocsError).code).toBe('bad_request');
    expect((caught as DocsError).status).toBe(400);
    expect(await hasAnyDocuments(db, DEFAULT_SPACE_ID)).toBe(false);
  });

  it('intercepts malicious MDX (<script> and {process.env}) via validate.ts with zero DB writes', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    const badMdxZip = zipSync({
      'safe.mdx': strToU8('---\ntitle: Safe Doc\n---\n\nNormal paragraph.'),
      'xss.mdx': strToU8('---\ntitle: XSS\n---\n\n<script>alert(1)</script>'),
      'expr.mdx': strToU8('---\ntitle: Expr\n---\n\nLeak: {process.env.SECRET}'),
    });

    const result = await importFromZip(badMdxZip);
    expect(result.importedDocs).toBe(0);
    expect(result.importedMeta).toBe(0);
    expect(result.errors.length).toBeGreaterThanOrEqual(2);
    expect(result.errors.some((e) => e.path === 'xss.mdx')).toBe(true);
    expect(result.errors.some((e) => e.path === 'expr.mdx')).toBe(true);

    // Atomic rejection: even safe.mdx must not be committed when batch has violations.
    expect(await hasAnyDocuments(db, DEFAULT_SPACE_ID)).toBe(false);
  });

  it('rejects malformed meta.json without mutating DB', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    const badMetaZip = zipSync({
      'index.mdx': strToU8('---\ntitle: Home\n---\n\nHello'),
      'meta.json': strToU8('[1, 2, 3]'),
    });

    const result = await importFromZip(badMetaZip);
    expect(result.importedDocs).toBe(0);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].path).toBe('meta.json');
    expect(await hasAnyDocuments(db, DEFAULT_SPACE_ID)).toBe(false);
  });
});

describe('bootstrap — empty-DB starter docs seeding', () => {
  it('seeds starter docs once on empty DB, is idempotent on repeat calls, and honors NEXTSTIAN_SKIP_STARTER_SEED=1', async () => {
    // 1. Skipped when NEXTSTIAN_SKIP_STARTER_SEED=1
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const dbSkipped = await resetDbForTests({ dataDir: 'memory://' });
    const skippedRes = await seedStarterDocsIfEmpty(dbSkipped);
    expect(skippedRes).toBeNull();
    expect(await hasAnyDocuments(dbSkipped, DEFAULT_SPACE_ID)).toBe(false);

    // 2. First call on empty DB seeds all 5 starter docs
    delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
    const firstSeed = await seedStarterDocsIfEmpty(dbSkipped);
    expect(firstSeed).not.toBeNull();
    expect(firstSeed?.importedDocs).toBe(5);
    expect(firstSeed?.importedMeta).toBe(4);
    expect(await hasAnyDocuments(dbSkipped, DEFAULT_SPACE_ID)).toBe(true);

    // Modify one doc to confirm subsequent calls never overwrite user content
    await dbSkipped
      .update(schema.documents)
      .set({ title: 'User Customized Title' })
      .where(eq(schema.documents.path, 'index.mdx'));

    // 3. Second call is a no-op
    const secondSeed = await seedStarterDocsIfEmpty(dbSkipped);
    expect(secondSeed).toBeNull();

    const [indexDoc] = await dbSkipped
      .select()
      .from(schema.documents)
      .where(eq(schema.documents.path, 'index.mdx'));
    expect(indexDoc.title).toBe('User Customized Title');

    // 4. Registered post-seed hook runs seamlessly inside ensureDbReady() without deadlocking
    registerStarterDocsBootstrap();
    const dbAuto = await resetDbForTests({ dataDir: 'memory://' });
    expect(await hasAnyDocuments(dbAuto, DEFAULT_SPACE_ID)).toBe(true);
    const autoDocs = await dbAuto
      .select()
      .from(schema.documents)
      .where(eq(schema.documents.spaceId, DEFAULT_SPACE_ID));
    expect(autoDocs).toHaveLength(5);
  });
});

describe('permissions — space visibility & prefix filtering on export', () => {
  it('denies anonymous and non-admin member export of private space, while allowing owner/admin and scoped prefixes', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    await db.insert(schema.spaces).values([
      {
        id: 'space_secret',
        slug: 'secret',
        name: 'Secret',
        description: 'Private docs',
        visibility: 'private',
        version: 1,
      },
      {
        id: 'space_internal',
        slug: 'internal',
        name: 'Internal',
        description: 'Team docs',
        visibility: 'internal',
        version: 1,
      },
    ]);

    const secretZip = zipSync({
      'index.mdx': strToU8('---\ntitle: Top Secret\n---\n\nClassified'),
      'mcp/plan.mdx': strToU8('---\ntitle: Plan\n---\n\nInternal plan'),
    });
    await importFromZip(secretZip, { spaceSlug: 'secret' });
    await importFromZip(secretZip, { spaceSlug: 'internal' });

    // Anonymous cannot export private or internal spaces (404, no existence leak).
    await expect(exportToZip(ANONYMOUS_PRINCIPAL, 'secret')).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    });
    await expect(exportToZip(ANONYMOUS_PRINCIPAL, 'internal')).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    });

    // Regular member cannot export private space, but can read internal space.
    await expect(exportToZip(memberPrincipal, 'secret')).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    });
    const internalZip = await exportToZip(memberPrincipal, 'internal');
    expect(Object.keys(unzipSync(internalZip))).toEqual(['index.mdx', 'mcp/plan.mdx']);

    // Owner can export private space.
    const ownerZip = await exportToZip(ownerPrincipal, 'secret');
    const ownerEntries = unzipSync(ownerZip);
    expect(Object.keys(ownerEntries)).toEqual(['index.mdx', 'mcp/plan.mdx']);
    expect(strFromU8(ownerEntries['index.mdx'])).toContain('Classified');

    // Scoped API key on admin user only sees documents matching its pathPrefixes.
    const scopedKey = createApiKeyPrincipal({
      keyId: 'key_scoped',
      keyName: 'MCP Scoped',
      userId: ownerPrincipal.userId,
      userRole: 'owner',
      scopes: ['read'],
      pathPrefixes: ['secret/mcp'],
    });
    const scopedZip = await exportToZip(scopedKey, 'secret');
    expect(Object.keys(unzipSync(scopedZip))).toEqual(['mcp/plan.mdx']);
  });
});

describe('security — Zip Bomb limits', () => {
  it('rejects ZIP archives with an oversized single file before DB mutation', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    // > 2 MiB highly compressible payload (tiny compressed ZIP, huge uncompressed file)
    const oversizedPayload = `---\ntitle: Bomb\n---\n\n${'A'.repeat(2 * 1024 * 1024 + 1024)}`;
    const bombZip = zipSync({ 'bomb.mdx': strToU8(oversizedPayload) }, { level: 9 });
    expect(bombZip.byteLength).toBeLessThan(100 * 1024);

    await expect(importFromZip(bombZip)).rejects.toMatchObject({
      code: 'bad_request',
      status: 400,
    });
    expect(await hasAnyDocuments(db, DEFAULT_SPACE_ID)).toBe(false);
  });
});
