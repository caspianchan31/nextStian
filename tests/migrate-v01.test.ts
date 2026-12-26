import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { verifyToken } from '@/lib/auth/keys';
import { createUserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema } from '@/lib/db';
import { seedStarterDocsIfEmpty } from '@/lib/docs/bootstrap';
import { importFromDirectory } from '@/lib/docs/import-export';
import * as docsService from '@/lib/docs/service';
import { migrateV01, parseMigrateArgs } from '@/scripts/migrate-v01';

const originalSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
const tempDirs: string[] = [];

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSampleV01Fixture() {
  const root = makeTempDir('nextstian-v01-fixture-');
  const docsRoot = path.join(root, 'content', 'docs');
  const mcpDir = path.join(docsRoot, 'mcp');
  const revRoot = path.join(root, '.nextstian', 'revisions');
  const liveDocId = 'd_1111111111111111';
  const deletedDocId = 'd_2222222222222222';

  mkdirSync(mcpDir, { recursive: true });
  mkdirSync(path.join(revRoot, liveDocId), { recursive: true });
  mkdirSync(path.join(revRoot, deletedDocId), { recursive: true });

  const indexContent = '---\ntitle: Home\ndescription: v0.1 home\n---\n\nWelcome to v0.1.';
  const mcpV1Content = '---\ntitle: MCP Overview\ndescription: Initial\n---\n\nVersion 1 body.';
  const mcpV2Content = '---\ntitle: MCP Overview\ndescription: Updated\n---\n\nVersion 2 body.';
  const deletedContent = '---\ntitle: Retired Guide\n---\n\nOld guide before deletion.';

  writeFileSync(path.join(docsRoot, 'index.mdx'), indexContent, 'utf8');
  writeFileSync(
    path.join(docsRoot, 'meta.json'),
    JSON.stringify({ title: 'Docs', pages: ['index', 'mcp'] }, null, 2),
    'utf8',
  );
  writeFileSync(path.join(mcpDir, 'overview.mdx'), mcpV2Content, 'utf8');
  writeFileSync(
    path.join(mcpDir, 'meta.json'),
    JSON.stringify({ title: 'MCP', pages: ['overview'] }, null, 2),
    'utf8',
  );

  // v0.1 revisions manifest + per-version JSON snapshots
  const manifest = {
    [liveDocId]: {
      path: 'mcp/overview.mdx',
      version: 2,
      hash: sha256Hex(mcpV2Content),
      deleted: false,
      updatedAt: '2026-01-15T12:00:00.000Z',
      lastActor: { type: 'agent', name: 'Claude Agent', keyId: 'key_active01' },
      lastAction: 'patch_section',
    },
    [deletedDocId]: {
      path: 'legacy/old.mdx',
      version: 2,
      hash: sha256Hex(deletedContent),
      deleted: true,
      updatedAt: '2026-01-16T08:30:00.000Z',
      lastActor: { type: 'human', name: 'Founder' },
      lastAction: 'delete',
    },
  };
  writeFileSync(path.join(revRoot, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  writeFileSync(
    path.join(revRoot, liveDocId, '000001.json'),
    JSON.stringify(
      {
        id: `${liveDocId}@1`,
        docId: liveDocId,
        path: 'mcp/overview.mdx',
        version: 1,
        action: 'create',
        actor: { type: 'human', name: 'Founder' },
        timestamp: '2026-01-10T09:00:00.000Z',
        summary: 'Initial draft',
        content: mcpV1Content,
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    path.join(revRoot, liveDocId, '000002.json'),
    JSON.stringify(
      {
        id: `${liveDocId}@2`,
        docId: liveDocId,
        path: 'mcp/overview.mdx',
        version: 2,
        action: 'patch_section',
        actor: { type: 'agent', name: 'Claude Agent', keyId: 'key_active01' },
        timestamp: '2026-01-15T12:00:00.000Z',
        summary: 'Updated via MCP',
        content: mcpV2Content,
      },
      null,
      2,
    ),
    'utf8',
  );

  writeFileSync(
    path.join(revRoot, deletedDocId, '000001.json'),
    JSON.stringify(
      {
        id: `${deletedDocId}@1`,
        docId: deletedDocId,
        path: 'legacy/old.mdx',
        version: 1,
        action: 'create',
        actor: { type: 'human', name: 'Founder' },
        timestamp: '2026-01-05T08:00:00.000Z',
        summary: 'Created legacy guide',
        content: deletedContent,
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    path.join(revRoot, deletedDocId, '000002.json'),
    JSON.stringify(
      {
        id: `${deletedDocId}@2`,
        docId: deletedDocId,
        path: 'legacy/old.mdx',
        version: 2,
        action: 'delete',
        actor: { type: 'human', name: 'Founder' },
        timestamp: '2026-01-16T08:30:00.000Z',
        summary: 'Deleted legacy guide',
        content: deletedContent,
      },
      null,
      2,
    ),
    'utf8',
  );

  // v0.1 api-keys.json
  const activeToken = 'sk_doc_v01_active_token_abcdefghijklmnopqrstuvwxyz';
  const revokedToken = 'sk_doc_v01_revoked_token_abcdefghijklmnopqrstuvwxyz';
  writeFileSync(
    path.join(root, '.nextstian', 'api-keys.json'),
    JSON.stringify(
      {
        keys: [
          {
            id: 'key_active01',
            name: 'Claude Code v0.1',
            hash: sha256Hex(activeToken),
            hint: activeToken.slice(0, 11),
            scopes: ['read', 'write'],
            pathPrefixes: ['mcp'],
            createdAt: '2026-01-10T10:00:00.000Z',
            lastUsedAt: '2026-01-15T12:00:00.000Z',
          },
          {
            id: 'key_revoked1',
            name: 'Revoked Bot',
            hash: sha256Hex(revokedToken),
            hint: revokedToken.slice(0, 11),
            scopes: ['read'],
            pathPrefixes: [''],
            createdAt: '2026-01-01T10:00:00.000Z',
            revokedAt: '2026-01-12T10:00:00.000Z',
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  writeFileSync(
    path.join(root, '.nextstian', 'stats.json'),
    JSON.stringify({ mcpToolCalls: 42 }),
    'utf8',
  );

  return { root, liveDocId, deletedDocId, activeToken, revokedToken };
}

afterEach(() => {
  if (originalSkipSeed === undefined) {
    delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  } else {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = originalSkipSeed;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(async () => {
  await closeDb();
});

describe('migrate-v01 CLI', () => {
  it('parses CLI arguments cleanly', () => {
    const parsed = parseMigrateArgs([
      '--from',
      './legacy',
      '--owner-email=owner@example.com',
      '--space',
      'main',
      '--dry-run',
    ]);
    expect(parsed).toEqual({
      fromDir: './legacy',
      ownerEmail: 'owner@example.com',
      spaceSlug: 'main',
      dryRun: true,
      help: false,
    });
  });

  it('fails clearly with setup guidance when no owner user exists yet', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });
    const fixture = createSampleV01Fixture();

    await expect(migrateV01({ fromDir: fixture.root, db })).rejects.toThrow(/npm run setup/i);
  });

  it('supports --dry-run, migrates docs + revisions + API keys + stats, preserves key verification, and is fully idempotent', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });
    const fixture = createSampleV01Fixture();

    await db.insert(schema.user).values({
      id: 'u_owner_mig',
      name: 'Site Owner',
      email: 'owner@example.com',
      emailVerified: true,
      role: 'owner',
    });

    // 1. Dry run must compute exact counts while performing zero DB writes.
    const dryReport = await migrateV01({
      fromDir: fixture.root,
      ownerEmail: 'owner@example.com',
      spaceSlug: 'main',
      dryRun: true,
      db,
    });
    expect(dryReport).toMatchObject({
      dryRun: true,
      spaceSlug: 'main',
      ownerId: 'u_owner_mig',
      ownerEmail: 'owner@example.com',
      importedDocs: 2,
      updatedDocs: 0,
      skippedDocs: 0,
      importedDeletedDocs: 1,
      importedMeta: 2,
      skippedMeta: 0,
      importedRevisions: 5, // 1 for index.mdx + 2 for mcp/overview.mdx + 2 for deleted legacy/old.mdx
      skippedRevisions: 0,
      importedKeys: 2,
      skippedKeys: 0,
      mcpCallCount: 42,
    });

    expect(await db.select().from(schema.documents)).toHaveLength(0);
    expect(await db.select().from(schema.revisions)).toHaveLength(0);
    expect(await db.select().from(schema.apiKeys)).toHaveLength(0);
    const [spaceBefore] = await db
      .select()
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    expect(spaceBefore.seededAt).toBeNull();

    // 2. Real migration
    const realReport = await migrateV01({
      fromDir: fixture.root,
      db,
    });
    expect(realReport).toMatchObject({
      dryRun: false,
      ownerId: 'u_owner_mig',
      importedDocs: 2,
      updatedDocs: 0,
      skippedDocs: 0,
      importedDeletedDocs: 1,
      importedMeta: 2,
      importedRevisions: 5,
      importedKeys: 2,
      mcpCallCount: 42,
    });

    // Verify documents (2 live + 1 soft-deleted)
    const docs = await db
      .select()
      .from(schema.documents)
      .where(eq(schema.documents.spaceId, DEFAULT_SPACE_ID))
      .orderBy(asc(schema.documents.path));
    expect(docs).toHaveLength(3);

    const mcpDoc = docs.find((d) => d.path === 'mcp/overview.mdx');
    expect(mcpDoc).toBeDefined();
    expect(mcpDoc?.id).toBe(fixture.liveDocId);
    expect(mcpDoc?.version).toBe(2);
    expect(mcpDoc?.deletedAt).toBeNull();
    expect(mcpDoc?.updatedByType).toBe('api_key');
    expect(mcpDoc?.updatedById).toBe('key_active01');
    expect(mcpDoc?.updatedByName).toBe('Claude Agent');

    const deletedDoc = docs.find((d) => d.path === 'legacy/old.mdx');
    expect(deletedDoc).toBeDefined();
    expect(deletedDoc?.id).toBe(fixture.deletedDocId);
    expect(deletedDoc?.deletedAt).not.toBeNull();

    // Verify revisions preserved original timestamps, versions, and mapped actors
    const mcpRevs = await db
      .select()
      .from(schema.revisions)
      .where(eq(schema.revisions.documentId, fixture.liveDocId))
      .orderBy(asc(schema.revisions.version));
    expect(mcpRevs).toHaveLength(2);
    expect(mcpRevs[0].version).toBe(1);
    expect(mcpRevs[0].actorType).toBe('user');
    expect(mcpRevs[0].actorId).toBe('u_owner_mig');
    expect(mcpRevs[0].actorName).toBe('Founder');
    expect(mcpRevs[0].createdAt.toISOString()).toBe('2026-01-10T09:00:00.000Z');
    expect(mcpRevs[1].version).toBe(2);
    expect(mcpRevs[1].actorType).toBe('api_key');
    expect(mcpRevs[1].actorId).toBe('key_active01');
    expect(mcpRevs[1].createdAt.toISOString()).toBe('2026-01-15T12:00:00.000Z');

    // Verify migrated API keys work seamlessly via verifyToken (active succeeds, revoked stays null)
    const activePrincipal = await verifyToken(fixture.activeToken);
    expect(activePrincipal).not.toBeNull();
    expect(activePrincipal?.keyId).toBe('key_active01');
    expect(activePrincipal?.userId).toBe('u_owner_mig');
    expect(activePrincipal?.scopes).toEqual(['read', 'write']);
    expect(activePrincipal?.pathPrefixes).toEqual(['mcp']);

    const revokedPrincipal = await verifyToken(fixture.revokedToken);
    expect(revokedPrincipal).toBeNull();

    const [revokedRow] = await db
      .select()
      .from(schema.apiKeys)
      .where(eq(schema.apiKeys.id, 'key_revoked1'));
    expect(revokedRow.revokedAt?.toISOString()).toBe('2026-01-12T10:00:00.000Z');

    // Verify spaces.seededAt and space_stats
    const [spaceAfter] = await db
      .select()
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    expect(spaceAfter.seededAt).not.toBeNull();

    const [stats] = await db
      .select()
      .from(schema.spaceStats)
      .where(eq(schema.spaceStats.spaceId, DEFAULT_SPACE_ID));
    expect(stats.docCount).toBe(2);
    expect(stats.revisionCount).toBe(5);
    expect(stats.mcpCallCount).toBe(42);
    expect(stats.contentSignature).toMatch(/^[0-9a-f]{16}$/);

    // 3. Re-running migration must be completely idempotent
    const secondReport = await migrateV01({
      fromDir: fixture.root,
      db,
    });
    expect(secondReport).toMatchObject({
      importedDocs: 0,
      updatedDocs: 0,
      skippedDocs: 2,
      importedDeletedDocs: 0,
      importedMeta: 0,
      skippedMeta: 2,
      importedRevisions: 0,
      skippedRevisions: 4, // 2 live manifest revs + 2 deleted manifest revs
      importedKeys: 0,
      skippedKeys: 2,
      mcpCallCount: 42,
    });
    expect(await db.select().from(schema.documents)).toHaveLength(3);
    expect(await db.select().from(schema.revisions)).toHaveLength(5);
    expect(await db.select().from(schema.apiKeys)).toHaveLength(2);
  });

  it('rejects unsafe MDX or malformed meta.json during migration with zero DB writes', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });

    await db.insert(schema.user).values({
      id: 'u_owner_bad',
      name: 'Owner',
      email: 'owner@example.com',
      emailVerified: true,
      role: 'owner',
    });

    const badRoot = makeTempDir('nextstian-v01-bad-');
    mkdirSync(path.join(badRoot, 'content', 'docs'), { recursive: true });
    writeFileSync(
      path.join(badRoot, 'content', 'docs', 'xss.mdx'),
      '---\ntitle: XSS\n---\n\n<script>alert(1)</script>',
      'utf8',
    );
    writeFileSync(
      path.join(badRoot, 'content', 'docs', 'meta.json'),
      JSON.stringify({ pages: [123] }),
      'utf8',
    );

    await expect(migrateV01({ fromDir: badRoot, db })).rejects.toMatchObject({
      code: 'bad_request',
      status: 400,
    });
    expect(await db.select().from(schema.documents)).toHaveLength(0);
    expect(await db.select().from(schema.folderMeta)).toHaveLength(0);
  });

  it('backfills full v0.1 revision history when v0.2 starter docs were seeded first (both diverging and identical contentHash), without losing history', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });
    const fixture = createSampleV01Fixture();

    await db.insert(schema.user).values({
      id: 'u_owner_starter',
      name: 'Site Owner',
      email: 'owner@example.com',
      emailVerified: true,
      role: 'owner',
    });

    // Simulate booting v0.2 first: starter docs are auto-seeded (including index.mdx and mcp/overview.mdx)
    delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
    const seeded = await seedStarterDocsIfEmpty(db);
    expect(seeded).not.toBeNull();
    expect(seeded!.importedDocs).toBeGreaterThanOrEqual(2);

    const [starterMcp] = await db
      .select()
      .from(schema.documents)
      .where(and(eq(schema.documents.path, 'mcp/overview.mdx'), isNull(schema.documents.deletedAt)));
    expect(starterMcp).toBeDefined();
    expect(starterMcp.id).not.toBe(fixture.liveDocId);
    expect(starterMcp.updatedByType).toBe('system');

    // Now run migrate:v01 on top of the starter-seeded database
    const report = await migrateV01({ fromDir: fixture.root, db });
    expect(report.updatedDocs).toBe(2); // index.mdx and mcp/overview.mdx cleanly synced from starter docs
    expect(report.importedRevisions).toBe(5); // 1 for index.mdx + 2 for mcp/overview.mdx + 2 for deleted legacy/old.mdx

    // Verify mcp/overview.mdx has v0.1's content, docId, version=2, and BOTH historical v0.1 revisions
    const [migratedMcp] = await db
      .select()
      .from(schema.documents)
      .where(and(eq(schema.documents.path, 'mcp/overview.mdx'), isNull(schema.documents.deletedAt)));
    expect(migratedMcp.id).toBe(fixture.liveDocId);
    expect(migratedMcp.version).toBe(2);
    expect(migratedMcp.content).toContain('Version 2 body.');

    const mcpRevs = await db
      .select()
      .from(schema.revisions)
      .where(eq(schema.revisions.documentId, fixture.liveDocId))
      .orderBy(asc(schema.revisions.version));
    expect(mcpRevs).toHaveLength(2);
    expect(mcpRevs[0].version).toBe(1);
    expect(mcpRevs[0].actorType).toBe('user');
    expect(mcpRevs[0].actorName).toBe('Founder');
    expect(mcpRevs[0].content).toContain('Version 1 body.');
    expect(mcpRevs[1].version).toBe(2);
    expect(mcpRevs[1].actorType).toBe('api_key');
    expect(mcpRevs[1].actorName).toBe('Claude Agent');

    // Re-running migrate:v01 must be completely idempotent
    const secondReport = await migrateV01({ fromDir: fixture.root, db });
    expect(secondReport.importedDocs).toBe(0);
    expect(secondReport.updatedDocs).toBe(0);
    expect(secondReport.skippedDocs).toBe(2);
    expect(secondReport.importedRevisions).toBe(0);

    // Also verify identical contentHash under a non-starter doc (e.g. manually created identical file) backfills history
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const dbSameHash = await resetDbForTests({ dataDir: 'memory://' });
    await dbSameHash.insert(schema.user).values({
      id: 'u_owner_samehash',
      name: 'Site Owner',
      email: 'owner@example.com',
      emailVerified: true,
      role: 'owner',
    });
    const ownerPrincipal = createUserPrincipal({
      id: 'u_owner_samehash',
      email: 'owner@example.com',
      name: 'Site Owner',
      role: 'owner',
    });
    await docsService.createDoc(ownerPrincipal, {
      space: 'main',
      path: 'mcp/overview.mdx',
      content: '---\ntitle: MCP Overview\ndescription: Updated\n---\n\nVersion 2 body.',
    });

    const sameHashReport = await migrateV01({ fromDir: fixture.root, db: dbSameHash });
    expect(sameHashReport.importedRevisions).toBe(5);
    const sameHashRevs = await dbSameHash
      .select()
      .from(schema.revisions)
      .where(eq(schema.revisions.documentId, fixture.liveDocId))
      .orderBy(asc(schema.revisions.version));
    expect(sameHashRevs).toHaveLength(2);
    expect(sameHashRevs[0].content).toContain('Version 1 body.');
    expect(sameHashRevs[1].content).toContain('Version 2 body.');
  });

  it('aborts with version_conflict (non-zero) when a target path was genuinely edited in v0.2 with diverging content', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });
    const fixture = createSampleV01Fixture();

    await db.insert(schema.user).values({
      id: 'u_owner_conflict',
      name: 'Alice Owner',
      email: 'owner@example.com',
      emailVerified: true,
      role: 'owner',
    });

    delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
    await seedStarterDocsIfEmpty(db);

    // Human edits mcp/overview.mdx in v0.2 before running migrate:v01
    const ownerPrincipal = createUserPrincipal({
      id: 'u_owner_conflict',
      email: 'owner@example.com',
      name: 'Alice Owner',
      role: 'owner',
    });
    await docsService.replaceDoc(ownerPrincipal, {
      path: 'mcp/overview.mdx',
      content: '---\ntitle: MCP Overview Edited in v0.2\n---\n\nImportant human edit in v0.2.',
      expectedVersion: 1,
      summary: 'Human edit in v0.2',
    });

    // Both --dry-run and real run must abort with version_conflict naming the conflicting path
    await expect(migrateV01({ fromDir: fixture.root, dryRun: true, db })).rejects.toMatchObject({
      code: 'version_conflict',
      status: 409,
    });

    let caught: unknown;
    try {
      await migrateV01({ fromDir: fixture.root, db });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('mcp/overview.mdx');
    expect((caught as Error).message).toContain('Alice Owner');

    // Atomic abort: human edit must remain intact and no v0.1 deleted docs or API keys were partially written
    const [intactMcp] = await db
      .select()
      .from(schema.documents)
      .where(and(eq(schema.documents.path, 'mcp/overview.mdx'), isNull(schema.documents.deletedAt)));
    expect(intactMcp.content).toContain('Important human edit in v0.2.');
    expect(intactMcp.version).toBe(2);
    expect(await db.select().from(schema.apiKeys)).toHaveLength(0);
  });

  it('refuses to overwrite docs imported via docs:import (CLI Import) even at v1 when content diverges from v0.1', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });
    const fixture = createSampleV01Fixture();

    await db.insert(schema.user).values({
      id: 'u_owner_cli_import',
      name: 'Owner',
      email: 'owner@example.com',
      emailVerified: true,
      role: 'owner',
    });

    // Simulate `npm run docs:import` importing a custom index.mdx (actorName='CLI Import')
    const cliDir = makeTempDir('nextstian-cli-import-');
    const customIndexContent =
      '---\ntitle: Custom CLI Imported Home\n---\n\nImportant content imported via docs:import CLI.\n';
    writeFileSync(path.join(cliDir, 'index.mdx'), customIndexContent, 'utf8');

    const importRes = await importFromDirectory(cliDir, {
      spaceSlug: 'main',
      mode: 'merge',
      actor: { type: 'system', id: null, name: 'CLI Import' },
      db,
    });
    expect(importRes.importedDocs).toBe(1);
    expect(importRes.errors).toEqual([]);

    // Running migrate:v01 must abort with version_conflict rather than treating CLI Import as starter seed
    await expect(migrateV01({ fromDir: fixture.root, db })).rejects.toMatchObject({
      code: 'version_conflict',
      status: 409,
    });

    // CLI-imported document and its revision must remain completely intact
    const [intactDoc] = await db
      .select()
      .from(schema.documents)
      .where(and(eq(schema.documents.path, 'index.mdx'), isNull(schema.documents.deletedAt)));
    expect(intactDoc).toBeDefined();
    expect(intactDoc.content).toBe(customIndexContent);
    expect(intactDoc.updatedByName).toBe('CLI Import');

    const intactRevs = await db
      .select()
      .from(schema.revisions)
      .where(eq(schema.revisions.documentId, intactDoc.id));
    expect(intactRevs).toHaveLength(1);
    expect(intactRevs[0].actorName).toBe('CLI Import');
    expect(intactRevs[0].content).toBe(customIndexContent);
  });

  it('recognizes untouched starter docs even when stored with UTF-8 BOM and CRLF line endings', async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    const db = await resetDbForTests({ dataDir: 'memory://' });
    const fixture = createSampleV01Fixture();

    await db.insert(schema.user).values({
      id: 'u_owner_bom_crlf',
      name: 'Owner',
      email: 'owner@example.com',
      emailVerified: true,
      role: 'owner',
    });

    // Insert the built-in starter content/docs/index.mdx with an added UTF-8 BOM and CRLF line endings
    const builtInIndexRaw = readFileSync(path.join(process.cwd(), 'content', 'docs', 'index.mdx'), 'utf8');
    const bomCrlfContent = `\uFEFF${builtInIndexRaw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n/g, '\r\n')}`;
    const bomCrlfHash = sha256Hex(bomCrlfContent);
    const starterDocId = 'd_starter_bom_crlf';
    const now = new Date();

    await db.insert(schema.documents).values({
      id: starterDocId,
      spaceId: DEFAULT_SPACE_ID,
      path: 'index.mdx',
      title: 'Starter',
      description: '',
      content: bomCrlfContent,
      frontmatter: { title: 'Starter' },
      contentHash: bomCrlfHash,
      version: 1,
      updatedByType: 'system',
      updatedById: null,
      updatedByName: 'system',
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(schema.revisions).values({
      id: `${starterDocId}@1`,
      spaceId: DEFAULT_SPACE_ID,
      documentId: starterDocId,
      path: 'index.mdx',
      title: 'Starter',
      description: '',
      content: bomCrlfContent,
      frontmatter: { title: 'Starter' },
      contentHash: bomCrlfHash,
      version: 1,
      action: 'import',
      summary: 'Starter seed',
      actorType: 'system',
      actorId: null,
      actorName: 'system',
      createdAt: now,
    });

    // migrate:v01 must normalize BOM + CRLF on both sides and cleanly replace the starter index.mdx
    const report = await migrateV01({ fromDir: fixture.root, db });
    expect(report.updatedDocs).toBe(1);
    expect(report.importedDocs).toBe(1);

    const [migratedIndex] = await db
      .select()
      .from(schema.documents)
      .where(and(eq(schema.documents.path, 'index.mdx'), isNull(schema.documents.deletedAt)));
    expect(migratedIndex.content).toContain('Welcome to v0.1.');
  });
});
