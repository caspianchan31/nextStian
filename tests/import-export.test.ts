import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { POST as adminImportPost } from '@/app/api/admin/import/route';
import * as principalMod from '@/lib/auth/principal';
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
import { updatePageAccess } from '@/lib/docs/page-permissions';
import * as docsService from '@/lib/docs/service';
import { DocsError } from '@/lib/errors';
import { parseImportArgs, runDocsImportCli } from '@/scripts/docs-import';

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

function countStarterFilesOnDisk(rootDir: string): { docs: number; meta: number } {
  let docs = 0;
  let meta = 0;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        if (entry.name === 'meta.json') {
          meta += 1;
        } else if (entry.name.endsWith('.mdx') || entry.name.endsWith('.md')) {
          docs += 1;
        }
      }
    }
  };
  walk(rootDir);
  return { docs, meta };
}

describe('import/export engine — directory & ZIP roundtrip', () => {
  it('roundtrips real content/docs through DB -> directory export -> fresh DB re-import identically', async () => {
    const starterCounts = countStarterFilesOnDisk(docsDir());
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db1 = await resetDbForTests({ dataDir: 'memory://' });

    const import1 = await importFromDirectory(docsDir(), {
      spaceSlug: DEFAULT_SPACE_SLUG,
      mode: 'merge',
      actor: ownerPrincipal.actor,
    });

    expect(import1.errors).toEqual([]);
    expect(import1.importedDocs).toBe(starterCounts.docs);
    expect(import1.skippedDocs).toBe(0);
    expect(import1.importedMeta).toBe(starterCounts.meta);

    // Verify revisions and space_stats were updated atomically.
    const revisions = await db1
      .select()
      .from(schema.revisions)
      .where(eq(schema.revisions.spaceId, DEFAULT_SPACE_ID));
    expect(revisions).toHaveLength(starterCounts.docs);
    expect(revisions.every((rev) => rev.action === 'import')).toBe(true);
    expect(revisions.every((rev) => rev.actorName === 'Owner')).toBe(true);

    const statsRows = await db1
      .select()
      .from(schema.spaceStats)
      .where(eq(schema.spaceStats.spaceId, DEFAULT_SPACE_ID));
    expect(statsRows).toHaveLength(1);
    expect(statsRows[0].docCount).toBe(starterCounts.docs);
    expect(statsRows[0].revisionCount).toBe(starterCounts.docs);
    expect(statsRows[0].version).toBe(2);
    expect(statsRows[0].contentSignature).toMatch(/^[0-9a-f]{16}$/);

    const snapshotBefore = await snapshotSpace();

    const tempExportDir = mkdtempSync(path.join(tmpdir(), 'nextstian-export-dir-'));
    try {
      const exported = await exportToDirectory(ownerPrincipal, tempExportDir, DEFAULT_SPACE_SLUG);
      expect(exported).toEqual({
        exportedDocs: starterCounts.docs,
        exportedMeta: starterCounts.meta,
      });

      // Reset DB completely and re-import from the exported directory.
      await resetDbForTests({ dataDir: 'memory://' });
      const import2 = await importFromDirectory(tempExportDir, {
        spaceSlug: DEFAULT_SPACE_SLUG,
        mode: 'merge',
      });
      expect(import2.errors).toEqual([]);
      expect(import2.importedDocs).toBe(starterCounts.docs);
      expect(import2.importedMeta).toBe(starterCounts.meta);

      const snapshotAfter = await snapshotSpace();
      expect(snapshotAfter).toEqual(snapshotBefore);
    } finally {
      rmSync(tempExportDir, { recursive: true, force: true });
    }
  });

  it('roundtrips content/docs identically through exportToZip -> importFromZip', async () => {
    const starterCounts = countStarterFilesOnDisk(docsDir());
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
    expect(reimported.importedDocs).toBe(starterCounts.docs);
    expect(reimported.importedMeta).toBe(starterCounts.meta);

    const snapshotAfter = await snapshotSpace();
    expect(snapshotAfter).toEqual(snapshotBefore);
  });

  it('edits and ZIP-roundtrips legacy unpaired $$ without swallowing the next heading', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    await resetDbForTests({ dataDir: 'memory://' });
    const legacyContent = [
      '---',
      'title: Legacy math',
      '---',
      '',
      'A literal marker follows.',
      '',
      '$$',
      '',
      '## Following heading',
      '',
      'The heading must remain visible.',
      '',
      '$$',
      'x + y',
      '$$',
    ].join('\n');

    const imported = await importFromZip(
      zipSync({ 'legacy.mdx': strToU8(legacyContent) }),
      { mode: 'merge', actor: ownerPrincipal.actor },
    );
    expect(imported.errors).toEqual([]);
    expect(imported.importedDocs).toBe(1);

    const edited = await docsService.replaceDoc(ownerPrincipal, {
      path: 'legacy.mdx',
      content: legacyContent.replace('The heading must remain visible.', 'Edited legacy text.'),
      expectedVersion: 1,
    });
    expect(edited.version).toBe(2);
    const editedSnapshot = await snapshotSpace();
    expect(editedSnapshot.docs[0].content).toContain('## Following heading');
    expect(editedSnapshot.docs[0].content).toContain('Edited legacy text.');

    const zipBytes = await exportToZip(ownerPrincipal, DEFAULT_SPACE_SLUG);
    await resetDbForTests({ dataDir: 'memory://' });
    const reimported = await importFromZip(zipBytes, { mode: 'merge' });
    expect(reimported.errors).toEqual([]);
    expect(reimported.importedDocs).toBe(1);
    const roundtripped = await snapshotSpace();
    expect(roundtripped.docs[0].content).toBe(editedSnapshot.docs[0].content);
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
      'meta.json': strToU8(JSON.stringify({ title: 'Ignored', pages: ['index', 'old', 'new'] })),
      'notes.txt': strToU8('not a page'),
    });
    const skipRes = await importFromZip(skipZip, { mode: 'skip-existing' });
    expect(skipRes).toEqual({
      spaceSlug: 'main',
      importedDocs: 1,
      skippedDocs: 1,
      importedMeta: 0,
      skippedFiles: [
        { path: 'notes.txt', reason: 'unsupported_type' },
        { path: 'index.mdx', reason: 'exists' },
        { path: 'meta.json', reason: 'exists' },
      ],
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

    // replace without confirmReplace: true must be rejected without mutating DB.
    const replaceZip = zipSync({
      'index.mdx': strToU8('---\ntitle: V3\n---\n\nReplaced'),
      'meta.json': strToU8(JSON.stringify({ title: 'Clean', pages: ['index'] })),
    });
    await expect(importFromZip(replaceZip, { mode: 'replace' })).rejects.toMatchObject({
      code: 'bad_request',
      status: 400,
    });

    // replace with confirmReplace: true soft-deletes omitted docs (old.mdx, new.mdx) and upserts included docs.
    const replaceRes = await importFromZip(replaceZip, { mode: 'replace', confirmReplace: true });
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

    for (const badPayload of [
      '[1, 2, 3]',
      JSON.stringify({ pages: [123] }),
      JSON.stringify({ pages: 5 }),
      JSON.stringify({ pages: ['[x](javascript:alert(1))'] }),
      JSON.stringify({ pages: ['../escape'] }),
      JSON.stringify({ title: 'Ok', unknownField: true }),
    ]) {
      const badMetaZip = zipSync({
        'index.mdx': strToU8('---\ntitle: Home\n---\n\nHello'),
        'meta.json': strToU8(badPayload),
      });

      const result = await importFromZip(badMetaZip);
      expect(result.importedDocs).toBe(0);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0].path).toBe('meta.json');
      expect(await hasAnyDocuments(db, DEFAULT_SPACE_ID)).toBe(false);
    }
  });

  it('rejects documents and meta.json containing raw or YAML-escaped NUL bytes', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    const rawNulZip = zipSync({
      'raw-nul.mdx': strToU8('---\ntitle: Bad\n---\n\nHello\0World'),
    });
    const rawRes = await importFromZip(rawNulZip);
    expect(rawRes.importedDocs).toBe(0);
    expect(rawRes.errors).toHaveLength(1);
    expect(await hasAnyDocuments(db, DEFAULT_SPACE_ID)).toBe(false);

    // YAML double-quoted "\0" escapes into a NUL character only after YAML parsing.
    const yamlNulZip = zipSync({
      'yaml-nul.mdx': strToU8('---\ntitle: "a\\0b"\n---\n\nBody text'),
    });
    const yamlRes = await importFromZip(yamlNulZip);
    expect(yamlRes.importedDocs).toBe(0);
    expect(yamlRes.errors).toHaveLength(1);
    expect(await hasAnyDocuments(db, DEFAULT_SPACE_ID)).toBe(false);

    const metaNulZip = zipSync({
      'index.mdx': strToU8('---\ntitle: Home\n---\n\nHello'),
      'meta.json': strToU8('{"title":"a\\u0000b"}'),
    });
    const metaRes = await importFromZip(metaNulZip);
    expect(metaRes.importedDocs).toBe(0);
    expect(metaRes.errors).toHaveLength(1);
    expect(await hasAnyDocuments(db, DEFAULT_SPACE_ID)).toBe(false);
  });

  it('rejects same-stem conflicts within a ZIP and against existing DB documents', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    // 1. Intra-ZIP stem collision (dup/a.md + dup/a.mdx)
    const intraZip = zipSync({
      'dup/a.md': strToU8('---\ntitle: A MD\n---\n\nMD'),
      'dup/a.mdx': strToU8('---\ntitle: A MDX\n---\n\nMDX'),
    });
    const intraRes = await importFromZip(intraZip);
    expect(intraRes.importedDocs).toBe(0);
    expect(intraRes.errors.length).toBeGreaterThanOrEqual(1);
    expect(intraRes.errors.some((e) => e.message.toLowerCase().includes('stem'))).toBe(true);
    expect(await hasAnyDocuments(db, DEFAULT_SPACE_ID)).toBe(false);

    // 2. DB-level stem collision (DB has twin/page.mdx, import tries to merge/skip-existing twin/page.md)
    const seedZip = zipSync({
      'twin/page.mdx': strToU8('---\ntitle: Twin MDX\n---\n\nOriginal'),
    });
    const seedRes = await importFromZip(seedZip);
    expect(seedRes.importedDocs).toBe(1);

    const collideZip = zipSync({
      'twin/page.md': strToU8('---\ntitle: Twin MD\n---\n\nCollision'),
      'other.mdx': strToU8('---\ntitle: Other\n---\n\nShould rollback'),
    });
    await expect(importFromZip(collideZip, { mode: 'merge' })).rejects.toMatchObject({
      code: 'already_exists',
      status: 409,
    });
    await expect(importFromZip(collideZip, { mode: 'skip-existing' })).rejects.toMatchObject({
      code: 'already_exists',
      status: 409,
    });

    const liveDocs = await db
      .select()
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, DEFAULT_SPACE_ID), isNull(schema.documents.deletedAt)));
    expect(liveDocs.map((d) => d.path)).toEqual(['twin/page.mdx']);
  });

  it('refuses replace mode on empty or image-only ZIPs without touching existing docs or folder_meta', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    const seedZip = zipSync({
      'index.mdx': strToU8('---\ntitle: Keep Me\n---\n\nSafe'),
      'meta.json': strToU8(JSON.stringify({ title: 'Root', pages: ['index'] })),
    });
    await importFromZip(seedZip);

    // Image-only ZIP (0 valid docs)
    const imageOnlyZip = zipSync({
      'picture.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    });
    await expect(
      importFromZip(imageOnlyZip, { mode: 'replace', confirmReplace: true }),
    ).rejects.toMatchObject({
      code: 'bad_request',
      status: 400,
    });

    // Completely empty ZIP
    const emptyZip = zipSync({});
    await expect(
      importFromZip(emptyZip, { mode: 'replace', confirmReplace: true }),
    ).rejects.toMatchObject({
      code: 'bad_request',
      status: 400,
    });

    // Existing documents and folder_meta must remain completely intact.
    const snap = await snapshotSpace();
    expect(snap.docs.map((d) => d.path)).toEqual(['index.mdx']);
    expect(snap.metas).toEqual([{ folder: '', meta: { title: 'Root', pages: ['index'] } }]);
  });

  it('appends newly imported documents into existing explicit folder_meta pages without duplicates', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    const baseZip = zipSync({
      'a.mdx': strToU8('---\ntitle: Page A\n---\n\nA'),
      'meta.json': strToU8(JSON.stringify({ title: 'Root', pages: ['a'] })),
    });
    await importFromZip(baseZip);

    // Import b.mdx and sub/c.mdx without a root meta.json.
    const addZip = zipSync({
      'b.mdx': strToU8('---\ntitle: Page B\n---\n\nB'),
      'sub/c.mdx': strToU8('---\ntitle: Page C\n---\n\nC'),
    });
    const addRes = await importFromZip(addZip, { mode: 'merge' });
    expect(addRes.errors).toEqual([]);
    expect(addRes.importedDocs).toBe(2);

    const [rootMeta1] = await db
      .select()
      .from(schema.folderMeta)
      .where(and(eq(schema.folderMeta.spaceId, DEFAULT_SPACE_ID), eq(schema.folderMeta.folder, '')));
    expect(rootMeta1.meta.pages).toEqual(['a', 'b', 'sub']);

    // Re-importing b.mdx must not duplicate 'b' in pages.
    await importFromZip(
      zipSync({ 'b.mdx': strToU8('---\ntitle: Page B v2\n---\n\nB updated') }),
      { mode: 'merge' },
    );
    const [rootMeta2] = await db
      .select()
      .from(schema.folderMeta)
      .where(and(eq(schema.folderMeta.spaceId, DEFAULT_SPACE_ID), eq(schema.folderMeta.folder, '')));
    expect(rootMeta2.meta.pages).toEqual(['a', 'b', 'sub']);
  });
});

describe('bootstrap — empty-DB starter docs seeding', () => {
  it('seeds starter docs once on empty DB, is idempotent on repeat calls, and honors NEXTSTIAN_SKIP_STARTER_SEED=1', async () => {
    const expectedStarterCounts = countStarterFilesOnDisk(docsDir());
    expect(expectedStarterCounts.docs).toBeGreaterThan(0);
    expect(expectedStarterCounts.meta).toBeGreaterThan(0);

    // 1. Skipped when NEXTSTIAN_SKIP_STARTER_SEED=1
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const dbSkipped = await resetDbForTests({ dataDir: 'memory://' });
    const skippedRes = await seedStarterDocsIfEmpty(dbSkipped);
    expect(skippedRes).toBeNull();
    expect(await hasAnyDocuments(dbSkipped, DEFAULT_SPACE_ID)).toBe(false);

    // 2. First call on empty DB seeds all starter docs from content/docs
    delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
    const firstSeed = await seedStarterDocsIfEmpty(dbSkipped);
    expect(firstSeed).not.toBeNull();
    expect(firstSeed?.importedDocs).toBe(expectedStarterCounts.docs);
    expect(firstSeed?.importedMeta).toBe(expectedStarterCounts.meta);
    expect(await hasAnyDocuments(dbSkipped, DEFAULT_SPACE_ID)).toBe(true);

    // Modify one doc to confirm subsequent calls never overwrite user content
    await dbSkipped
      .update(schema.documents)
      .set({ title: 'User Customized Title' })
      .where(eq(schema.documents.path, 'index.mdx'));

    // 3. Second call is a no-op and spaces.seededAt is set
    const [spaceAfterSeed] = await dbSkipped
      .select()
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    expect(spaceAfterSeed.seededAt).not.toBeNull();

    const secondSeed = await seedStarterDocsIfEmpty(dbSkipped);
    expect(secondSeed).toBeNull();

    const [indexDoc] = await dbSkipped
      .select()
      .from(schema.documents)
      .where(eq(schema.documents.path, 'index.mdx'));
    expect(indexDoc.title).toBe('User Customized Title');

    // 4. Deleting ALL documents must NEVER cause starter docs to be re-imported because spaces.seededAt is set
    await dbSkipped.delete(schema.documents).where(eq(schema.documents.spaceId, DEFAULT_SPACE_ID));
    expect(await hasAnyDocuments(dbSkipped, DEFAULT_SPACE_ID)).toBe(false);
    const afterDeleteSeed = await seedStarterDocsIfEmpty(dbSkipped);
    expect(afterDeleteSeed).toBeNull();
    expect(await hasAnyDocuments(dbSkipped, DEFAULT_SPACE_ID)).toBe(false);

    // 5. If a fresh space already has manually imported docs, seedStarterDocsIfEmpty stamps seededAt
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const dbManual = await resetDbForTests({ dataDir: 'memory://' });
    await importFromZip(zipSync({ 'custom.mdx': strToU8('---\ntitle: Custom\n---\n\nMine') }));
    delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
    expect(await seedStarterDocsIfEmpty(dbManual)).toBeNull();
    const [manualSpace] = await dbManual
      .select()
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    expect(manualSpace.seededAt).not.toBeNull();
    await dbManual.delete(schema.documents).where(eq(schema.documents.spaceId, DEFAULT_SPACE_ID));
    expect(await seedStarterDocsIfEmpty(dbManual)).toBeNull();
    expect(await hasAnyDocuments(dbManual, DEFAULT_SPACE_ID)).toBe(false);

    // 6. Registered post-seed hook runs seamlessly inside ensureDbReady() without deadlocking
    registerStarterDocsBootstrap();
    const dbAuto = await resetDbForTests({ dataDir: 'memory://' });
    expect(await hasAnyDocuments(dbAuto, DEFAULT_SPACE_ID)).toBe(true);
    const autoDocs = await dbAuto
      .select()
      .from(schema.documents)
      .where(eq(schema.documents.spaceId, DEFAULT_SPACE_ID));
    expect(autoDocs).toHaveLength(expectedStarterCounts.docs);
  }, 60_000);
});

describe('permissions — space visibility & prefix filtering on export', () => {
  it('excludes descendants hidden by a restricted parent from export', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });
    const zip = zipSync({
      'parent.mdx': strToU8('---\ntitle: Parent\n---\n\nParent'),
    });
    await importFromZip(zip, { spaceSlug: DEFAULT_SPACE_SLUG });

    const [parent] = await db
      .select()
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, DEFAULT_SPACE_ID), eq(schema.documents.path, 'parent.mdx')))
      .limit(1);
    const [space] = await db
      .select()
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID))
      .limit(1);
    expect(parent).toBeTruthy();
    expect(space).toBeTruthy();
    await docsService.createDoc(ownerPrincipal, {
      space: DEFAULT_SPACE_SLUG,
      path: 'parent/child.mdx',
      parentId: parent!.id,
      title: 'Child',
      content: '---\ntitle: Child\n---\n\nChild',
    });

    await updatePageAccess(
      db,
      ownerPrincipal,
      space!,
      'owner',
      {
        id: parent!.id,
        spaceId: DEFAULT_SPACE_ID,
        accessMode: 'inherit',
        path: parent!.path,
      },
      { accessMode: 'restricted', grants: [] },
    );

    const memberEntries = unzipSync(await exportToZip(memberPrincipal, DEFAULT_SPACE_SLUG));
    expect(Object.keys(memberEntries)).not.toContain('parent.mdx');
    expect(Object.keys(memberEntries)).not.toContain('parent/child.mdx');

    const ownerEntries = unzipSync(await exportToZip(ownerPrincipal, DEFAULT_SPACE_SLUG));
    expect(Object.keys(ownerEntries)).toContain('parent.mdx');
    expect(Object.keys(ownerEntries)).toContain('parent/child.mdx');
  }, 60_000);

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

    // Default main-only API key cannot access private secret space (404, no existence leak).
    const defaultMainOnlyKey = createApiKeyPrincipal({
      keyId: 'key_main_only',
      keyName: 'Main Only',
      userId: ownerPrincipal.userId,
      userRole: 'owner',
      scopes: ['read'],
      pathPrefixes: [''],
    });
    await expect(exportToZip(defaultMainOnlyKey, 'secret')).rejects.toMatchObject({
      code: 'not_found',
      status: 404,
    });

    // Scoped API key explicitly authorized for `space_secret` only sees documents matching its bound pathPrefixes.
    const scopedKey = createApiKeyPrincipal({
      keyId: 'key_scoped',
      keyName: 'MCP Scoped',
      userId: ownerPrincipal.userId,
      userRole: 'owner',
      scopes: ['read'],
      pathPrefixes: ['space:space_secret:mcp'],
      spaceIds: ['space_secret'],
    });
    const scopedZip = await exportToZip(scopedKey, 'secret');
    expect(Object.keys(unzipSync(scopedZip))).toEqual(['mcp/plan.mdx']);

    // Single-space key with legacy bare prefix `mcp` also matches `mcp/plan.mdx` inside `space_secret`
    const legacySingleSpaceKey = createApiKeyPrincipal({
      keyId: 'key_scoped_legacy',
      keyName: 'Legacy Single Space',
      userId: ownerPrincipal.userId,
      userRole: 'owner',
      scopes: ['read'],
      pathPrefixes: ['mcp'],
      spaceIds: ['space_secret'],
    });
    const legacyScopedZip = await exportToZip(legacySingleSpaceKey, 'secret');
    expect(Object.keys(unzipSync(legacyScopedZip))).toEqual(['mcp/plan.mdx']);

    // Multi-space key with bound prefix `space:space_secret:` NEVER leaks docs from `space_main`
    await importFromZip(
      zipSync({ 'secret/leaked.mdx': strToU8('---\ntitle: Main Secret Folder\n---\n\nMain doc') }),
      { spaceSlug: 'main' },
    );
    const boundOnlySecretKey = createApiKeyPrincipal({
      keyId: 'key_bound_only_secret',
      keyName: 'Bound Secret Only',
      userId: ownerPrincipal.userId,
      userRole: 'owner',
      scopes: ['read'],
      pathPrefixes: ['space:space_secret:'],
      spaceIds: [DEFAULT_SPACE_ID, 'space_secret'],
    });
    const mainExport = await exportToZip(boundOnlySecretKey, 'main');
    expect(Object.keys(unzipSync(mainExport))).toEqual([]);
  }, 60_000);
});

/**
 * Builds a raw ZIP archive where `entryCount` Central Directory headers all point to the
 * exact same stored Local File Header at offset 0 (optionally forging `uncompressedSize = 0`).
 */
function buildOverlappingStoredBombZip(options: {
  payloadBytes: number;
  entryCount: number;
  forgeUncompressedZero: boolean;
}): Uint8Array {
  const { payloadBytes, entryCount, forgeUncompressedZero } = options;
  const localName = strToU8('b0.mdx');
  const payload = new Uint8Array(payloadBytes);
  payload.fill(0x41); // 'A'

  const lfhSize = 30 + localName.length;
  const cdOffset = lfhSize + payload.length;

  const cdChunks: Uint8Array[] = [];
  let cdSize = 0;
  for (let i = 0; i < entryCount; i += 1) {
    const nameBytes = strToU8(`b${i}.mdx`);
    const cd = new Uint8Array(46 + nameBytes.length);
    const cdView = new DataView(cd.buffer);
    cdView.setUint32(0, 0x02014b50, true); // Central directory signature
    cdView.setUint16(4, 20, true); // Version made by
    cdView.setUint16(6, 20, true); // Version needed
    cdView.setUint16(8, 0, true); // Flags
    cdView.setUint16(10, 0, true); // Compression method = 0 (stored)
    cdView.setUint32(20, payloadBytes, true); // Compressed size
    cdView.setUint32(24, forgeUncompressedZero ? 0 : payloadBytes, true); // Uncompressed size
    cdView.setUint16(28, nameBytes.length, true); // File name length
    cdView.setUint32(42, 0, true); // Local header offset = 0 (ALL entries overlap!)
    cd.set(nameBytes, 46);
    cdChunks.push(cd);
    cdSize += cd.length;
  }

  const totalLen = cdOffset + cdSize + 22;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);

  // Local File Header at offset 0
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(8, 0, true); // Compression = stored
  view.setUint32(18, payloadBytes, true);
  view.setUint32(22, forgeUncompressedZero ? 0 : payloadBytes, true);
  view.setUint16(26, localName.length, true);
  out.set(localName, 30);
  out.set(payload, lfhSize);

  let cursor = cdOffset;
  for (const chunk of cdChunks) {
    out.set(chunk, cursor);
    cursor += chunk.length;
  }

  // EOCD at cursor
  view.setUint32(cursor, 0x06054b50, true);
  view.setUint16(cursor + 8, entryCount, true);
  view.setUint16(cursor + 10, entryCount, true);
  view.setUint32(cursor + 12, cdSize, true);
  view.setUint32(cursor + 16, cdOffset, true);

  return out;
}

describe('security — Zip Bomb limits', () => {
  it('rejects ZIP archives with an oversized single file before DB mutation', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    // > 2 MiB highly compressible payload (tiny compressed ZIP, huge uncompressed file)
    const oversizedPayload = `---\ntitle: Bomb\n---\n\n${'A'.repeat(2 * 1024 * 1024 + 1024)}`;
    const bombZip = zipSync({ 'bomb.mdx': strToU8(oversizedPayload) }, { level: 6 });
    expect(bombZip.byteLength).toBeLessThan(100 * 1024);

    await expect(importFromZip(bombZip)).rejects.toMatchObject({
      code: 'bad_request',
      status: 400,
    });
    expect(await hasAnyDocuments(db, DEFAULT_SPACE_ID)).toBe(false);
  }, 60_000);

  it('immediately rejects forged originalSize=0 and overlapping stored-block Zip Bombs in prescan without decompressing', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    // Variant A: 150 CD entries pointing to the same 5 MiB stored block with forged originalSize = 0
    const forgedZeroBomb = buildOverlappingStoredBombZip({
      payloadBytes: 5 * 1024 * 1024,
      entryCount: 150,
      forgeUncompressedZero: true,
    });
    const t0 = performance.now();
    await expect(importFromZip(forgedZeroBomb)).rejects.toMatchObject({
      code: 'bad_request',
      status: 400,
    });
    const elapsedA = performance.now() - t0;
    expect(elapsedA).toBeLessThan(500);

    // Variant B: 150 CD entries pointing to the same 1 MiB stored block with matching sizes (150 MiB overlap bomb)
    const overlappingBomb = buildOverlappingStoredBombZip({
      payloadBytes: 1 * 1024 * 1024,
      entryCount: 150,
      forgeUncompressedZero: false,
    });
    const t1 = performance.now();
    await expect(importFromZip(overlappingBomb)).rejects.toMatchObject({
      code: 'bad_request',
      status: 400,
    });
    const elapsedB = performance.now() - t1;
    expect(elapsedB).toBeLessThan(500);

    expect(await hasAnyDocuments(db, DEFAULT_SPACE_ID)).toBe(false);
  }, 60_000);
});

describe('Wave F2 hardening — CLI --confirm-replace & monotonic version on re-import', () => {
  it('parses --confirm-replace in docs:import CLI, rejects --mode replace without it, and replaces cleanly with it', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    expect(parseImportArgs(['--dir', './docs', '--mode', 'replace'])).toEqual({
      dir: './docs',
      space: DEFAULT_SPACE_SLUG,
      mode: 'replace',
      confirmReplace: false,
      help: false,
    });
    expect(parseImportArgs(['--dir', './docs', '--mode', 'replace', '--confirm-replace'])).toEqual({
      dir: './docs',
      space: DEFAULT_SPACE_SLUG,
      mode: 'replace',
      confirmReplace: true,
      help: false,
    });

    const tempDir = mkdtempSync(path.join(tmpdir(), 'nextstian-cli-import-'));
    try {
      const seedDir = path.join(tempDir, 'seed');
      const replaceDir = path.join(tempDir, 'replace');
      mkdirSync(seedDir, { recursive: true });
      mkdirSync(replaceDir, { recursive: true });

      writeFileSync(path.join(seedDir, 'keep.mdx'), '---\ntitle: Keep V1\n---\n\nInitial.', 'utf8');
      writeFileSync(path.join(seedDir, 'drop.mdx'), '---\ntitle: Drop Me\n---\n\nWill be removed.', 'utf8');
      writeFileSync(path.join(replaceDir, 'keep.mdx'), '---\ntitle: Keep V2\n---\n\nReplaced.', 'utf8');

      // Initial merge via CLI
      const seedOut = await runDocsImportCli(['--dir', seedDir, '--mode', 'merge'], { db });
      expect(seedOut.result?.errors).toEqual([]);
      expect(seedOut.result?.importedDocs).toBe(2);

      // Replace via CLI WITHOUT --confirm-replace must reject without mutating DB
      await expect(
        runDocsImportCli(['--dir', replaceDir, '--mode', 'replace'], { db }),
      ).rejects.toMatchObject({
        code: 'bad_request',
        status: 400,
      });

      const liveBeforeConfirm = await db
        .select()
        .from(schema.documents)
        .where(and(eq(schema.documents.spaceId, DEFAULT_SPACE_ID), isNull(schema.documents.deletedAt)));
      expect(liveBeforeConfirm.map((d) => d.path).sort()).toEqual(['drop.mdx', 'keep.mdx']);

      // Replace via CLI WITH --confirm-replace succeeds and soft-deletes omitted docs
      const replaceOut = await runDocsImportCli(
        ['--dir', replaceDir, '--mode', 'replace', '--confirm-replace'],
        { db },
      );
      expect(replaceOut.result?.errors).toEqual([]);
      expect(replaceOut.result?.importedDocs).toBe(1);

      const liveAfterConfirm = await db
        .select()
        .from(schema.documents)
        .where(and(eq(schema.documents.spaceId, DEFAULT_SPACE_ID), isNull(schema.documents.deletedAt)));
      expect(liveAfterConfirm.map((d) => d.path)).toEqual(['keep.mdx']);
      expect(liveAfterConfirm[0].title).toBe('Keep V2');
      expect(liveAfterConfirm[0].version).toBe(2);

      // Also verify --zip with --mode replace + --confirm-replace
      const zipPath = path.join(tempDir, 'bundle.zip');
      writeFileSync(
        zipPath,
        zipSync({ 'final.mdx': strToU8('---\ntitle: Final Zip\n---\n\nZip replaced.') }),
      );
      await expect(
        runDocsImportCli(['--zip', zipPath, '--mode', 'replace'], { db }),
      ).rejects.toMatchObject({ code: 'bad_request', status: 400 });

      const zipReplaceOut = await runDocsImportCli(
        ['--zip', zipPath, '--mode', 'replace', '--confirm-replace'],
        { db },
      );
      expect(zipReplaceOut.result?.errors).toEqual([]);
      const liveAfterZip = await db
        .select()
        .from(schema.documents)
        .where(and(eq(schema.documents.spaceId, DEFAULT_SPACE_ID), isNull(schema.documents.deletedAt)));
      expect(liveAfterZip.map((d) => d.path)).toEqual(['final.mdx']);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('starts re-imported previously-deleted paths at maxHistoricalVersion + 1 instead of resetting to 1', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    // Create -> update -> delete (reaches v3 on delete)
    const created = await docsService.createDoc(ownerPrincipal, {
      path: 'guide/reborn.mdx',
      space: 'main',
      title: 'Reborn V1',
      content: 'First version.',
    });
    expect(created.version).toBe(1);

    const updated = await docsService.replaceDoc(ownerPrincipal, {
      path: 'guide/reborn.mdx',
      content: '---\ntitle: Reborn V2\n---\n\nSecond version.',
      expectedVersion: 1,
    });
    expect(updated.version).toBe(2);

    const deleted = await docsService.deleteDoc(ownerPrincipal, {
      path: 'guide/reborn.mdx',
      expectedVersion: 2,
    });
    expect(deleted.version).toBe(3);

    // Re-import the deleted path via importFromZip -> must start at v4 (not v1!)
    const reimportRes = await importFromZip(
      zipSync({
        'guide/reborn.mdx': strToU8('---\ntitle: Reborn Imported\n---\n\nFreshly imported.'),
      }),
      { mode: 'merge', actor: ownerPrincipal.actor },
    );
    expect(reimportRes.errors).toEqual([]);
    expect(reimportRes.importedDocs).toBe(1);

    const [liveDoc] = await db
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, DEFAULT_SPACE_ID),
          eq(schema.documents.path, 'guide/reborn.mdx'),
          isNull(schema.documents.deletedAt),
        ),
      );
    expect(liveDoc).toBeDefined();
    expect(liveDoc.version).toBe(4);

    const liveRevs = await db
      .select()
      .from(schema.revisions)
      .where(eq(schema.revisions.documentId, liveDoc.id));
    expect(liveRevs).toHaveLength(1);
    expect(liveRevs[0].version).toBe(4);
    expect(liveRevs[0].id).toBe(`${liveDoc.id}@4`);

    // Stale expectedVersion: 1 must be rejected with version_conflict
    await expect(
      docsService.replaceDoc(ownerPrincipal, {
        path: 'guide/reborn.mdx',
        content: '---\ntitle: Stale Overwrite\n---\n\nShould fail.',
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({
      code: 'version_conflict',
      status: 409,
    });

    // Also verify same-stem extension change after soft-delete (.mdx -> .md) stays monotonic (v5 -> v6)
    const deleted2 = await docsService.deleteDoc(ownerPrincipal, {
      path: 'guide/reborn.mdx',
      expectedVersion: 4,
    });
    expect(deleted2.version).toBe(5);

    const reimportMdRes = await importFromZip(
      zipSync({
        'guide/reborn.md': strToU8('---\ntitle: Reborn MD\n---\n\nImported as .md.'),
      }),
      { mode: 'merge', actor: ownerPrincipal.actor },
    );
    expect(reimportMdRes.errors).toEqual([]);

    const [liveMdDoc] = await db
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.spaceId, DEFAULT_SPACE_ID),
          eq(schema.documents.path, 'guide/reborn.md'),
          isNull(schema.documents.deletedAt),
        ),
      );
    expect(liveMdDoc?.version).toBe(6);
  }, 60_000);
});

describe('Wave R1B hardening — /api/admin/import early auth before body read & 40P01 deadlock mapping', () => {
  it('rejects unauthorized callers on /api/admin/import with 403/404 BEFORE reading formData or arrayBuffer', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    await db.insert(schema.user).values([
      { id: ownerPrincipal.userId, name: ownerPrincipal.name, email: ownerPrincipal.email, emailVerified: true, role: 'owner' },
      { id: memberPrincipal.userId, name: memberPrincipal.name, email: memberPrincipal.email, emailVerified: true, role: 'member' },
    ]);
    await db.insert(schema.spaces).values({
      id: 'space_priv_imp',
      slug: 'priv-imp',
      name: 'Private Import',
      description: 'Private',
      visibility: 'private',
      version: 1,
    });
    await db.insert(schema.spaceMembers).values({
      spaceId: DEFAULT_SPACE_ID,
      userId: memberPrincipal.userId,
      role: 'editor',
    });

    const userSpy = vi.spyOn(principalMod, 'requireUser');
    try {
      // 1. Non-admin member targeting `main` (raw zip) -> 403 before arrayBuffer() is touched
      userSpy.mockResolvedValue(memberPrincipal);
      const rawReq = new Request('http://127.0.0.1:3000/api/admin/import?space=main', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/zip',
          'content-length': String(10 * 1024 * 1024),
        },
        body: new Uint8Array(64),
      });
      const arrayBufSpy = vi.spyOn(rawReq, 'arrayBuffer');
      const res403 = await adminImportPost(rawReq);
      expect(res403.status).toBe(403);
      expect(arrayBufSpy).not.toHaveBeenCalled();

      // 2. Non-member targeting private `priv-imp` (multipart/form-data) -> 404 before formData() is touched
      const form = new FormData();
      form.append('space', 'priv-imp');
      form.append('file', new Blob([new Uint8Array(64)], { type: 'application/zip' }), 'big.zip');
      const mpReq = new Request('http://127.0.0.1:3000/api/admin/import?space=priv-imp', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
        },
        body: form,
      });
      const formDataSpy = vi.spyOn(mpReq, 'formData');
      const res404 = await adminImportPost(mpReq);
      expect(res404.status).toBe(404);
      expect(formDataSpy).not.toHaveBeenCalled();

      // 3. Space admin of `main` sending `?space=main` with conflicting multipart `space=priv-imp` -> rejected with 400 bad_request
      const mainAdmin = createUserPrincipal({
        id: 'u_main_admin_only',
        email: 'main-admin@example.com',
        name: 'Main Admin Only',
        role: 'admin',
      });
      await db.insert(schema.user).values({
        id: mainAdmin.userId,
        name: mainAdmin.name,
        email: mainAdmin.email,
        emailVerified: true,
        role: 'admin',
      });
      await db.insert(schema.spaceMembers).values({
        spaceId: DEFAULT_SPACE_ID,
        userId: mainAdmin.userId,
        role: 'admin',
      });
      userSpy.mockResolvedValue(mainAdmin);

      const switchForm = new FormData();
      switchForm.append('space', 'priv-imp');
      switchForm.append(
        'file',
        new Blob([Buffer.from(zipSync({ 'x.mdx': strToU8('---\ntitle: X\n---\n\nHi') }))], {
          type: 'application/zip',
        }),
        'switch.zip',
      );
      const switchReq = new Request('http://127.0.0.1:3000/api/admin/import?space=main', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
        },
        body: switchForm,
      });
      const switchRes = await adminImportPost(switchReq);
      expect(switchRes.status).toBe(400);
      expect((await switchRes.json()).error).toBe('bad_request');
      expect(await hasAnyDocuments(db, 'space_priv_imp')).toBe(false);
    } finally {
      userSpy.mockRestore();
    }
  }, 60_000);

  it('supports multipart form space without ?space= query param, enforces 403/404 on target space, and rejects query/form space conflicts with 400', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    const engAdmin = createUserPrincipal({
      id: 'u_eng_admin_only',
      email: 'eng-admin@example.com',
      name: 'Eng Space Admin',
      role: 'member',
    });

    await db.insert(schema.user).values([
      { id: ownerPrincipal.userId, name: ownerPrincipal.name, email: ownerPrincipal.email, emailVerified: true, role: 'owner' },
      { id: engAdmin.userId, name: engAdmin.name, email: engAdmin.email, emailVerified: true, role: 'member' },
    ]);
    await db.insert(schema.spaces).values([
      {
        id: 'space_eng_imp',
        slug: 'eng-imp',
        name: 'Eng Import Space',
        description: 'Eng',
        visibility: 'private',
        version: 1,
      },
      {
        id: 'space_hidden_imp',
        slug: 'hidden-imp',
        name: 'Hidden Import Space',
        description: 'Hidden',
        visibility: 'private',
        version: 1,
      },
    ]);
    await db.insert(schema.spaceMembers).values({
      spaceId: 'space_eng_imp',
      userId: engAdmin.userId,
      role: 'admin',
    });

    const makeMultipartZip = (spaceField?: string, docName = 'guide.mdx') => {
      const form = new FormData();
      if (spaceField !== undefined) form.append('space', spaceField);
      form.append(
        'file',
        new Blob(
          [Buffer.from(zipSync({ [docName]: strToU8('---\ntitle: Imported Guide\n---\n\nHello') }))],
          { type: 'application/zip' },
        ),
        'bundle.zip',
      );
      return form;
    };

    const userSpy = vi.spyOn(principalMod, 'requireUser').mockResolvedValue(engAdmin);
    try {
      // 1. No ?space= query param, multipart form sets space=eng-imp -> 200 succeeds even though engAdmin is NOT admin of `main`
      const okNoQueryRes = await adminImportPost(
        new Request('http://127.0.0.1:3000/api/admin/import', {
          method: 'POST',
          headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
          body: makeMultipartZip('eng-imp', 'from-form.mdx'),
        }),
      );
      expect(okNoQueryRes.status).toBe(200);
      expect(await hasAnyDocuments(db, 'space_eng_imp')).toBe(true);
      expect(await hasAnyDocuments(db, DEFAULT_SPACE_ID)).toBe(false);

      // 2. No ?space= query param, multipart form omits space (defaults to main) -> 403 because engAdmin is not admin of main
      const forbiddenDefaultRes = await adminImportPost(
        new Request('http://127.0.0.1:3000/api/admin/import', {
          method: 'POST',
          headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
          body: makeMultipartZip(undefined, 'nope-main.mdx'),
        }),
      );
      expect(forbiddenDefaultRes.status).toBe(403);

      // 3. No ?space= query param, multipart form targets unreadable private space -> 404
      const notFoundHiddenRes = await adminImportPost(
        new Request('http://127.0.0.1:3000/api/admin/import', {
          method: 'POST',
          headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
          body: makeMultipartZip('hidden-imp', 'nope-hidden.mdx'),
        }),
      );
      expect(notFoundHiddenRes.status).toBe(404);

      // 4. Matching ?space=eng-imp + multipart form space=eng-imp -> 200 succeeds
      const matchingRes = await adminImportPost(
        new Request('http://127.0.0.1:3000/api/admin/import?space=eng-imp', {
          method: 'POST',
          headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
          body: makeMultipartZip('eng-imp', 'matched.mdx'),
        }),
      );
      expect(matchingRes.status).toBe(200);

      // 5. Conflicting ?space=eng-imp + multipart form space=main -> 400 bad_request
      const conflictRes = await adminImportPost(
        new Request('http://127.0.0.1:3000/api/admin/import?space=eng-imp', {
          method: 'POST',
          headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
          body: makeMultipartZip('main', 'conflict.mdx'),
        }),
      );
      expect(conflictRes.status).toBe(400);
      expect((await conflictRes.json()).error).toBe('bad_request');
      expect(await hasAnyDocuments(db, DEFAULT_SPACE_ID)).toBe(false);
    } finally {
      userSpy.mockRestore();
    }
  }, 60_000);

  it('maps PostgreSQL 40P01 deadlock errors (direct and cause-wrapped) in importFromZip to 409 version_conflict', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });
    const sampleZip = zipSync({ 'dl.mdx': strToU8('---\ntitle: DL\n---\n\nBody') });

    const txSpy = vi.spyOn(db, 'transaction').mockRejectedValueOnce(
      Object.assign(new Error('wrapper'), { cause: Object.assign(new Error('deadlock detected'), { code: '40P01' }) }),
    );
    try {
      await expect(importFromZip(sampleZip, { db })).rejects.toMatchObject({
        code: 'version_conflict',
        status: 409,
        message: 'Concurrent modification conflict; please retry',
      });
    } finally {
      txSpy.mockRestore();
    }
  });

  it('rejects non-admin member omitting ?space= with 403 BEFORE consuming an oversized multipart stream, and stream-caps chunked >25 MiB uploads with 413', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    await db.insert(schema.user).values([
      {
        id: ownerPrincipal.userId,
        name: ownerPrincipal.name,
        email: ownerPrincipal.email,
        emailVerified: true,
        role: 'owner',
      },
      {
        id: memberPrincipal.userId,
        name: memberPrincipal.name,
        email: memberPrincipal.email,
        emailVerified: true,
        role: 'member',
      },
    ]);
    await db.insert(schema.spaceMembers).values({
      spaceId: DEFAULT_SPACE_ID,
      userId: memberPrincipal.userId,
      role: 'viewer',
    });

    const makeOversizedChunkedStream = (totalChunks: number, chunkBytes: number) => {
      let chunksPulled = 0;
      const chunk = new Uint8Array(chunkBytes).fill(0x41);
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (chunksPulled >= totalChunks) {
              controller.close();
              return;
            }
            chunksPulled += 1;
            controller.enqueue(chunk);
          },
        },
        { highWaterMark: 0 },
      );
      return { stream, getChunksPulled: () => chunksPulled };
    };

    const userSpy = vi.spyOn(principalMod, 'requireUser');
    try {
      // (a) Regular member with no admin/owner role in any space omits ?space= on oversized multipart stream:
      // MUST fail fast with 403 BEFORE pulling a single byte from the stream (never buffers to 413).
      userSpy.mockResolvedValue(memberPrincipal);
      const memberStream = makeOversizedChunkedStream(35, 1024 * 1024);
      const memberReq = new Request('http://127.0.0.1:3000/api/admin/import', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          'content-type': 'multipart/form-data; boundary=----NextStianF1ATestBoundary',
        },
        body: memberStream.stream,
        duplex: 'half',
      } as RequestInit);

      const memberRes = await adminImportPost(memberReq);
      expect(memberRes.status).toBe(403);
      expect((await memberRes.json()).error).toBe('forbidden');
      expect(memberReq.bodyUsed).toBe(false);
      expect(memberStream.getChunksPulled()).toBe(0);

      // (b1) Owner sends chunked multipart/form-data (NO Content-Length header) exceeding 25 MiB + 256 KiB:
      // MUST abort mid-stream with 413 payload_too_large without consuming all 40 MiB.
      userSpy.mockResolvedValue(ownerPrincipal);
      const ownerMultipartStream = makeOversizedChunkedStream(40, 1024 * 1024);
      const ownerMultipartReq = new Request('http://127.0.0.1:3000/api/admin/import', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          'content-type': 'multipart/form-data; boundary=----NextStianF1ATestBoundary',
        },
        body: ownerMultipartStream.stream,
        duplex: 'half',
      } as RequestInit);

      const ownerMultipartRes = await adminImportPost(ownerMultipartReq);
      expect(ownerMultipartRes.status).toBe(413);
      expect((await ownerMultipartRes.json()).error).toBe('payload_too_large');
      expect(ownerMultipartStream.getChunksPulled()).toBeLessThan(40);

      // (b2) Owner sends chunked raw application/zip (NO Content-Length header) exceeding the
      // 125 MiB raw limit (25 MiB of pages plus 100 MiB of images, spooled to a temporary file):
      // MUST abort mid-stream with 413 payload_too_large without consuming all 140 MiB.
      const ownerRawZipStream = makeOversizedChunkedStream(140, 1024 * 1024);
      const ownerRawZipReq = new Request('http://127.0.0.1:3000/api/admin/import?space=main', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          'content-type': 'application/zip',
        },
        body: ownerRawZipStream.stream,
        duplex: 'half',
      } as RequestInit);

      const ownerRawZipRes = await adminImportPost(ownerRawZipReq);
      expect(ownerRawZipRes.status).toBe(413);
      expect((await ownerRawZipRes.json()).error).toBe('payload_too_large');
      expect(ownerRawZipStream.getChunksPulled()).toBeLessThan(140);
    } finally {
      userSpy.mockRestore();
    }
  }, 60_000);
});
