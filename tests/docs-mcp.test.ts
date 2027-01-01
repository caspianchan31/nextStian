import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE as adminDocDelete, GET as adminDocGet, POST as adminDocPost, PUT as adminDocPut } from '@/app/api/admin/doc/route';
import { GET as adminExportGet } from '@/app/api/admin/export/route';
import { POST as adminImportPost } from '@/app/api/admin/import/route';
import { GET as adminRevisionsGet, POST as adminRevisionsPost } from '@/app/api/admin/revisions/route';
import { PUT as assetUploadTokenPut } from '@/app/api/assets/upload/[token]/route';
import { GET as spaceAssetGet } from '@/app/api/spaces/[slug]/assets/[id]/route';
import { GET as llmsFullGet } from '@/app/llms-full.txt/route';
import { GET as llmsMdxGet } from '@/app/llms.mdx/[...path]/route';
import { GET as llmsGet } from '@/app/llms.txt/route';
import { POST as mcpPost } from '@/app/api/mcp/route';
import { GET as searchGet } from '@/app/api/search/route';
import { GET as statsGet } from '@/app/api/stats/route';
import { strToU8, zipSync } from 'fflate';
import * as principalMod from '@/lib/auth/principal';
import { issueKey } from '@/lib/auth/keys';
import { importFromZip } from '@/lib/docs/import-export';
import {
  ANONYMOUS_PRINCIPAL,
  canAccessFolderInSpace,
  createApiKeyPrincipal,
  createUserPrincipal,
  isPathAllowedInSpace,
  parseBoundPathPrefix,
  type Principal,
} from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { FolderMetaSchema, sanitizeFolderMeta, validateFolderMeta } from '@/lib/docs/meta-schema';
import { parseDocsRouteSlug, validateSpaceSlug } from '@/lib/docs/paths';
import { countToolCall, readCallCount } from '@/lib/docs/revisions';
import * as docs from '@/lib/docs/service';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import {
  buildSource,
  clearSearchCacheForTests,
  getSourceMeta,
  searchReadableSpaces,
  searchReadableSpacesPaged,
  searchServer,
  serveLlmsMarkdown,
  serveLlmsText,
} from '@/lib/docs/source';
import { DocsError } from '@/lib/errors';
import { createDocsMcpServer } from '@/lib/mcp/server';
import { TOOL_CATALOG } from '@/lib/mcp/tool-names';

const prevSkipStarterSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

const ownerUser = createUserPrincipal({
  id: 'u_owner_1',
  email: 'owner@example.com',
  name: 'Olivia Owner',
  role: 'owner',
});

const adminUser = createUserPrincipal({
  id: 'u_admin_1',
  email: 'admin@example.com',
  name: 'Alice Admin',
  role: 'admin',
});

const memberUser = createUserPrincipal({
  id: 'u_member_1',
  email: 'member@example.com',
  name: 'Bob Member',
  role: 'member',
});

async function seedDefaultMembers(db: AppDb) {
  await db
    .insert(schema.user)
    .values([
      {
        id: ownerUser.userId,
        name: ownerUser.name,
        email: ownerUser.email,
        emailVerified: true,
        role: 'owner',
      },
      {
        id: adminUser.userId,
        name: adminUser.name,
        email: adminUser.email,
        emailVerified: true,
        role: 'admin',
      },
      {
        id: memberUser.userId,
        name: memberUser.name,
        email: memberUser.email,
        emailVerified: true,
        role: 'member',
      },
    ])
    .onConflictDoNothing();
  await db
    .insert(schema.spaceMembers)
    .values([
      { spaceId: DEFAULT_SPACE_ID, userId: ownerUser.userId, role: 'owner' },
      { spaceId: DEFAULT_SPACE_ID, userId: adminUser.userId, role: 'admin' },
      { spaceId: DEFAULT_SPACE_ID, userId: memberUser.userId, role: 'editor' },
    ])
    .onConflictDoNothing();
}

const adminApiKey = createApiKeyPrincipal({
  keyId: 'key_admin_1',
  keyName: 'Claude Code Bot',
  userId: adminUser.userId,
  userRole: 'admin',
  scopes: ['admin'],
  pathPrefixes: [''],
});

const scopedMemberApiKey = createApiKeyPrincipal({
  keyId: 'key_member_mcp',
  keyName: 'MCP Scoped Bot',
  userId: memberUser.userId,
  userRole: 'member',
  scopes: ['read', 'write', 'admin'], // admin should be stripped by Key ∩ Creator
  pathPrefixes: ['mcp'],
});

function docContent(title: string, body: string, description?: string) {
  const descLine = description ? `description: ${description}\n` : '';
  return `---\ntitle: ${title}\n${descLine}---\n\n${body}\n`;
}

async function expectDocsError(promise: Promise<unknown>, code: DocsError['code']): Promise<DocsError> {
  try {
    await promise;
    throw new Error(`Expected DocsError("${code}") but promise resolved`);
  } catch (error) {
    expect(error).toBeInstanceOf(DocsError);
    const docsErr = error as DocsError;
    expect(docsErr.code).toBe(code);
    return docsErr;
  }
}

async function callMcpTool<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; data: T }> {
  const res = await client.callTool({ name, arguments: args });
  const content = (res.content ?? []) as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === 'text')?.text ?? '';
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // Some fumadocs-core source tools (like get_page) return plain markdown text
  }
  return { isError: Boolean(res.isError), data: data as T };
}

beforeEach(async () => {
  clearSearchCacheForTests();
  const db = await resetDbForTests({ dataDir: 'memory://' });
  await seedDefaultMembers(db);
});

afterAll(async () => {
  await closeDb();
});

describe('DB-backed docs service, transactions & optimistic locking', () => {
  it('supports full CRUD, tree ordering, stats, revisions, and restoreRevision with real actor & restoredFrom', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    // Create documents with both bare path and main/ prefixed path
    const createdIndex = await docs.createDoc(adminUser, {
      path: 'index',
      title: 'Welcome',
      description: 'Home page',
      content: '## Overview\n\nWelcome to NextStian v0.2.',
    });
    expect(createdIndex.path).toBe('index.mdx');
    expect(createdIndex.url).toBe('/docs/main');
    expect(createdIndex.version).toBe(1);

    const createdMcp = await docs.createDoc(adminApiKey, {
      path: 'main/mcp/overview.mdx',
      content: docContent(
        'MCP Overview',
        '## Architecture\n\nInitial text.\n\n## Optimistic Lock\n\nUses version checks.',
        'Model Context Protocol guide',
      ),
    });
    expect(createdMcp.path).toBe('mcp/overview.mdx');
    expect(createdMcp.url).toBe('/docs/main/mcp/overview');

    // Duplicate creation with different casing must fail with already_exists
    await expectDocsError(
      docs.createDoc(adminUser, {
        path: 'MCP/Overview.mdx',
        title: 'Dup',
        content: 'Duplicate',
      }),
      'already_exists',
    );

    // Patch section as API key actor
    const patched = await docs.patchSection(adminApiKey, {
      path: 'mcp/overview',
      heading: 'Architecture',
      content: 'Updated by agent.',
      mode: 'append',
      expectedVersion: 1,
    });
    expect(patched.version).toBe(2);

    // Replace doc as real web user
    const replaced = await docs.replaceDoc(adminUser, {
      path: 'mcp/overview',
      content: docContent(
        'MCP Overview v3',
        '## Architecture\n\nReplaced by Alice.\n\n## Optimistic Lock\n\nStill safe.',
      ),
      expectedVersion: 2,
      summary: 'Manual edit by Alice',
    });
    expect(replaced.version).toBe(3);

    // Update frontmatter
    const fmUpdated = await docs.updateFrontmatter(memberUser, {
      path: 'mcp/overview',
      set: { description: 'Updated description by Bob', full: true },
      expectedVersion: 3,
    });
    expect(fmUpdated.version).toBe(4);

    // Verify outline & section read
    const outline = await docs.getOutline(ANONYMOUS_PRINCIPAL, 'mcp/overview');
    expect(outline.version).toBe(4);
    expect(outline.outline.map((s) => s.title)).toEqual(['Architecture', 'Optimistic Lock']);

    const section = await docs.readSection(ANONYMOUS_PRINCIPAL, 'main/mcp/overview', 'architecture');
    expect(section.content).toBe('Replaced by Alice.');

    // Restore revision v1 as adminUser
    const restored = await docs.restoreRevision(adminUser, {
      path: 'mcp/overview',
      version: 1,
      expectedVersion: 4,
    });
    expect(restored.version).toBe(5);

    const readBack = await docs.readDoc(ANONYMOUS_PRINCIPAL, 'mcp/overview');
    expect(readBack.content).toContain('Initial text.');
    expect(readBack.lastActor).toEqual({ type: 'user', id: adminUser.userId, name: 'Alice Admin' });
    expect(readBack.lastAction).toBe('restore');

    // Check revisions list + DB restoredFrom & real actors
    const history = await docs.listRevisions(adminUser, 'mcp/overview');
    expect(history.currentVersion).toBe(5);
    expect(history.deleted).toBe(false);
    expect(history.revisions).toHaveLength(5);
    expect(history.revisions[0].version).toBe(5);
    expect(history.revisions[0].action).toBe('restore');
    expect(history.revisions[0].restoredFrom).toBe(1);
    expect(history.revisions[0].actor).toEqual({ type: 'user', id: adminUser.userId, name: 'Alice Admin' });
    expect(history.revisions[1].actor).toEqual({ type: 'user', id: memberUser.userId, name: 'Bob Member' });
    expect(history.revisions[3].actor).toEqual({
      type: 'api_key',
      id: adminApiKey.keyId,
      name: 'Claude Code Bot',
      keyId: adminApiKey.keyId,
    });

    const dbRev5 = await db
      .select()
      .from(schema.revisions)
      .where(and(eq(schema.revisions.documentId, createdMcp.docId), eq(schema.revisions.version, 5)));
    expect(dbRev5[0]?.restoredFrom).toBe('1');
    expect(dbRev5[0]?.spaceId).toBe(DEFAULT_SPACE_ID);

    // Verify getTree & getSpaceStats & atomic mcp_call_count
    const tree = await docs.getTree(ANONYMOUS_PRINCIPAL);
    expect(tree.map((n) => n.name)).toEqual(['index', 'mcp']);

    expect(await countToolCall()).toBe(1);
    expect(await countToolCall()).toBe(2);
    expect(await readCallCount()).toBe(2);

    const stats = await docs.getSpaceStats(ANONYMOUS_PRINCIPAL);
    expect(stats.spaceSlug).toBe('main');
    expect(stats.docCount).toBe(2);
    expect(stats.revisions).toBe(6); // 1 on index + 5 on mcp/overview
    expect(stats.calls).toBe(2);
    expect(stats.spaceVersion).toBeGreaterThan(1);
    expect(stats.signature).toHaveLength(16);
  });

  it('rejects stale expectedVersion on patchSection, replaceDoc, updateFrontmatter, and reorderTree', async () => {
    await docs.createDoc(adminUser, {
      path: 'main/guide/locks.mdx',
      content: docContent('Locks', '## Alpha\n\nOne.\n\n## Beta\n\nTwo.'),
    });
    await docs.createDoc(adminUser, {
      path: 'guide/intro.mdx',
      content: docContent('Intro', '## Start\n\nHello.'),
    });

    // Advance locks.mdx to v2
    await docs.patchSection(adminUser, {
      path: 'guide/locks',
      heading: 'Alpha',
      content: 'One updated.',
      mode: 'replace',
      expectedVersion: 1,
    });

    // patchSection conflict
    const patchErr = await expectDocsError(
      docs.patchSection(adminUser, {
        path: 'guide/locks',
        heading: 'Alpha',
        content: 'Stale write',
        expectedVersion: 1,
      }),
      'version_conflict',
    );
    expect(patchErr.details?.currentVersion).toBe(2);
    expect(Array.isArray(patchErr.details?.outline)).toBe(true);

    // replaceDoc conflict
    const replaceErr = await expectDocsError(
      docs.replaceDoc(adminUser, {
        path: 'guide/locks',
        content: docContent('Locks', '## Alpha\n\nStale.'),
        expectedVersion: 1,
      }),
      'version_conflict',
    );
    expect(replaceErr.details?.currentVersion).toBe(2);
    expect(Array.isArray(replaceErr.details?.outline)).toBe(true);

    // updateFrontmatter conflict
    const fmErr = await expectDocsError(
      docs.updateFrontmatter(adminUser, {
        path: 'guide/locks',
        set: { title: 'Stale Title' },
        expectedVersion: 1,
      }),
      'version_conflict',
    );
    expect(fmErr.details?.currentVersion).toBe(2);

    // reorderTree optimistic locking on folder_meta.version
    const reordered1 = await docs.reorderTree(adminUser, {
      folder: 'guide',
      pages: ['locks', 'intro'],
      expectedVersion: 0,
    });
    expect(reordered1.version).toBe(1);
    expect(reordered1.pages).toEqual(['locks', 'intro', '...']);

    const reorderErr = await expectDocsError(
      docs.reorderTree(adminUser, {
        folder: 'guide',
        pages: ['intro', 'locks'],
        expectedVersion: 0,
      }),
      'version_conflict',
    );
    expect(reorderErr.details?.currentVersion).toBe(1);

    const reordered2 = await docs.reorderTree(adminUser, {
      folder: 'guide',
      pages: ['intro', 'locks'],
      expectedVersion: 1,
    });
    expect(reordered2.version).toBe(2);

    const tree = await docs.getTree(ANONYMOUS_PRINCIPAL, 'guide');
    expect(tree.map((n) => n.name)).toEqual(['intro', 'locks']);
  });

  it('atomically updates both source and target folder_meta on moveDoc and allows recreation after soft delete', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    await docs.createDoc(adminUser, { path: 'main/src/a.mdx', title: 'A', content: 'Doc A' });
    await docs.createDoc(adminUser, { path: 'src/b.mdx', title: 'B', content: 'Doc B' });
    await docs.createDoc(adminUser, { path: 'main/dst/x.mdx', title: 'X', content: 'Doc X' });

    // Seed explicit folder_meta without "..." on dst so ensureListedTx appends moved doc
    await db.insert(schema.folderMeta).values([
      {
        spaceId: DEFAULT_SPACE_ID,
        folder: 'src',
        meta: { title: 'Source', pages: ['a', 'b'] },
        version: 1,
      },
      {
        spaceId: DEFAULT_SPACE_ID,
        folder: 'dst',
        meta: { title: 'Dest', pages: ['x'] },
        version: 1,
      },
    ]);

    const moved = await docs.moveDoc(adminUser, {
      from: 'src/b.mdx',
      to: 'dst/b-moved.mdx',
      expectedVersion: 1,
    });
    expect(moved.path).toBe('dst/b-moved.mdx');
    expect(moved.version).toBe(2);

    const metaRows = await db.select().from(schema.folderMeta);
    const srcMeta = metaRows.find((r) => r.folder === 'src');
    const dstMeta = metaRows.find((r) => r.folder === 'dst');
    expect(srcMeta?.meta.pages).toEqual(['a']);
    expect(srcMeta?.version).toBe(2);
    expect(dstMeta?.meta.pages).toEqual(['x', 'b-moved']);
    expect(dstMeta?.version).toBe(2);

    // Soft delete dst/b-moved.mdx, then recreate the same path with different casing
    const deleted = await docs.deleteDoc(adminUser, {
      path: 'dst/b-moved.mdx',
      expectedVersion: 2,
    });
    expect(deleted.deleted).toBe(true);
    expect(deleted.version).toBe(3);

    const deletedList = await docs.listDeleted(adminUser);
    expect(deletedList.map((d) => d.path)).toContain('dst/b-moved.mdx');

    // Recreate same path with different casing -> succeeds with monotonic version > deleted v3
    const recreated = await docs.createDoc(adminUser, {
      path: 'DST/B-Moved.mdx',
      title: 'Recreated B',
      content: 'Fresh start',
    });
    expect(recreated.version).toBe(4);
    expect(recreated.docId).not.toBe(moved.docId);

    const readNew = await docs.readDoc(ANONYMOUS_PRINCIPAL, 'dst/b-moved.mdx');
    expect(readNew.title).toBe('Recreated B');
  });
});

describe('16 MCP tools end-to-end via InMemoryTransport', () => {
  it('exposes and executes all 16 tools with backward-compatible contracts', async () => {
    const server = createDocsMcpServer(adminApiKey);
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      const toolNames = tools.map((t) => t.name).sort();
      const expectedNames = TOOL_CATALOG.map((t) => t.name).sort();
      expect(toolNames).toEqual(expectedNames);
      expect(toolNames).toHaveLength(20);

      // 1. create_doc
      const c1 = await callMcpTool<{ path: string; version: number }>(client, 'create_doc', {
        path: 'index',
        title: 'Home',
        content: '## Welcome\n\nMCP test home with keyword Xylophone.',
      });
      expect(c1.isError).toBe(false);
      expect(c1.data.path).toBe('index.mdx');

      const c2 = await callMcpTool<{ path: string; version: number }>(client, 'create_doc', {
        path: 'main/mcp/alpha',
        title: 'Alpha Doc',
        content: '## Intro\n\nAlpha content.\n\n## Details\n\nDetails body.',
      });
      expect(c2.isError).toBe(false);

      // 2. get_tree
      const tree = await callMcpTool<{ tree: docs.TreeNode[] }>(client, 'get_tree', {});
      expect(tree.isError).toBe(false);
      expect(tree.data.tree.some((n) => n.name === 'mcp')).toBe(true);

      // 3. list_pages (fumadocs-core/mcp)
      const listPages = await callMcpTool(client, 'list_pages', {});
      expect(listPages.isError).toBe(false);

      // 4. get_page (fumadocs-core/mcp)
      const getPage = await callMcpTool<string>(client, 'get_page', { url: '/docs/main/mcp/alpha' });
      expect(getPage.isError).toBe(false);
      expect(getPage.data).toContain('Alpha content.');

      // 5. get_doc_outline
      const outline = await callMcpTool<{ version: number; outline: Array<{ title: string }> }>(
        client,
        'get_doc_outline',
        { path: 'mcp/alpha' },
      );
      expect(outline.isError).toBe(false);
      expect(outline.data.outline.map((s) => s.title)).toEqual(['Intro', 'Details']);

      // 6. read_doc
      const readDoc = await callMcpTool<{ version: number; content: string }>(client, 'read_doc', {
        path: 'main/mcp/alpha',
      });
      expect(readDoc.isError).toBe(false);
      expect(readDoc.data.content).toContain('Alpha content.');

      // 7. read_section
      const readSec = await callMcpTool<{ content: string }>(client, 'read_section', {
        path: 'mcp/alpha',
        heading: 'Intro',
      });
      expect(readSec.isError).toBe(false);
      expect(readSec.data.content).toBe('Alpha content.');

      // 8. search_docs
      const searched = await callMcpTool<{ hits: Array<{ path: string }> }>(client, 'search_docs', {
        query: 'Xylophone',
      });
      expect(searched.isError).toBe(false);
      expect(searched.data.hits.some((h) => h.path === 'index.mdx')).toBe(true);

      // 9. patch_section
      const patched = await callMcpTool<{ version: number }>(client, 'patch_section', {
        path: 'mcp/alpha',
        heading: 'Intro',
        content: 'Appended line.',
        mode: 'append',
        expectedVersion: 1,
      });
      expect(patched.isError).toBe(false);
      expect(patched.data.version).toBe(2);

      // 10. replace_doc
      const replaced = await callMcpTool<{ version: number }>(client, 'replace_doc', {
        path: 'mcp/alpha',
        content: docContent('Alpha Replaced', '## Intro\n\nFull replace.'),
        expectedVersion: 2,
      });
      expect(replaced.isError).toBe(false);
      expect(replaced.data.version).toBe(3);

      // 11. update_frontmatter
      const fm = await callMcpTool<{ version: number }>(client, 'update_frontmatter', {
        path: 'mcp/alpha',
        set: { description: 'FM updated' },
        expectedVersion: 3,
      });
      expect(fm.isError).toBe(false);
      expect(fm.data.version).toBe(4);

      // 12. reorder_tree (with expectedVersion + conflict check)
      const reorderOk = await callMcpTool<{ version: number; pages: string[] }>(client, 'reorder_tree', {
        folder: 'mcp',
        pages: ['alpha'],
        expectedVersion: 0,
      });
      expect(reorderOk.isError).toBe(false);
      expect(reorderOk.data.version).toBe(1);

      const reorderConflict = await callMcpTool<{ error: string; currentVersion: number }>(
        client,
        'reorder_tree',
        { folder: 'mcp', pages: ['alpha'], expectedVersion: 0 },
      );
      expect(reorderConflict.isError).toBe(true);
      expect(reorderConflict.data.error).toBe('version_conflict');
      expect(reorderConflict.data.currentVersion).toBe(1);

      // 13. move_doc
      const moved = await callMcpTool<{ path: string; version: number }>(client, 'move_doc', {
        from: 'mcp/alpha',
        to: 'mcp/beta',
        expectedVersion: 4,
      });
      expect(moved.isError).toBe(false);
      expect(moved.data.path).toBe('mcp/beta.mdx');
      expect(moved.data.version).toBe(5);

      // 14. list_revisions
      const revs = await callMcpTool<{ revisions: Array<{ version: number }> }>(client, 'list_revisions', {
        path: 'mcp/beta',
      });
      expect(revs.isError).toBe(false);
      expect(revs.data.revisions).toHaveLength(5);

      // 15. delete_doc
      const del = await callMcpTool<{ deleted: boolean; version: number }>(client, 'delete_doc', {
        path: 'mcp/beta',
        expectedVersion: 5,
      });
      expect(del.isError).toBe(false);
      expect(del.data.deleted).toBe(true);

      // 16. restore_revision
      const restored = await callMcpTool<{ version: number }>(client, 'restore_revision', {
        path: 'mcp/beta',
        version: 1,
        expectedVersion: 6,
      });
      expect(restored.isError).toBe(false);
      expect(restored.data.version).toBe(7);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('enforces API key pathPrefixes and Key ∩ Creator scope intersection', async () => {
    await docs.createDoc(adminUser, { path: 'main/mcp/allowed.mdx', title: 'Allowed', content: 'MCP doc' });
    await docs.createDoc(adminUser, { path: 'main/ai/blocked.mdx', title: 'Blocked', content: 'AI doc' });

    const server = createDocsMcpServer(scopedMemberApiKey);
    const client = new Client({ name: 'scoped-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const okRead = await callMcpTool(client, 'read_doc', { path: 'mcp/allowed' });
      expect(okRead.isError).toBe(false);

      const deniedRead = await callMcpTool<{ error: string }>(client, 'read_doc', { path: 'ai/blocked' });
      expect(deniedRead.isError).toBe(true);
      expect(deniedRead.data.error).toBe('forbidden');

      // Member's API key had 'admin' in input scopes, intersected out by Key ∩ Creator
      const deniedRestore = await callMcpTool<{ error: string }>(client, 'restore_revision', {
        path: 'mcp/allowed',
        version: 1,
      });
      expect(deniedRestore.isError).toBe(true);
      expect(deniedRestore.data.error).toBe('forbidden');
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe('P0 security: mandatory principal & private/internal space isolation', () => {
  it('requires principal in buildSource and completely isolates private & internal spaces across source, search, and llms', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    // Create a private space and an internal space alongside public `main`
    await db.insert(schema.spaces).values([
      {
        id: 'space_secret',
        slug: 'secret',
        name: 'Secret Space',
        description: 'Top secret docs',
        visibility: 'private',
        version: 1,
      },
      {
        id: 'space_team',
        slug: 'team',
        name: 'Team Internal',
        description: 'Internal docs',
        visibility: 'internal',
        version: 1,
      },
    ]);
    await db.insert(schema.spaceStats).values([
      { spaceId: 'space_secret', version: 1, docCount: 0, revisionCount: 0, mcpCallCount: 0, contentSignature: '' },
      { spaceId: 'space_team', version: 1, docCount: 0, revisionCount: 0, mcpCallCount: 0, contentSignature: '' },
    ]);
    await db.insert(schema.spaceMembers).values([
      { spaceId: 'space_secret', userId: adminUser.userId, role: 'admin' },
      { spaceId: 'space_team', userId: adminUser.userId, role: 'admin' },
    ]);

    await docs.createDoc(adminUser, {
      path: 'main/index.mdx',
      title: 'Public Home',
      content: '## Public\n\nPublicSunshine content.',
    });
    await docs.createDoc(adminUser, {
      path: 'team/handbook.mdx',
      title: 'Team Handbook',
      content: '## Internal\n\nInternalCobalt roadmap.',
    });
    await docs.createDoc(adminUser, {
      path: 'secret/vault.mdx',
      title: 'Secret Vault',
      content: '## Classified\n\nSecretObsidian nuclear launch code.',
    });

    // Runtime guard: calling buildSource without principal rejects
    await expectDocsError(buildSource(undefined as unknown as Principal), 'unauthorized');

    // 1. Anonymous user: only sees public `main`; private & internal return 404 (not_found)
    await expectDocsError(buildSource(ANONYMOUS_PRINCIPAL, 'secret'), 'not_found');
    await expectDocsError(buildSource(ANONYMOUS_PRINCIPAL, 'team'), 'not_found');
    await expectDocsError(docs.readDoc(ANONYMOUS_PRINCIPAL, 'secret/vault.mdx'), 'not_found');
    await expectDocsError(docs.getTree(ANONYMOUS_PRINCIPAL, 'secret'), 'not_found');
    await expectDocsError(docs.getSpaceStats(ANONYMOUS_PRINCIPAL, 'secret'), 'not_found');
    await expectDocsError(serveLlmsMarkdown(ANONYMOUS_PRINCIPAL, ['docs', 'secret', 'vault.md']), 'not_found');

    const anonMainSource = await buildSource(ANONYMOUS_PRINCIPAL, 'main');
    expect(anonMainSource.getPages().map((p) => p.url)).toEqual(['/docs/main']);
    const anonMeta = getSourceMeta(anonMainSource);
    expect(anonMeta?.spaceSlug).toBe('main');
    expect(anonMeta?.principalScopeKey).toContain('anon|');

    const anonSearchSecret = await searchServer(anonMainSource).search('SecretObsidian');
    expect(anonSearchSecret).toHaveLength(0);
    const anonSearchPublic = await searchServer(anonMainSource).search('PublicSunshine');
    expect(anonSearchPublic.length).toBeGreaterThan(0);

    const anonLlmsIndex = await (await serveLlmsText(ANONYMOUS_PRINCIPAL, 'index')).text();
    const anonLlmsFull = await (await serveLlmsText(ANONYMOUS_PRINCIPAL, 'full')).text();
    expect(anonLlmsIndex).toContain('Public Home');
    expect(anonLlmsIndex).not.toContain('Secret Vault');
    expect(anonLlmsIndex).not.toContain('Team Handbook');
    expect(anonLlmsFull).toContain('PublicSunshine');
    expect(anonLlmsFull).not.toContain('SecretObsidian');
    expect(anonLlmsFull).not.toContain('InternalCobalt');

    // Legacy & canonical markdown serving for public main
    const legacyRootMd = await serveLlmsMarkdown(ANONYMOUS_PRINCIPAL, ['docs.md']);
    expect(legacyRootMd.status).toBe(200);
    expect(await legacyRootMd.text()).toContain('PublicSunshine');

    const canonicalRootMd = await serveLlmsMarkdown(ANONYMOUS_PRINCIPAL, ['docs', 'main.md']);
    expect(canonicalRootMd.status).toBe(200);
    expect(await canonicalRootMd.text()).toContain('PublicSunshine');

    // 2. Logged-in member: sees `main` (public) and `team` (internal), NOT `secret` (private)
    await expectDocsError(buildSource(memberUser, 'secret'), 'not_found');
    const memberTeamSource = await buildSource(memberUser, 'team');
    expect(memberTeamSource.getPages().map((p) => p.url)).toEqual(['/docs/team/handbook']);

    const memberLlmsFull = await (await serveLlmsText(memberUser, 'full')).text();
    expect(memberLlmsFull).toContain('PublicSunshine');
    expect(memberLlmsFull).toContain('InternalCobalt');
    expect(memberLlmsFull).not.toContain('SecretObsidian');

    // 3. Admin user: sees `main`, `team`, AND `secret`
    const adminSecretSource = await buildSource(adminUser, 'secret');
    expect(adminSecretSource.getPages().map((p) => p.url)).toEqual(['/docs/secret/vault']);
    const adminSecretHits = await searchServer(adminSecretSource).search('SecretObsidian');
    expect(adminSecretHits.length).toBeGreaterThan(0);

    const adminLlmsFull = await (await serveLlmsText(adminUser, 'full')).text();
    expect(adminLlmsFull).toContain('PublicSunshine');
    expect(adminLlmsFull).toContain('InternalCobalt');
    expect(adminLlmsFull).toContain('SecretObsidian');

    const adminSecretMd = await serveLlmsMarkdown(adminUser, ['docs', 'secret', 'vault.md']);
    expect(adminSecretMd.status).toBe(200);
    expect(await adminSecretMd.text()).toContain('SecretObsidian');

    // 4. Search cache invalidation on space version bump
    await docs.replaceDoc(adminUser, {
      path: 'secret/vault.mdx',
      content: docContent('Secret Vault v2', '## Classified\n\nNewQuartzToken rotated.'),
      expectedVersion: 1,
    });
    const refreshedSecretSource = await buildSource(adminUser, 'secret');
    expect(getSourceMeta(refreshedSecretSource)?.spaceVersion).toBeGreaterThan(
      getSourceMeta(adminSecretSource)?.spaceVersion ?? 0,
    );
    const refreshedHits = await searchServer(refreshedSecretSource).search('NewQuartzToken');
    expect(refreshedHits.length).toBeGreaterThan(0);

    // 5. Cross-space moveDoc is strictly forbidden in v0.3 so private revision history can never leak into public spaces
    const crossSpaceErr = await expectDocsError(
      docs.moveDoc(adminUser, {
        from: 'secret/vault.mdx',
        to: 'main/declassified.mdx',
        expectedVersion: 2,
      }),
      'bad_request',
    );
    expect(crossSpaceErr.status).toBe(400);
    expect(crossSpaceErr.message).toBe('Cannot move documents across spaces');
    // Original document remains intact in `secret`
    const stillInSecret = await docs.readDoc(adminUser, 'secret/vault.mdx');
    expect(stillInSecret.version).toBe(2);
  });
});

describe('Issue #5 source ancestor ACL isolation', () => {
  it('removes children of an unreadable restricted parent from source, search, and llms', async () => {
    const parent = await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'acl-source-parent.mdx',
      title: 'Restricted Parent',
      content: docContent('Restricted Parent', 'ParentOnlyMarker'),
    });
    const child = await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'acl-source-parent/child.mdx',
      parentId: parent.docId,
      title: 'Hidden Child',
      content: docContent('Hidden Child', 'HiddenChildMarker'),
    });
    const db = await ensureDbReady();
    const [space] = await db
      .select()
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID))
      .limit(1);
    await updatePageAccess(
      db,
      ownerUser,
      space,
      'owner',
      { id: parent.docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit', path: parent.path },
      { accessMode: 'restricted', grants: [] },
    );

    const memberSource = await buildSource(memberUser, 'main');
    const visiblePaths = memberSource.getPages().map((page) => page.data.summary.path);
    expect(visiblePaths).not.toContain(parent.path);
    expect(visiblePaths).not.toContain(child.path);
    expect(await searchServer(memberSource).search('HiddenChildMarker')).toHaveLength(0);

    const llms = await (await serveLlmsText(memberUser, 'full', 'main')).text();
    expect(llms).not.toContain('Restricted Parent');
    expect(llms).not.toContain('HiddenChildMarker');
    await expectDocsError(
      serveLlmsMarkdown(memberUser, ['docs', 'main', 'acl-source-parent', 'child.md']),
      'not_found',
    );
  });
});

describe('Wave R2B hardening: stem conflict, strict meta, prefix case bypass, side-channel, monotonic version, NUL, MCP', () => {
  it('blocks same-stem .md/.mdx conflicts in createDoc and moveDoc with 409 already_exists, and preserves both foo.mdx and foo/index.mdx in buildSource', async () => {
    await docs.createDoc(adminUser, {
      path: 'main/dup/a.md',
      title: 'Dup MD',
      content: 'Markdown doc.',
    });
    await docs.createDoc(adminUser, {
      path: 'dup/other.mdx',
      title: 'Other MDX',
      content: 'Other doc.',
    });

    // createDoc same stem with .mdx -> 409 already_exists
    const createErr = await expectDocsError(
      docs.createDoc(adminUser, {
        path: 'dup/a.mdx',
        title: 'Dup MDX',
        content: 'Conflicting mdx.',
      }),
      'already_exists',
    );
    expect(createErr.status).toBe(409);

    // createDoc mixed case stem -> 409 already_exists
    const createCaseErr = await expectDocsError(
      docs.createDoc(adminUser, {
        path: 'DUP/A.mdx',
        title: 'Dup Case',
        content: 'Conflicting case.',
      }),
      'already_exists',
    );
    expect(createCaseErr.status).toBe(409);

    // moveDoc onto existing stem -> 409 already_exists
    const moveErr = await expectDocsError(
      docs.moveDoc(adminUser, {
        from: 'dup/other.mdx',
        to: 'dup/a.mdx',
        expectedVersion: 1,
      }),
      'already_exists',
    );
    expect(moveErr.status).toBe(409);

    // Fumadocs natively supports coexisting `foo.mdx` and `foo/index.mdx` without dropping either page
    await docs.createDoc(adminUser, {
      path: 'foo.mdx',
      title: 'Foo Page',
      content: '## Foo\n\nTop-level foo page.',
    });
    await docs.createDoc(adminUser, {
      path: 'main/foo/index.mdx',
      title: 'Foo Folder Index',
      content: '## Foo Index\n\nNested foo/index page.',
    });

    const source = await buildSource(ANONYMOUS_PRINCIPAL, 'main');
    const pages = source.getPages();
    const pagePaths = pages.map((p) => p.data.summary.path);
    expect(pagePaths).toContain('foo.mdx');
    expect(pagePaths).toContain('foo/index.mdx');

    const fooPage = pages.find((p) => p.data.summary.path === 'foo.mdx');
    const fooIndexPage = pages.find((p) => p.data.summary.path === 'foo/index.mdx');
    expect(fooPage?.url).toBe('/docs/main/foo');
    expect(fooIndexPage?.url).toBe('/docs/main/foo/index');

    const llmsTxt = await (await serveLlmsText(ANONYMOUS_PRINCIPAL, 'index')).text();
    expect(llmsTxt).toContain('Foo Page');
    expect(llmsTxt).toContain('Foo Folder Index');
  });

  it('validates folder_meta strictly with Fumadocs-compatible FolderMetaSchema and sanitizes corrupt DB meta in buildSource without 500', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    // Malformed types, unknown keys, bare URLs, NUL/control chars, and dangerous schemes must be rejected
    expect(FolderMetaSchema.safeParse({ pages: [1] }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ pages: [123] }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ pages: 5 }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ title: 123 }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ root: 123 }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ collapsible: 'yes' }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ pages: ['[x](javascript:alert(1))'] }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ pages: ['[x](JaVaScRiPt:alert(1))'] }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ pages: ['[x](  java script:alert(1))'] }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ pages: ['external:[x](javascript:alert(1))'] }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ pages: ['[x](external:javascript:alert(1))'] }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ pages: ['[x](data:text/html,<script>alert(1)</script>)'] }).success).toBe(
      false,
    );
    expect(FolderMetaSchema.safeParse({ pages: ['[x](external:data:text/html,hi)'] }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ pages: ['[x](vbscript:msgbox(1))'] }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ pages: ['[x](external:vbscript:msgbox(1))'] }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ pages: ['[x](//evil.example/x)'] }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ pages: ['http://evil.example/x'] }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ title: 'bad\0title' }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ title: 'bad\nline' }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ root: 'bad\0root' }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ pages: ['good\0bad'] }).success).toBe(false);
    expect(FolderMetaSchema.safeParse({ unknownKey: true }).success).toBe(false);

    // All legal Fumadocs meta.json features must be accepted
    const validFumadocsMeta = {
      title: 'Docs',
      description: 'Section',
      icon: 'book',
      root: 'Documentation',
      defaultOpen: true,
      collapsible: true,
      pages: [
        'index',
        'sub/page',
        '(guides)',
        '(getting-started)/intro',
        '---',
        '---Guides---',
        '---[Book]Guides---',
        '---API (v2)---',
        '---Guide: intro---',
        '---指南 (v2): 快速开始---',
        '[GitHub](https://github.com/caspianchan31/nextStian)',
        '[Docs](http://localhost:3000/docs)',
        '[Guide](/docs/main/intro)',
        '[Book][GitHub](https://github.com/caspianchan31/nextStian)',
        '[Book][Guide](/docs/main/intro)',
        'external:[GitHub](https://github.com/caspianchan31/nextStian)',
        'external:[Book][GitHub](https://github.com/caspianchan31/nextStian)',
        '[GitHub](external:https://github.com/caspianchan31/nextStian)',
        '...',
        'z...a',
        '...extra',
        '...(guides)',
        '!draft',
        '!(internal)',
      ],
    };
    expect(FolderMetaSchema.safeParse(validFumadocsMeta).success).toBe(true);
    expect(validateFolderMeta(validFumadocsMeta)).toEqual(validFumadocsMeta);
    expect(sanitizeFolderMeta(validFumadocsMeta)).toEqual(validFumadocsMeta);
    expect(FolderMetaSchema.safeParse({ root: true, collapsible: false }).success).toBe(true);

    expect(() => validateFolderMeta({ pages: [123] })).toThrow(DocsError);
    expect(() => validateFolderMeta({ pages: ['[x](javascript:alert(1))'] })).toThrow(DocsError);

    // sanitizeFolderMeta drops corrupt values without throwing and matches validateFolderMeta legality
    expect(
      sanitizeFolderMeta({
        title: { bad: true },
        description: 'ok\0bad',
        root: 'DocsRoot',
        collapsible: true,
        pages: [
          123,
          'good',
          '(group)',
          '[GitHub](https://github.com/caspianchan31/nextStian)',
          '[Guide](/docs/main/intro)',
          '---[Book]API (v2): intro---',
          '[x](javascript:alert(1))',
          '[x](external:data:text/html,xss)',
          '[x](vbscript:msgbox(1))',
          'http://evil',
          '...',
        ],
        evil: 'drop-me',
      }),
    ).toEqual({
      root: 'DocsRoot',
      collapsible: true,
      pages: [
        'good',
        '(group)',
        '[GitHub](https://github.com/caspianchan31/nextStian)',
        '[Guide](/docs/main/intro)',
        '---[Book]API (v2): intro---',
        '...',
      ],
    });
    expect(sanitizeFolderMeta({ root: 123, collapsible: 'nope', pages: [123] })).toEqual({});
    expect(sanitizeFolderMeta({ pages: 5 })).toEqual({});

    // Insert corrupt folder_meta rows directly into DB and verify buildSource + llms + search succeed
    await docs.createDoc(adminUser, {
      path: 'main/brk/page.mdx',
      title: 'Healthy Page',
      content: '## Body\n\nStill works.',
    });
    await db.insert(schema.folderMeta).values([
      {
        spaceId: DEFAULT_SPACE_ID,
        folder: '',
        meta: { title: 'Main', pages: ['brk', '[x](javascript:alert(1))', 123 as unknown as string] },
        version: 1,
      },
      {
        spaceId: DEFAULT_SPACE_ID,
        folder: 'brk',
        meta: { pages: [123] } as unknown as Record<string, unknown>,
        version: 1,
      },
    ]);

    const source = await buildSource(ANONYMOUS_PRINCIPAL, 'main');
    expect(source.getPages().map((p) => p.url)).toContain('/docs/main/brk/page');
    const llmsTxt = await (await serveLlmsText(ANONYMOUS_PRINCIPAL, 'index')).text();
    expect(llmsTxt).toContain('Healthy Page');
    expect(llmsTxt).not.toContain('javascript:alert');

    // reorderTree also rejects link injection with 400 bad_request
    const reorderBad = await expectDocsError(
      docs.reorderTree(adminUser, {
        folder: 'brk',
        pages: ['[x](javascript:alert(1))'],
      }),
      'bad_request',
    );
    expect(reorderBad.status).toBe(400);
  });

  it('prevents API key pathPrefix case-bypass via lower(path) lookup across all read/write/move/revision operations', async () => {
    await docs.createDoc(adminUser, {
      path: 'main/Team/secret.mdx',
      title: 'Team Secret',
      content: '## Private\n\nTop secret team info.',
    });

    const lowercaseTeamKey = createApiKeyPrincipal({
      keyId: 'key_team_lower',
      keyName: 'Lowercase Team Bot',
      userId: adminUser.userId,
      userRole: 'admin',
      scopes: ['admin'],
      pathPrefixes: ['team'],
    });

    // Attempting to access DB row `Team/secret.mdx` via lowercase `team/secret` must be 403 forbidden
    expect((await expectDocsError(docs.readDoc(lowercaseTeamKey, 'team/secret'), 'forbidden')).status).toBe(403);
    expect((await expectDocsError(docs.getOutline(lowercaseTeamKey, 'team/secret'), 'forbidden')).status).toBe(403);
    expect(
      (await expectDocsError(docs.readSection(lowercaseTeamKey, 'team/secret', 'Private'), 'forbidden')).status,
    ).toBe(403);
    expect(
      (
        await expectDocsError(
          docs.patchSection(lowercaseTeamKey, {
            path: 'team/secret',
            heading: 'Private',
            content: 'Hijacked',
            expectedVersion: 1,
          }),
          'forbidden',
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await expectDocsError(
          docs.replaceDoc(lowercaseTeamKey, {
            path: 'team/secret',
            content: docContent('Hijacked', 'Overwritten'),
            expectedVersion: 1,
          }),
          'forbidden',
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await expectDocsError(
          docs.updateFrontmatter(lowercaseTeamKey, {
            path: 'team/secret',
            set: { title: 'Hijacked' },
          }),
          'forbidden',
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await expectDocsError(
          docs.moveDoc(lowercaseTeamKey, {
            from: 'team/secret',
            to: 'team/stolen',
          }),
          'forbidden',
        )
      ).status,
    ).toBe(403);
    expect(
      (await expectDocsError(docs.deleteDoc(lowercaseTeamKey, { path: 'team/secret' }), 'forbidden')).status,
    ).toBe(403);
    expect((await expectDocsError(docs.listRevisions(lowercaseTeamKey, 'team/secret'), 'forbidden')).status).toBe(403);
    expect(
      (await expectDocsError(docs.getRevision(lowercaseTeamKey, 'team/secret', 1), 'forbidden')).status,
    ).toBe(403);
    expect(
      (
        await expectDocsError(
          docs.restoreRevision(lowercaseTeamKey, { path: 'team/secret', version: 1 }),
          'forbidden',
        )
      ).status,
    ).toBe(403);

    // Ensure the document was untouched
    const intact = await docs.readDoc(adminUser, 'Team/secret.mdx');
    expect(intact.version).toBe(1);
    expect(intact.content).toContain('Top secret team info.');
  });

  it('eliminates private space existence side-channels between invisible space "vault" and nonexistent "no-such-space"', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    await db.insert(schema.spaces).values({
      id: 'space_vault',
      slug: 'vault',
      name: 'Vault',
      description: 'Private vault',
      visibility: 'private',
      version: 1,
    });
    await db.insert(schema.spaceStats).values({
      spaceId: 'space_vault',
      version: 1,
      docCount: 0,
      revisionCount: 0,
      mcpCallCount: 0,
      contentSignature: '',
    });
    await db.insert(schema.spaceMembers).values({
      spaceId: 'space_vault',
      userId: adminUser.userId,
      role: 'admin',
    });
    await docs.createDoc(adminUser, {
      path: 'vault/secret.mdx',
      title: 'Vault Secret',
      content: 'Classified.',
    });

    // Visible space slugs & route parsing treat vault identically to no-such-space for anonymous callers
    const anonVisible = await docs.listVisibleSpaceSlugs(ANONYMOUS_PRINCIPAL, db);
    expect(anonVisible).not.toContain('vault');
    expect(parseDocsRouteSlug(['vault'], anonVisible)).toEqual({
      spaceSlug: 'main',
      docSlug: ['vault'],
      hasExplicitSpace: false,
    });
    expect(parseDocsRouteSlug(['no-such-space'], anonVisible)).toEqual({
      spaceSlug: 'main',
      docSlug: ['no-such-space'],
      hasExplicitSpace: false,
    });

    // Service layer returns identical 404 code & message for vault vs no-such-space
    const readVault = await expectDocsError(docs.readDoc(ANONYMOUS_PRINCIPAL, 'vault/secret'), 'not_found');
    const readMissing = await expectDocsError(
      docs.readDoc(ANONYMOUS_PRINCIPAL, 'no-such-space/secret'),
      'not_found',
    );
    expect(readVault.status).toBe(404);
    expect(readMissing.status).toBe(404);
    expect(readVault.message).toBe(readMissing.message);
    expect(readVault.message).toBe(docs.NOT_FOUND_MESSAGE);

    const treeVault = await expectDocsError(docs.getTree(ANONYMOUS_PRINCIPAL, 'vault'), 'not_found');
    const treeMissing = await expectDocsError(docs.getTree(ANONYMOUS_PRINCIPAL, 'no-such-space'), 'not_found');
    expect(treeVault.message).toBe(treeMissing.message);

    const statsVault = await expectDocsError(docs.getSpaceStats(ANONYMOUS_PRINCIPAL, 'vault'), 'not_found');
    const statsMissing = await expectDocsError(
      docs.getSpaceStats(ANONYMOUS_PRINCIPAL, 'no-such-space'),
      'not_found',
    );
    expect(statsVault.message).toBe(statsMissing.message);

    const llmsVault = await expectDocsError(
      serveLlmsMarkdown(ANONYMOUS_PRINCIPAL, ['docs', 'vault', 'secret.md']),
      'not_found',
    );
    const llmsMissing = await expectDocsError(
      serveLlmsMarkdown(ANONYMOUS_PRINCIPAL, ['docs', 'no-such-space', 'secret.md']),
      'not_found',
    );
    expect(llmsVault.message).toBe(llmsMissing.message);

    // MCP layer returns identical error code & message for vault vs no-such-space
    const memberReadKey = createApiKeyPrincipal({
      keyId: 'key_member_sidechannel',
      keyName: 'Member Reader',
      userId: memberUser.userId,
      userRole: 'member',
      scopes: ['read'],
      pathPrefixes: [''],
    });
    const server = createDocsMcpServer(memberReadKey);
    const client = new Client({ name: 'sidechannel-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const mcpReadVault = await callMcpTool<{ error: string; message: string }>(client, 'read_doc', {
        path: 'vault/secret',
      });
      const mcpReadMissing = await callMcpTool<{ error: string; message: string }>(client, 'read_doc', {
        path: 'no-such-space/secret',
      });
      expect(mcpReadVault.isError).toBe(true);
      expect(mcpReadMissing.isError).toBe(true);
      expect(mcpReadVault.data).toEqual(mcpReadMissing.data);

      const mcpGetPageVault = await callMcpTool<{ error: string; message: string }>(client, 'get_page', {
        url: '/docs/vault/secret',
      });
      const mcpGetPageMissing = await callMcpTool<{ error: string; message: string }>(client, 'get_page', {
        url: '/docs/no-such-space/secret',
      });
      expect(mcpGetPageVault.isError).toBe(true);
      expect(mcpGetPageMissing.isError).toBe(true);
      expect(mcpGetPageVault.data).toEqual(mcpGetPageMissing.data);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('monotonically increases version when recreating a path after delete so stale expectedVersion: 1 fails', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    // Case 1: soft-deleted v1 row directly in DB -> recreated starts at v2
    const v1 = await docs.createDoc(adminUser, {
      path: 'main/mono/direct.mdx',
      title: 'Direct v1',
      content: 'Original v1.',
    });
    expect(v1.version).toBe(1);
    await db
      .update(schema.documents)
      .set({ deletedAt: new Date() })
      .where(eq(schema.documents.id, v1.docId));

    const recreatedV2 = await docs.createDoc(adminUser, {
      path: 'main/mono/direct.mdx',
      title: 'Direct recreated',
      content: 'Fresh v2.',
    });
    expect(recreatedV2.version).toBe(2);

    const staleDirectErr = await expectDocsError(
      docs.replaceDoc(adminUser, {
        path: 'mono/direct.mdx',
        content: docContent('Stale Overwrite', 'Should fail'),
        expectedVersion: 1,
      }),
      'version_conflict',
    );
    expect(staleDirectErr.details?.currentVersion).toBe(2);

    // Case 2: standard createDoc (v1) -> deleteDoc (v2) -> createDoc (v3) -> stale expectedVersion: 1 fails
    const created = await docs.createDoc(adminUser, {
      path: 'main/mono/lifecycle.mdx',
      title: 'Lifecycle v1',
      content: 'Initial.',
    });
    expect(created.version).toBe(1);

    const deleted = await docs.deleteDoc(adminUser, {
      path: 'mono/lifecycle.mdx',
      expectedVersion: 1,
    });
    expect(deleted.version).toBe(2);

    const recreated = await docs.createDoc(adminUser, {
      path: 'main/mono/lifecycle.md', // same stem, different extension
      title: 'Lifecycle Recreated',
      content: 'Recreated.',
    });
    expect(recreated.version).toBe(3);

    const staleErr = await expectDocsError(
      docs.replaceDoc(adminUser, {
        path: 'mono/lifecycle.md',
        content: docContent('Stale', 'Should fail'),
        expectedVersion: 1,
      }),
      'version_conflict',
    );
    expect(staleErr.details?.currentVersion).toBe(3);
  });

  it('rejects NUL bytes in path, title, YAML-escaped frontmatter, body, and summary with 400 bad_request', async () => {
    expect(
      (
        await expectDocsError(
          docs.createDoc(adminUser, { path: 'bad\0path.mdx', title: 'Ok', content: 'Body' }),
          'bad_request',
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await expectDocsError(
          docs.createDoc(adminUser, { path: 'nulcheck/title.mdx', title: 'Bad\0Title', content: 'Body' }),
          'bad_request',
        )
      ).status,
    ).toBe(400);

    // YAML escaped \0 in frontmatter title (P2-6 regression)
    expect(
      (
        await expectDocsError(
          docs.createDoc(adminUser, {
            path: 'main/nulcheck/yaml-escape.mdx',
            content: '---\ntitle: "a\\0b"\n---\n\nHello\n',
          }),
          'bad_request',
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await expectDocsError(
          docs.createDoc(adminUser, { path: 'main/nulcheck/body.mdx', title: 'Ok', content: 'Body with \0 nul' }),
          'bad_request',
        )
      ).status,
    ).toBe(400);

    await docs.createDoc(adminUser, { path: 'main/nulcheck/ok.mdx', title: 'Ok', content: 'Clean body.' });
    expect(
      (
        await expectDocsError(
          docs.replaceDoc(adminUser, {
            path: 'nulcheck/ok.mdx',
            content: docContent('Ok', 'Still clean.'),
            expectedVersion: 1,
            summary: 'bad\0summary',
          }),
          'bad_request',
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await expectDocsError(
          docs.updateFrontmatter(adminUser, {
            path: 'nulcheck/ok.mdx',
            set: { description: 'bad\0desc' },
          }),
          'bad_request',
        )
      ).status,
    ).toBe(400);
  });

  it('supports backward-compatible legacy URLs in MCP get_page (/docs and /docs/mcp/overview)', async () => {
    await docs.createDoc(adminUser, {
      path: 'index.mdx',
      title: 'Home',
      content: '## Welcome\n\nLegacy root content.',
    });
    await docs.createDoc(adminUser, {
      path: 'main/mcp/overview.mdx',
      title: 'MCP Overview',
      content: '## Protocol\n\nLegacy overview content.',
    });

    const server = createDocsMcpServer(adminApiKey);
    const client = new Client({ name: 'compat-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const legacyOverview = await callMcpTool<string>(client, 'get_page', { url: '/docs/mcp/overview' });
      expect(legacyOverview.isError).toBe(false);
      expect(legacyOverview.data).toContain('Legacy overview content.');

      const canonicalOverview = await callMcpTool<string>(client, 'get_page', {
        url: '/docs/main/mcp/overview',
      });
      expect(canonicalOverview.isError).toBe(false);
      expect(canonicalOverview.data).toContain('Legacy overview content.');

      const legacyRoot = await callMcpTool<string>(client, 'get_page', { url: '/docs' });
      expect(legacyRoot.isError).toBe(false);
      expect(legacyRoot.data).toContain('Legacy root content.');

      const legacyMd = await callMcpTool<string>(client, 'get_page', { url: '/docs/mcp/overview.md' });
      expect(legacyMd.isError).toBe(false);
      expect(legacyMd.data).toContain('Legacy overview content.');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('sets Cache-Control: private, no-store on /api/mcp responses (tools/list, tools/call, 401, 403)', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    const issued = await issueKey(adminUser, {
      name: 'MCP Header Test Key',
      scopes: ['read', 'write'],
      pathPrefixes: ['content/docs/*'],
      writeMode: 'direct',
    });
    await docs.createDoc(adminUser, {
      path: 'main/mcp/overview.mdx',
      title: 'Overview',
      content: 'MCP cache header test.',
    });

    // 403 untrusted host
    const res403 = await mcpPost(
      new Request('http://evil.example/api/mcp', {
        method: 'POST',
        headers: { host: 'evil.example', 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    expect(res403.status).toBe(403);
    expect(res403.headers.get('cache-control')).toBe('private, no-store');

    // 401 missing auth
    const res401 = await mcpPost(
      new Request('http://127.0.0.1:3000/api/mcp', {
        method: 'POST',
        headers: { host: '127.0.0.1:3000', 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    expect(res401.status).toBe(401);
    expect(res401.headers.get('cache-control')).toBe('private, no-store');

    // 200 tools/list
    const resList = await mcpPost(
      new Request('http://127.0.0.1:3000/api/mcp', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          authorization: `Bearer ${issued.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
    );
    expect(resList.status).toBe(200);
    expect(resList.headers.get('cache-control')).toBe('private, no-store');
    expect(await resList.text()).toContain('read_doc');

    // 200 tools/call
    const resCall = await mcpPost(
      new Request('http://127.0.0.1:3000/api/mcp', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          authorization: `Bearer ${issued.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'read_doc', arguments: { path: 'mcp/overview' } },
        }),
      }),
    );
    expect(resCall.status).toBe(200);
    expect(resCall.headers.get('cache-control')).toBe('private, no-store');
    expect(await resCall.text()).toContain('MCP cache header test.');
  });

  it('sanitizes server error logs with sanitizeErrorForLog in MCP server and all llms* routes without leaking SQL params', async () => {
    const root = process.cwd();
    const filesToCheck = [
      'lib/mcp/server.ts',
      'app/llms.txt/route.ts',
      'app/llms-full.txt/route.ts',
      'app/llms.mdx/[...path]/route.ts',
    ];
    for (const relPath of filesToCheck) {
      const src = readFileSync(path.join(root, relPath), 'utf8');
      expect(src).toContain('sanitizeErrorForLog');
      expect(src).not.toMatch(/console\.error\([^)]*,\s*error\s*\)/);
    }

    // Runtime verification: ensure unexpected DB errors with `params:` do not leak document content into console.error
    const leakedSecret = 'TOP_SECRET_DOC_BODY_SHOULD_NEVER_BE_LOGGED';
    const fakePgError = new Error(
      `Failed query: insert into documents (content) values ($1)\nparams: ["${leakedSecret}"]`,
    );
    const readSpy = vi.spyOn(docs, 'readDoc').mockRejectedValueOnce(fakePgError);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const server = createDocsMcpServer(adminApiKey);
    const client = new Client({ name: 'log-sanitize-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const res = await callMcpTool<{ error: string }>(client, 'read_doc', { path: 'mcp/overview' });
      expect(res.isError).toBe(true);
      expect(res.data.error).toBe('internal_error');
      expect(errSpy).toHaveBeenCalledTimes(1);
      const logged = errSpy.mock.calls[0].map((v) => String(v)).join(' ');
      expect(logged).toContain('Database query failed');
      expect(logged).not.toContain(leakedSecret);
      expect(logged).not.toContain('params:');
    } finally {
      readSpy.mockRestore();
      errSpy.mockRestore();
      await client.close();
      await server.close();
    }

    // Verify all llms route handlers are wired and return 200 on normal requests
    await docs.createDoc(adminUser, {
      path: 'index.mdx',
      title: 'LLMs Home',
      content: '## Welcome\n\nLLMs route check.',
    });
    const llmsRes = await llmsGet(new Request('http://127.0.0.1:3000/llms.txt'));
    expect(llmsRes.status).toBe(200);
    const llmsFullRes = await llmsFullGet(new Request('http://127.0.0.1:3000/llms-full.txt'));
    expect(llmsFullRes.status).toBe(200);
    const llmsMdxRes = await llmsMdxGet(new Request('http://127.0.0.1:3000/llms.mdx/docs.md'), {
      params: Promise.resolve({ path: ['docs.md'] }),
    } as never);
    expect(llmsMdxRes.status).toBe(200);
  });
});

describe('v0.3 Wave 2B: live space_members RBAC, allow_mcp_write, multi-space search/llms/MCP & anonymous desensitization', () => {
  it('enforces real-time Key ∩ Creator space intersection: demotion to editor/viewer -> 403, removal from private space -> 404', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    const engLead = createUserPrincipal({
      id: 'u_eng_lead',
      email: 'lead@example.com',
      name: 'Grace Lead',
      role: 'member',
    });
    await db.insert(schema.user).values({
      id: engLead.userId,
      name: engLead.name,
      email: engLead.email,
      emailVerified: true,
      role: 'member',
    });

    await db.insert(schema.spaces).values({
      id: 'space_eng',
      slug: 'eng',
      name: 'Engineering Private',
      description: 'Private engineering docs',
      visibility: 'private',
      allowMcpWrite: true,
      version: 1,
    });
    await db.insert(schema.spaceStats).values({
      spaceId: 'space_eng',
      version: 1,
      docCount: 0,
      revisionCount: 0,
      mcpCallCount: 0,
      contentSignature: '',
    });
    await db.insert(schema.spaceMembers).values({
      spaceId: 'space_eng',
      userId: engLead.userId,
      role: 'admin',
    });

    // Non-member site admin MUST get uniform 404 on private space (identical to nonexistent space)
    const siteAdminPrivate = await expectDocsError(docs.getTree(adminUser, '', 'eng'), 'not_found');
    const siteAdminMissing = await expectDocsError(docs.getTree(adminUser, '', 'ghost-space'), 'not_found');
    expect(siteAdminPrivate.message).toBe(siteAdminMissing.message);

    // Site owner retains global governance
    const ownerCreated = await docs.createDoc(ownerUser, {
      path: 'eng/runbook.mdx',
      title: 'Runbook v1',
      content: '## Steps\n\nInitial engineering runbook with CobaltPhoenix.',
    });
    expect(ownerCreated.version).toBe(1);

    // Key without space_eng in spaceIds MUST get 404 even when creator is site owner
    const mainOnlyOwnerKey = createApiKeyPrincipal({
      keyId: 'key_owner_main_only',
      keyName: 'Owner Main Only',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['admin'],
      pathPrefixes: [''],
      spaceIds: [DEFAULT_SPACE_ID],
    });
    await expectDocsError(docs.readDoc(mainOnlyOwnerKey, 'eng/runbook.mdx'), 'not_found');
    await expectDocsError(docs.readDoc(mainOnlyOwnerKey, 'runbook.mdx', 'eng'), 'not_found');

    // Key bound to engLead (site member, space admin) + space_eng -> note: site admin key or member key
    // Use an admin-role user for testing restore_revision demotion (since site member keys intersect out 'admin' at key creation)
    const spaceAdminUser = createUserPrincipal({
      id: 'u_space_admin',
      email: 'sadmin@example.com',
      name: 'Sam SpaceAdmin',
      role: 'admin',
    });
    await db.insert(schema.user).values({
      id: spaceAdminUser.userId,
      name: spaceAdminUser.name,
      email: spaceAdminUser.email,
      emailVerified: true,
      role: 'admin',
    });
    await db.insert(schema.spaceMembers).values({
      spaceId: 'space_eng',
      userId: spaceAdminUser.userId,
      role: 'admin',
    });

    const engKey = createApiKeyPrincipal({
      keyId: 'key_eng_live',
      keyName: 'Eng Live Bot',
      userId: spaceAdminUser.userId,
      userRole: 'admin',
      scopes: ['admin'],
      pathPrefixes: [''],
      spaceIds: ['space_eng'],
    });

    const server = createDocsMcpServer(engKey);
    const client = new Client({ name: 'live-rbac-client', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      // Phase 1: space admin -> read, write, AND restore_revision all succeed
      const r1 = await callMcpTool<{ version: number }>(client, 'replace_doc', {
        path: 'runbook.mdx',
        space: 'eng',
        content: docContent('Runbook v2', '## Steps\n\nUpdated runbook.'),
        expectedVersion: 1,
      });
      expect(r1.isError).toBe(false);
      expect(r1.data.version).toBe(2);

      const restoreOk = await callMcpTool<{ version: number }>(client, 'restore_revision', {
        path: 'eng/runbook.mdx',
        version: 1,
        expectedVersion: 2,
      });
      expect(restoreOk.isError).toBe(false);
      expect(restoreOk.data.version).toBe(3);

      // Phase 2: Demote creator from space `admin` -> `editor` in DB
      await db
        .update(schema.spaceMembers)
        .set({ role: 'editor' })
        .where(
          and(
            eq(schema.spaceMembers.spaceId, 'space_eng'),
            eq(schema.spaceMembers.userId, spaceAdminUser.userId),
          ),
        );

      // Write still succeeds as editor
      const editorPatch = await callMcpTool<{ version: number }>(client, 'patch_section', {
        path: 'eng/runbook.mdx',
        heading: 'Steps',
        content: 'Editor update.',
        mode: 'append',
        expectedVersion: 3,
      });
      expect(editorPatch.isError).toBe(false);
      expect(editorPatch.data.version).toBe(4);

      // restore_revision MUST immediately fail with 403 forbidden
      const editorRestore = await callMcpTool<{ error: string }>(client, 'restore_revision', {
        path: 'eng/runbook.mdx',
        version: 1,
        expectedVersion: 4,
      });
      expect(editorRestore.isError).toBe(true);
      expect(editorRestore.data.error).toBe('forbidden');

      // Phase 3: Demote creator from `editor` -> `viewer` in DB
      await db
        .update(schema.spaceMembers)
        .set({ role: 'viewer' })
        .where(
          and(
            eq(schema.spaceMembers.spaceId, 'space_eng'),
            eq(schema.spaceMembers.userId, spaceAdminUser.userId),
          ),
        );

      // Read still works
      const viewerRead = await callMcpTool<{ version: number }>(client, 'read_doc', {
        path: 'eng/runbook.mdx',
      });
      expect(viewerRead.isError).toBe(false);
      expect(viewerRead.data.version).toBe(4);

      // Write MUST immediately fail with 403 forbidden
      const viewerWrite = await callMcpTool<{ error: string }>(client, 'replace_doc', {
        path: 'eng/runbook.mdx',
        content: docContent('Blocked', 'Should fail'),
        expectedVersion: 4,
      });
      expect(viewerWrite.isError).toBe(true);
      expect(viewerWrite.data.error).toBe('forbidden');

      // Phase 4: Remove creator completely from space_members of private space_eng
      await db
        .delete(schema.spaceMembers)
        .where(
          and(
            eq(schema.spaceMembers.spaceId, 'space_eng'),
            eq(schema.spaceMembers.userId, spaceAdminUser.userId),
          ),
        );

      // Old key MUST immediately get 404 not_found on every read/write/list/search tool
      const removedRead = await callMcpTool<{ error: string; message: string }>(client, 'read_doc', {
        path: 'runbook.mdx',
        space: 'eng',
      });
      expect(removedRead.isError).toBe(true);
      expect(removedRead.data.error).toBe('not_found');
      expect(removedRead.data.message).toBe(docs.NOT_FOUND_MESSAGE);

      const removedTree = await callMcpTool<{ error: string }>(client, 'get_tree', { space: 'eng' });
      expect(removedTree.isError).toBe(true);
      expect(removedTree.data.error).toBe('not_found');

      const removedListPages = await callMcpTool<{ error: string }>(client, 'list_pages', { space: 'eng' });
      expect(removedListPages.isError).toBe(true);
      expect(removedListPages.data.error).toBe('not_found');

      const removedGetPage = await callMcpTool<{ error: string }>(client, 'get_page', {
        url: '/docs/eng/runbook',
      });
      expect(removedGetPage.isError).toBe(true);
      expect(removedGetPage.data.error).toBe('not_found');

      const removedSearch = await callMcpTool<{ error: string }>(client, 'search_docs', {
        query: 'CobaltPhoenix',
        space: 'eng',
      });
      expect(removedSearch.isError).toBe(true);
      expect(removedSearch.data.error).toBe('not_found');

      // Unqualified list_pages & search_docs also return empty (not leaking eng!)
      const allPages = await callMcpTool<string>(client, 'list_pages', {});
      expect(allPages.isError).toBe(false);
      expect(allPages.data).not.toContain('Runbook');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('blocks all 8 MCP write/tree/delete/restore tools when allow_mcp_write = false while keeping MCP reads and Web edits working', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    await db.insert(schema.spaces).values({
      id: 'space_locked',
      slug: 'locked',
      name: 'MCP Read-Only Space',
      description: 'No AI writes allowed',
      visibility: 'private',
      allowMcpWrite: false,
      version: 1,
    });
    await db.insert(schema.spaceStats).values({
      spaceId: 'space_locked',
      version: 1,
      docCount: 0,
      revisionCount: 0,
      mcpCallCount: 0,
      contentSignature: '',
    });
    await db.insert(schema.spaceMembers).values({
      spaceId: 'space_locked',
      userId: memberUser.userId,
      role: 'editor',
    });

    // Web owner & editor can create and edit normally even when allowMcpWrite = false
    const created = await docs.createDoc(ownerUser, {
      path: 'locked/policy.mdx',
      title: 'Security Policy',
      content: '## Rules\n\nNo AI edits allowed. Keyword EmeraldShield.',
    });
    expect(created.version).toBe(1);

    const webEdited = await docs.patchSection(memberUser, {
      path: 'locked/policy.mdx',
      heading: 'Rules',
      content: 'Human editor update succeeded.',
      mode: 'append',
      expectedVersion: 1,
    });
    expect(webEdited.version).toBe(2);

    // Owner's full-admin API key scoped to space_locked
    const lockedOwnerKey = createApiKeyPrincipal({
      keyId: 'key_locked_owner',
      keyName: 'Owner Full Key',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['admin'],
      pathPrefixes: [''],
      spaceIds: ['space_locked'],
    });

    const server = createDocsMcpServer(lockedOwnerKey);
    const client = new Client({ name: 'mcp-readonly-client', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      // ALL 8 MCP read tools succeed
      expect((await callMcpTool(client, 'list_pages', { space: 'locked' })).isError).toBe(false);
      expect((await callMcpTool(client, 'get_page', { url: '/docs/locked/policy' })).isError).toBe(false);
      expect((await callMcpTool(client, 'get_tree', { space: 'locked' })).isError).toBe(false);
      expect((await callMcpTool(client, 'get_doc_outline', { path: 'locked/policy' })).isError).toBe(false);
      expect((await callMcpTool(client, 'read_doc', { path: 'locked/policy' })).isError).toBe(false);
      expect(
        (await callMcpTool(client, 'read_section', { path: 'locked/policy', heading: 'Rules' })).isError,
      ).toBe(false);
      const searchRes = await callMcpTool<{ hits: Array<{ space: string; path: string }> }>(
        client,
        'search_docs',
        { query: 'EmeraldShield', space: 'locked' },
      );
      expect(searchRes.isError).toBe(false);
      expect(searchRes.data.hits.some((h) => h.space === 'locked' && h.path === 'policy.mdx')).toBe(true);
      expect((await callMcpTool(client, 'list_revisions', { path: 'locked/policy' })).isError).toBe(false);

      // ALL 8 MCP mutation tools MUST return forbidden
      const mcpCreate = await callMcpTool<{ error: string }>(client, 'create_doc', {
        path: 'locked/new.mdx',
        title: 'Blocked',
        content: 'Blocked',
      });
      expect(mcpCreate.isError).toBe(true);
      expect(mcpCreate.data.error).toBe('forbidden');

      const mcpPatch = await callMcpTool<{ error: string }>(client, 'patch_section', {
        path: 'locked/policy.mdx',
        heading: 'Rules',
        content: 'Blocked',
        expectedVersion: 2,
      });
      expect(mcpPatch.isError).toBe(true);
      expect(mcpPatch.data.error).toBe('forbidden');

      const mcpReplace = await callMcpTool<{ error: string }>(client, 'replace_doc', {
        path: 'locked/policy.mdx',
        content: docContent('Blocked', 'Blocked'),
        expectedVersion: 2,
      });
      expect(mcpReplace.isError).toBe(true);
      expect(mcpReplace.data.error).toBe('forbidden');

      const mcpFm = await callMcpTool<{ error: string }>(client, 'update_frontmatter', {
        path: 'locked/policy.mdx',
        set: { description: 'Blocked' },
        expectedVersion: 2,
      });
      expect(mcpFm.isError).toBe(true);
      expect(mcpFm.data.error).toBe('forbidden');

      const mcpMove = await callMcpTool<{ error: string }>(client, 'move_doc', {
        from: 'locked/policy.mdx',
        to: 'locked/policy-moved.mdx',
        expectedVersion: 2,
      });
      expect(mcpMove.isError).toBe(true);
      expect(mcpMove.data.error).toBe('forbidden');

      const mcpReorder = await callMcpTool<{ error: string }>(client, 'reorder_tree', {
        folder: '',
        space: 'locked',
        pages: ['policy'],
      });
      expect(mcpReorder.isError).toBe(true);
      expect(mcpReorder.data.error).toBe('forbidden');

      const mcpDelete = await callMcpTool<{ error: string }>(client, 'delete_doc', {
        path: 'locked/policy.mdx',
        expectedVersion: 2,
      });
      expect(mcpDelete.isError).toBe(true);
      expect(mcpDelete.data.error).toBe('forbidden');

      const mcpRestore = await callMcpTool<{ error: string }>(client, 'restore_revision', {
        path: 'locked/policy.mdx',
        version: 1,
        expectedVersion: 2,
      });
      expect(mcpRestore.isError).toBe(true);
      expect(mcpRestore.data.error).toBe('forbidden');

      // Web owner restoreRevision (viaMcp = false) still succeeds!
      const webRestore = await docs.restoreRevision(ownerUser, {
        path: 'locked/policy.mdx',
        version: 1,
        expectedVersion: 2,
      });
      expect(webRestore.version).toBe(3);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('rejects cross-space move_doc via both service and MCP without mutating either space', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    await db.insert(schema.spaces).values({
      id: 'space_alpha',
      slug: 'alpha',
      name: 'Alpha Space',
      description: 'Private alpha',
      visibility: 'private',
      allowMcpWrite: true,
      version: 1,
    });
    await db.insert(schema.spaceStats).values({
      spaceId: 'space_alpha',
      version: 1,
      docCount: 0,
      revisionCount: 0,
      mcpCallCount: 0,
      contentSignature: '',
    });

    await docs.createDoc(ownerUser, {
      path: 'alpha/secret-spec.mdx',
      title: 'Secret Spec',
      content: '## Spec\n\nPrivate spec.',
    });

    const multiSpaceOwnerKey = createApiKeyPrincipal({
      keyId: 'key_owner_multi',
      keyName: 'Multi Space Owner Key',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['admin'],
      pathPrefixes: [''],
      spaceIds: [DEFAULT_SPACE_ID, 'space_alpha'],
    });

    const server = createDocsMcpServer(multiSpaceOwnerKey);
    const client = new Client({ name: 'cross-move-client', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const mcpCross = await callMcpTool<{ error: string; message: string }>(client, 'move_doc', {
        from: 'alpha/secret-spec.mdx',
        to: 'main/leaked-spec.mdx',
        expectedVersion: 1,
      });
      expect(mcpCross.isError).toBe(true);
      expect(mcpCross.data.error).toBe('bad_request');
      expect(mcpCross.data.message).toBe('Cannot move documents across spaces');

      // Document remains untouched in alpha and does not exist in main
      const intact = await docs.readDoc(ownerUser, 'alpha/secret-spec.mdx');
      expect(intact.version).toBe(1);
      await expectDocsError(docs.readDoc(ownerUser, 'main/leaked-spec.mdx'), 'not_found');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('isolates multi-space search caches per principal/space, filters single /llms.txt & /llms-full.txt, and never falls back from invalid Bearer to Cookie', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    const userA = createUserPrincipal({
      id: 'u_iso_a',
      email: 'a@example.com',
      name: 'User A',
      role: 'member',
    });
    const userB = createUserPrincipal({
      id: 'u_iso_b',
      email: 'b@example.com',
      name: 'User B',
      role: 'member',
    });
    await db.insert(schema.user).values([
      { id: userA.userId, name: userA.name, email: userA.email, emailVerified: true, role: 'member' },
      { id: userB.userId, name: userB.name, email: userB.email, emailVerified: true, role: 'member' },
    ]);

    await db.insert(schema.spaces).values([
      {
        id: 'space_priv_a',
        slug: 'priv-a',
        name: 'Private A',
        description: 'Only for A',
        visibility: 'private',
        version: 1,
      },
      {
        id: 'space_internal_b',
        slug: 'internal-b',
        name: 'Internal B',
        description: 'For logged-in users',
        visibility: 'internal',
        version: 1,
      },
    ]);
    await db.insert(schema.spaceStats).values([
      { spaceId: 'space_priv_a', version: 1, docCount: 0, revisionCount: 0, mcpCallCount: 0, contentSignature: '' },
      { spaceId: 'space_internal_b', version: 1, docCount: 0, revisionCount: 0, mcpCallCount: 0, contentSignature: '' },
    ]);
    await db.insert(schema.spaceMembers).values({
      spaceId: 'space_priv_a',
      userId: userA.userId,
      role: 'editor',
    });

    await docs.createDoc(ownerUser, {
      path: 'main/public.mdx',
      title: 'Public Guide',
      content: '## Shared\n\nCommonKeywordPrism public entry.',
    });
    await docs.createDoc(ownerUser, {
      path: 'internal-b/team.mdx',
      title: 'Team Guide',
      content: '## Shared\n\nCommonKeywordPrism internal entry.',
    });
    await docs.createDoc(ownerUser, {
      path: 'priv-a/secret.mdx',
      title: 'Secret A Guide',
      content: '## Shared\n\nCommonKeywordPrism privateA secret QuartzNova.',
    });

    // Search cache isolation across principals
    const hitsA = await searchReadableSpaces(userA, 'CommonKeywordPrism');
    const urlsA = hitsA.map((h) => h.url.split('#')[0]);
    expect(urlsA).toContain('/docs/main/public');
    expect(urlsA).toContain('/docs/internal-b/team');
    expect(urlsA).toContain('/docs/priv-a/secret');

    const hitsB = await searchReadableSpaces(userB, 'CommonKeywordPrism');
    const urlsB = hitsB.map((h) => h.url.split('#')[0]);
    expect(urlsB).toContain('/docs/main/public');
    expect(urlsB).toContain('/docs/internal-b/team');
    expect(urlsB).not.toContain('/docs/priv-a/secret');

    const hitsBQuartz = await searchReadableSpaces(userB, 'QuartzNova');
    expect(hitsBQuartz).toHaveLength(0);

    const paged = await searchReadableSpacesPaged(userB, 'CommonKeywordPrism', undefined, {
      page: 1,
      pageSize: 1,
    });
    expect(paged.page).toBe(1);
    expect(paged.pageSize).toBe(1);
    expect(paged.results).toHaveLength(1);
    expect(paged.hasMore).toBe(true);
    expect(paged.results[0]?.url).not.toContain('/docs/priv-a/');

    // Explicit ?space=priv-a for userB -> 404
    await expectDocsError(searchReadableSpaces(userB, 'QuartzNova', 'priv-a'), 'not_found');

    // Verify HTTP /api/search & /llms.txt & /llms-full.txt with real Bearer API key
    const issuedPrivA = await issueKey(ownerUser, {
      name: 'PrivA Key',
      scopes: ['read'],
      pathPrefixes: ['content/docs/*'],
      spaceIds: ['space_priv_a'],
    });

    const searchPrivRes = await searchGet(
      new Request('http://127.0.0.1:3000/api/search?query=CommonKeywordPrism', {
        headers: {
          host: '127.0.0.1:3000',
          authorization: `Bearer ${issuedPrivA.token}`,
        },
      }),
    );
    expect(searchPrivRes.status).toBe(200);
    expect(searchPrivRes.headers.get('cache-control')).toBe('private, no-store');
    const searchPrivJson = (await searchPrivRes.json()) as Array<{ url: string }>;
    expect(searchPrivJson.some((r) => r.url.startsWith('/docs/priv-a/secret'))).toBe(true);
    expect(searchPrivJson.some((r) => r.url.startsWith('/docs/main/'))).toBe(false);

    const pagedPrivRes = await searchGet(
      new Request('http://127.0.0.1:3000/api/search?format=notion&page=1&pageSize=1&query=CommonKeywordPrism', {
        headers: {
          host: '127.0.0.1:3000',
          authorization: `Bearer ${issuedPrivA.token}`,
        },
      }),
    );
    expect(pagedPrivRes.status).toBe(200);
    const pagedPrivJson = (await pagedPrivRes.json()) as {
      results: Array<{ url: string }>;
      page: number;
      pageSize: number;
      hasMore: boolean;
    };
    expect(pagedPrivJson.page).toBe(1);
    expect(pagedPrivJson.pageSize).toBe(1);
    expect(pagedPrivJson.results).toHaveLength(1);
    expect(pagedPrivJson.results[0]?.url).toContain('/docs/priv-a/secret');

    // Single /llms.txt & /llms-full.txt with Bearer key scoped to space_priv_a
    const llmsPrivRes = await llmsGet(
      new Request('http://127.0.0.1:3000/llms.txt', {
        headers: { authorization: `Bearer ${issuedPrivA.token}` },
      }),
    );
    expect(llmsPrivRes.status).toBe(200);
    expect(llmsPrivRes.headers.get('cache-control')).toBe('private, no-store');
    const llmsPrivText = await llmsPrivRes.text();
    expect(llmsPrivText).toContain('Secret A Guide');
    expect(llmsPrivText).not.toContain('Public Guide');
    expect(llmsPrivText).not.toContain('Team Guide');

    // /llms-full.txt?space=priv-a for anonymous -> 404 with private, no-store
    const llmsAnonPrivate = await llmsFullGet(
      new Request('http://127.0.0.1:3000/llms-full.txt?space=priv-a'),
    );
    expect(llmsAnonPrivate.status).toBe(404);
    expect(llmsAnonPrivate.headers.get('cache-control')).toBe('private, no-store');

    // Malformed / invalid Bearer NEVER falls back to Cookie even if resolvePrincipal would return a user
    const resolveSpy = vi.spyOn(principalMod, 'resolvePrincipal').mockResolvedValue(ownerUser);
    try {
      const malformedRes = await llmsFullGet(
        new Request('http://127.0.0.1:3000/llms-full.txt?space=priv-a', {
          headers: { authorization: 'Bearer   ', cookie: 'better-auth.session_token=fake' },
        }),
      );
      expect(malformedRes.status).toBe(404);
      expect(resolveSpy).not.toHaveBeenCalled();
    } finally {
      resolveSpy.mockRestore();
    }
  });

  it('desensitizes /api/stats actor names for anonymous visitors while showing full names to authenticated callers and returning 404 on private spaces', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    await db.insert(schema.spaces).values({
      id: 'space_hidden',
      slug: 'hidden',
      name: 'Hidden Space',
      description: 'Private',
      visibility: 'private',
      version: 1,
    });
    await db.insert(schema.spaceStats).values({
      spaceId: 'space_hidden',
      version: 1,
      docCount: 0,
      revisionCount: 0,
      mcpCallCount: 0,
      contentSignature: '',
    });

    await docs.createDoc(adminUser, {
      path: 'human-doc.mdx',
      title: 'Human Doc',
      content: 'Authored by Alice Admin.',
    });
    await docs.createDoc(adminApiKey, {
      path: 'agent-doc.mdx',
      title: 'Agent Doc',
      content: 'Authored by Claude Code Bot.',
    });

    // Anonymous call to /api/stats -> real user name and API key name MUST be desensitized
    const anonRes = await statsGet(
      new Request('http://127.0.0.1:3000/api/stats', {
        headers: { host: '127.0.0.1:3000' },
      }),
    );
    expect(anonRes.status).toBe(200);
    const anonBody = (await anonRes.json()) as {
      docs: Array<{ path: string; actor: string }>;
    };
    const humanEntry = anonBody.docs.find((d) => d.path === 'human-doc.mdx');
    const agentEntry = anonBody.docs.find((d) => d.path === 'agent-doc.mdx');
    expect(humanEntry?.actor).toBe('Maintainer');
    expect(agentEntry?.actor).toBe('AI Agent');
    expect(JSON.stringify(anonBody)).not.toContain('Alice Admin');
    expect(JSON.stringify(anonBody)).not.toContain('Claude Code Bot');

    // Anonymous call to /api/stats?space=hidden -> 404
    const anonHidden = await statsGet(
      new Request('http://127.0.0.1:3000/api/stats?space=hidden', {
        headers: { host: '127.0.0.1:3000' },
      }),
    );
    expect(anonHidden.status).toBe(404);

    // Authenticated call (Bearer key) -> sees full real actor names
    const issued = await issueKey(ownerUser, {
      name: 'Stats Reader',
      scopes: ['read'],
      pathPrefixes: ['content/docs/*'],
    });
    const authRes = await statsGet(
      new Request('http://127.0.0.1:3000/api/stats', {
        headers: {
          host: '127.0.0.1:3000',
          authorization: `Bearer ${issued.token}`,
        },
      }),
    );
    expect(authRes.status).toBe(200);
    expect(authRes.headers.get('cache-control')).toBe('private, no-store');
    const authBody = (await authRes.json()) as {
      docs: Array<{ path: string; actor: string }>;
    };
    expect(authBody.docs.find((d) => d.path === 'human-doc.mdx')?.actor).toBe('Alice Admin');
    expect(authBody.docs.find((d) => d.path === 'agent-doc.mdx')?.actor).toBe('Claude Code Bot');
  });

  it('enforces target-space live roles across /api/admin/{doc,revisions,export,import}', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    const spaceAdminMember = createUserPrincipal({
      id: 'u_sp_admin',
      email: 'sp-admin@example.com',
      name: 'Space Admin Member',
      role: 'member', // site member, but space admin!
    });
    const spaceEditorMember = createUserPrincipal({
      id: 'u_sp_editor',
      email: 'sp-editor@example.com',
      name: 'Space Editor Member',
      role: 'member',
    });
    const spaceViewerMember = createUserPrincipal({
      id: 'u_sp_viewer',
      email: 'sp-viewer@example.com',
      name: 'Space Viewer Member',
      role: 'member',
    });

    await db.insert(schema.user).values([
      { id: spaceAdminMember.userId, name: spaceAdminMember.name, email: spaceAdminMember.email, emailVerified: true, role: 'member' },
      { id: spaceEditorMember.userId, name: spaceEditorMember.name, email: spaceEditorMember.email, emailVerified: true, role: 'member' },
      { id: spaceViewerMember.userId, name: spaceViewerMember.name, email: spaceViewerMember.email, emailVerified: true, role: 'member' },
    ]);

    await db.insert(schema.spaces).values({
      id: 'space_ops',
      slug: 'ops',
      name: 'Ops Private',
      description: 'Operations space',
      visibility: 'private',
      version: 1,
    });
    await db.insert(schema.spaceStats).values({
      spaceId: 'space_ops',
      version: 1,
      docCount: 0,
      revisionCount: 0,
      mcpCallCount: 0,
      contentSignature: '',
    });
    await db.insert(schema.spaceMembers).values([
      { spaceId: 'space_ops', userId: spaceAdminMember.userId, role: 'admin' },
      { spaceId: 'space_ops', userId: spaceEditorMember.userId, role: 'editor' },
      { spaceId: 'space_ops', userId: spaceViewerMember.userId, role: 'viewer' },
    ]);

    await docs.createDoc(ownerUser, {
      path: 'ops/deploy.mdx',
      title: 'Deploy v1',
      content: '## Deploy\n\nInitial deploy guide.',
    });

    const sampleZip = zipSync({
      'imported.mdx': strToU8('---\ntitle: Imported\n---\n\nImported content.'),
    });

    // Direct importFromZip with principal: non-member site admin -> 404, editor -> 403, space admin -> OK
    await expectDocsError(
      importFromZip(sampleZip, { spaceSlug: 'ops', principal: adminUser }),
      'not_found',
    );
    await expectDocsError(
      importFromZip(sampleZip, { spaceSlug: 'ops', principal: spaceEditorMember }),
      'forbidden',
    );

    const authSpy = vi.spyOn(principalMod, 'requireAuthenticated');
    const userSpy = vi.spyOn(principalMod, 'requireUser');
    const mockActor = (u: typeof adminUser) => {
      authSpy.mockResolvedValue(u);
      userSpy.mockResolvedValue(u);
    };
    const trustedHeaders = {
      host: '127.0.0.1:3000',
      origin: 'http://127.0.0.1:3000',
      'content-type': 'application/json',
    };

    try {
      // 1. Non-member site admin -> uniform 404 on doc, revisions, export, import
      mockActor(adminUser);
      expect(
        (await adminDocGet(new Request('http://127.0.0.1:3000/api/admin/doc?space=ops', { headers: trustedHeaders }))).status,
      ).toBe(404);
      expect(
        (await adminRevisionsGet(new Request('http://127.0.0.1:3000/api/admin/revisions?path=deploy.mdx&space=ops', { headers: trustedHeaders }))).status,
      ).toBe(404);
      expect(
        (await adminExportGet(new Request('http://127.0.0.1:3000/api/admin/export?space=ops', { headers: trustedHeaders }))).status,
      ).toBe(404);
      expect(
        (
          await adminImportPost(
            new Request('http://127.0.0.1:3000/api/admin/import?space=ops', {
              method: 'POST',
              headers: {
                host: '127.0.0.1:3000',
                origin: 'http://127.0.0.1:3000',
                'content-type': 'application/zip',
              },
              body: Buffer.from(sampleZip),
            }),
          )
        ).status,
      ).toBe(404);

      // 2. Space viewer -> can read doc/revisions, gets 403 on write/delete/restore/export/import
      mockActor(spaceViewerMember);
      expect(
        (await adminDocGet(new Request('http://127.0.0.1:3000/api/admin/doc?path=deploy.mdx&space=ops', { headers: trustedHeaders }))).status,
      ).toBe(200);
      expect(
        (
          await adminDocPut(
            new Request('http://127.0.0.1:3000/api/admin/doc', {
              method: 'PUT',
              headers: trustedHeaders,
              body: JSON.stringify({
                path: 'deploy.mdx',
                space: 'ops',
                content: docContent('Viewer Blocked', 'Nope'),
                expectedVersion: 1,
              }),
            }),
          )
        ).status,
      ).toBe(403);
      expect(
        (await adminExportGet(new Request('http://127.0.0.1:3000/api/admin/export?space=ops', { headers: trustedHeaders }))).status,
      ).toBe(403);

      // 3. Space editor -> can PUT/POST/DELETE doc, gets 403 on restore/export/import
      mockActor(spaceEditorMember);
      const editorPut = await adminDocPut(
        new Request('http://127.0.0.1:3000/api/admin/doc', {
          method: 'PUT',
          headers: trustedHeaders,
          body: JSON.stringify({
            path: 'deploy.mdx',
            space: 'ops',
            content: docContent('Deploy v2', '## Deploy\n\nUpdated by editor.'),
            expectedVersion: 1,
          }),
        }),
      );
      expect(editorPut.status).toBe(200);

      const editorCreate = await adminDocPost(
        new Request('http://127.0.0.1:3000/api/admin/doc', {
          method: 'POST',
          headers: trustedHeaders,
          body: JSON.stringify({
            path: 'temp.mdx',
            space: 'ops',
            title: 'Temp',
            content: 'Temp doc',
          }),
        }),
      );
      expect(editorCreate.status).toBe(201);

      const editorDelete = await adminDocDelete(
        new Request('http://127.0.0.1:3000/api/admin/doc', {
          method: 'DELETE',
          headers: trustedHeaders,
          body: JSON.stringify({ path: 'temp.mdx', space: 'ops', expectedVersion: 1 }),
        }),
      );
      expect(editorDelete.status).toBe(200);

      expect(
        (
          await adminRevisionsPost(
            new Request('http://127.0.0.1:3000/api/admin/revisions', {
              method: 'POST',
              headers: trustedHeaders,
              body: JSON.stringify({ path: 'deploy.mdx', space: 'ops', version: 1, expectedVersion: 2 }),
            }),
          )
        ).status,
      ).toBe(403);
      expect(
        (await adminExportGet(new Request('http://127.0.0.1:3000/api/admin/export?space=ops', { headers: trustedHeaders }))).status,
      ).toBe(403);

      // 4. Space admin (even with site role 'member') -> CAN restore revisions, export ZIP, and import ZIP!
      mockActor(spaceAdminMember);
      const restoreRes = await adminRevisionsPost(
        new Request('http://127.0.0.1:3000/api/admin/revisions', {
          method: 'POST',
          headers: trustedHeaders,
          body: JSON.stringify({ path: 'deploy.mdx', space: 'ops', version: 1, expectedVersion: 2 }),
        }),
      );
      expect(restoreRes.status).toBe(200);

      const exportRes = await adminExportGet(
        new Request('http://127.0.0.1:3000/api/admin/export?space=ops', { headers: trustedHeaders }),
      );
      expect(exportRes.status).toBe(200);
      expect(exportRes.headers.get('content-type')).toBe('application/zip');

      const importRes = await adminImportPost(
        new Request('http://127.0.0.1:3000/api/admin/import?space=ops', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3000',
            origin: 'http://127.0.0.1:3000',
            'content-type': 'application/zip',
          },
          body: Buffer.from(sampleZip),
        }),
      );
      expect(importRes.status).toBe(200);
      const importJson = (await importRes.json()) as { importedDocs: number };
      expect(importJson.importedDocs).toBe(1);
    } finally {
      authSpy.mockRestore();
      userSpy.mockRestore();
    }
  });
});

describe('Wave R1B hardening: bound key prefixes, no-guess write fallback, REST allow_mcp_write, 40P01, Windows slugs, per-space MCP calls', () => {
  it('never dynamically re-interprets space-bound prefixes into main/team/* after creator removal or space deletion', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    const teamMember = createUserPrincipal({
      id: 'u_team_bound',
      email: 'team-bound@example.com',
      name: 'Taylor Bound',
      role: 'admin',
    });
    await db.insert(schema.user).values({
      id: teamMember.userId,
      name: teamMember.name,
      email: teamMember.email,
      emailVerified: true,
      role: 'admin',
    });
    await db.insert(schema.spaces).values({
      id: 'space_team_bound',
      slug: 'team',
      name: 'Team Private',
      description: 'Private team space',
      visibility: 'private',
      allowMcpWrite: true,
      version: 1,
    });
    await db.insert(schema.spaceStats).values({
      spaceId: 'space_team_bound',
      version: 1,
      docCount: 0,
      revisionCount: 0,
      mcpCallCount: 0,
      contentSignature: '',
    });
    await db.insert(schema.spaceMembers).values([
      { spaceId: DEFAULT_SPACE_ID, userId: teamMember.userId, role: 'admin' },
      { spaceId: 'space_team_bound', userId: teamMember.userId, role: 'admin' },
    ]);

    // Seed docs in BOTH `main/team/*` and `space_team_bound`
    await docs.createDoc(ownerUser, {
      path: 'team/public-secret.mdx',
      space: 'main',
      title: 'Main Team Doc',
      content: '## Main\n\nMainTeamToken inside public main.',
    });
    await docs.createDoc(ownerUser, {
      path: 'runbook.mdx',
      space: 'team',
      title: 'Private Team Runbook',
      content: '## Private\n\nPrivateTeamToken inside team space.',
    });

    // Pure helper unit assertions
    expect(parseBoundPathPrefix('space:space_team_bound:')).toEqual({
      kind: 'bound',
      spaceId: 'space_team_bound',
      prefix: '',
    });
    expect(parseBoundPathPrefix('space:space_team_bound:runbooks/db')).toEqual({
      kind: 'bound',
      spaceId: 'space_team_bound',
      prefix: 'runbooks/db',
    });
    expect(parseBoundPathPrefix('space:broken')).toEqual({ kind: 'invalid' });

    const boundTeamKey = createApiKeyPrincipal({
      keyId: 'key_bound_team',
      keyName: 'Bound Team Bot',
      userId: teamMember.userId,
      userRole: 'admin',
      scopes: ['admin'],
      pathPrefixes: ['space:space_team_bound:'],
      spaceIds: [DEFAULT_SPACE_ID, 'space_team_bound'],
    });

    expect(isPathAllowedInSpace(boundTeamKey, 'space_team_bound', 'runbook.mdx')).toBe(true);
    expect(isPathAllowedInSpace(boundTeamKey, DEFAULT_SPACE_ID, 'team/public-secret.mdx')).toBe(false);
    expect(canAccessFolderInSpace(boundTeamKey, 'space_team_bound', '')).toBe(true);
    expect(canAccessFolderInSpace(boundTeamKey, DEFAULT_SPACE_ID, 'team')).toBe(false);

    // While member of `team`, key can read `team/runbook.mdx` but CANNOT touch `main/team/public-secret.mdx`
    expect((await docs.readDoc(boundTeamKey, 'team/runbook.mdx')).title).toBe('Private Team Runbook');
    await expectDocsError(docs.readDoc(boundTeamKey, 'main/team/public-secret.mdx'), 'forbidden');
    await expectDocsError(
      docs.createDoc(boundTeamKey, { space: 'main', path: 'team/hack.mdx', title: 'Hack', content: 'No' }),
      'forbidden',
    );
    await expectDocsError(
      docs.deleteDoc(boundTeamKey, { space: 'main', path: 'team/public-secret.mdx' }),
      'forbidden',
    );
    expect(await docs.getTree(boundTeamKey, '', 'main')).toEqual([]);
    expect((await buildSource(boundTeamKey, 'main')).getPages()).toEqual([]);

    // Remove creator from `team` space -> `team` disappears from visibleSpaces!
    await db
      .delete(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, 'space_team_bound'),
          eq(schema.spaceMembers.userId, teamMember.userId),
        ),
      );

    // Key MUST STILL be completely blocked from reading/writing/deleting `main/team/*` (zero dynamic re-interpretation!)
    await expectDocsError(docs.readDoc(boundTeamKey, 'team/public-secret.mdx'), 'forbidden');
    await expectDocsError(docs.readDoc(boundTeamKey, 'main/team/public-secret.mdx'), 'forbidden');
    await expectDocsError(
      docs.createDoc(boundTeamKey, { space: 'main', path: 'team/escaped.mdx', title: 'Escaped', content: 'No' }),
      'forbidden',
    );
    await expectDocsError(
      docs.deleteDoc(boundTeamKey, { space: 'main', path: 'team/public-secret.mdx' }),
      'forbidden',
    );
    expect(await docs.getTree(boundTeamKey, '', 'main')).toEqual([]);
    expect(await searchReadableSpaces(boundTeamKey, 'MainTeamToken')).toEqual([]);

    // Delete `team` space completely from DB -> key STILL cannot touch `main/team/*`
    await db.delete(schema.spaces).where(eq(schema.spaces.id, 'space_team_bound'));
    await expectDocsError(docs.readDoc(boundTeamKey, 'team/public-secret.mdx'), 'forbidden');
    await expectDocsError(docs.readDoc(boundTeamKey, 'main/team/public-secret.mdx'), 'forbidden');
    await expectDocsError(
      docs.deleteDoc(boundTeamKey, { space: 'main', path: 'team/public-secret.mdx' }),
      'forbidden',
    );
  });

  it('never guesses main on write operations for invisible spaces, revoked spaces, or multi-space keys, with zero side-channel', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    await db.insert(schema.spaces).values([
      {
        id: 'space_private_notes',
        slug: 'private-notes',
        name: 'Private Notes',
        description: 'Private',
        visibility: 'private',
        allowMcpWrite: true,
        version: 1,
      },
      {
        id: 'space_secretproj',
        slug: 'secretproj',
        name: 'Secret Project',
        description: 'Private',
        visibility: 'private',
        allowMcpWrite: true,
        version: 1,
      },
      {
        id: 'space_guide_dup',
        slug: 'guide',
        name: 'Guide Space',
        description: 'Public guide space',
        visibility: 'public',
        allowMcpWrite: true,
        version: 1,
      },
    ]);
    await db.insert(schema.spaceStats).values([
      { spaceId: 'space_private_notes', version: 1, docCount: 0, revisionCount: 0, mcpCallCount: 0, contentSignature: '' },
      { spaceId: 'space_secretproj', version: 1, docCount: 0, revisionCount: 0, mcpCallCount: 0, contentSignature: '' },
      { spaceId: 'space_guide_dup', version: 1, docCount: 0, revisionCount: 0, mcpCallCount: 0, contentSignature: '' },
    ]);
    await db.insert(schema.spaceMembers).values({
      spaceId: 'space_guide_dup',
      userId: adminUser.userId,
      role: 'admin',
    });

    // 1. Main-only API key writing `private-notes/salary` vs `does-not-exist-xyz/salary` -> IDENTICAL 404 & 0 writes to main
    const errPriv = await expectDocsError(
      docs.createDoc(adminApiKey, { path: 'private-notes/salary.mdx', title: 'Salary', content: 'Confidential' }),
      'not_found',
    );
    const errNonexistent = await expectDocsError(
      docs.createDoc(adminApiKey, { path: 'does-not-exist-xyz/salary.mdx', title: 'Salary', content: 'Confidential' }),
      'not_found',
    );
    expect(errPriv.status).toBe(404);
    expect(errNonexistent.status).toBe(404);
    expect(errPriv.code).toBe(errNonexistent.code);
    expect(errPriv.message).toBe(errNonexistent.message);
    expect(errPriv.message).toBe(docs.NOT_FOUND_MESSAGE);

    // 2. Key that lost membership in `secretproj` (both multi-space key and single-space key) -> identical 404 & 0 writes to main
    const lostAccessKey = createApiKeyPrincipal({
      keyId: 'key_lost_secretproj',
      keyName: 'Lost Access Key',
      userId: adminUser.userId,
      userRole: 'admin',
      scopes: ['admin'],
      pathPrefixes: [''],
      spaceIds: [DEFAULT_SPACE_ID, 'space_secretproj'],
    });
    const server = createDocsMcpServer(lostAccessKey);
    const client = new Client({ name: 'no-guess-client', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const mcpPriv = await callMcpTool<{ error: string; message: string }>(client, 'create_doc', {
        path: 'private-notes/salary.mdx',
        title: 'Salary',
        content: 'Confidential',
      });
      const mcpSecret = await callMcpTool<{ error: string; message: string }>(client, 'create_doc', {
        path: 'secretproj/notes2.mdx',
        title: 'Notes2',
        content: 'Secret notes',
      });
      const mcpGhost = await callMcpTool<{ error: string; message: string }>(client, 'create_doc', {
        path: 'does-not-exist-xyz/salary.mdx',
        title: 'Salary',
        content: 'Confidential',
      });
      expect(mcpPriv.isError).toBe(true);
      expect(mcpSecret.isError).toBe(true);
      expect(mcpGhost.isError).toBe(true);
      expect(mcpPriv.data).toEqual(mcpGhost.data);
      expect(mcpSecret.data).toEqual(mcpGhost.data);

      // Multi-space key MUST NOT guess main even for single-segment root docs without explicit space or main/
      const mcpMultiRoot = await callMcpTool<{ error: string; message: string }>(client, 'create_doc', {
        path: 'hello.mdx',
        title: 'Hello',
        content: 'Ambiguous root write',
      });
      expect(mcpMultiRoot.isError).toBe(true);
      expect(mcpMultiRoot.data.error).toBe('not_found');
    } finally {
      await client.close();
      await server.close();
    }

    // Confirm ZERO documents were created in `main`!
    const mainDocsAfterBlocked = await db
      .select()
      .from(schema.documents)
      .where(eq(schema.documents.spaceId, DEFAULT_SPACE_ID));
    expect(mainDocsAfterBlocked).toHaveLength(0);

    // 3. Explicit `space: 'main'`, explicit `main/new-dir/doc.mdx`, single-segment root doc for single-space key,
    //    and writing into an already-existing `main` top-level folder ALL succeed!
    const explicitSpaceDoc = await docs.createDoc(adminApiKey, {
      space: 'main',
      path: 'new-dir/first.mdx',
      title: 'First',
      content: 'Explicit space ok.',
    });
    expect(explicitSpaceDoc.path).toBe('new-dir/first.mdx');

    const explicitPrefixDoc = await docs.createDoc(adminApiKey, {
      path: 'main/other-dir/doc.mdx',
      title: 'Other',
      content: 'Explicit main/ prefix ok.',
    });
    expect(explicitPrefixDoc.path).toBe('other-dir/doc.mdx');

    // Now `new-dir` is an existing top-level directory in `main` -> bare `new-dir/second.mdx` succeeds!
    const existingDirDoc = await docs.createDoc(adminApiKey, {
      path: 'new-dir/second.mdx',
      title: 'Second',
      content: 'Existing main dir ok.',
    });
    expect(existingDirDoc.path).toBe('new-dir/second.mdx');

    // Single-segment root doc for single-space key succeeds
    const rootDoc = await docs.createDoc(adminApiKey, {
      path: 'hello.mdx',
      title: 'Hello Root',
      content: 'Root ok.',
    });
    expect(rootDoc.path).toBe('hello.mdx');

    // Single-layer stripping: `guide/guide/intro.mdx` inside space `guide` strips only ONE layer -> `guide/intro.mdx`
    const singleStrip = await docs.createDoc(adminUser, {
      path: 'guide/guide/intro.mdx',
      title: 'Nested Guide',
      content: 'Only one guide/ stripped.',
    });
    expect(singleStrip.path).toBe('guide/intro.mdx');
    expect(singleStrip.url).toBe('/docs/guide/guide/intro');

    // moveDoc target & reorderTree on invisible space also return uniform 404
    await expectDocsError(
      docs.moveDoc(adminApiKey, { from: 'main/hello.mdx', to: 'private-notes/hello.mdx' }),
      'not_found',
    );
    await expectDocsError(
      docs.reorderTree(adminApiKey, { folder: 'private-notes', pages: ['salary'] }),
      'not_found',
    );
  });

  it('enforces allow_mcp_write = false for API keys across BOTH MCP and REST (/api/admin/doc POST/PUT/DELETE and /api/admin/revisions POST), while keeping human web writes working', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    await db.insert(schema.spaces).values({
      id: 'space_rest_lock',
      slug: 'rest-lock',
      name: 'REST Locked Space',
      description: 'No API key writes via REST or MCP',
      visibility: 'private',
      allowMcpWrite: false,
      version: 1,
    });
    await db.insert(schema.spaceStats).values({
      spaceId: 'space_rest_lock',
      version: 1,
      docCount: 0,
      revisionCount: 0,
      mcpCallCount: 0,
      contentSignature: '',
    });
    await db.insert(schema.spaceMembers).values({
      spaceId: 'space_rest_lock',
      userId: adminUser.userId,
      role: 'admin',
    });

    await docs.createDoc(ownerUser, {
      space: 'rest-lock',
      path: 'policy.mdx',
      title: 'Policy v1',
      content: '## Rules\n\nOriginal policy.',
    });
    await docs.replaceDoc(ownerUser, {
      space: 'rest-lock',
      path: 'policy.mdx',
      content: docContent('Policy v2', '## Rules\n\nUpdated policy.'),
      expectedVersion: 1,
    });

    const apiKey = createApiKeyPrincipal({
      keyId: 'key_rest_locked',
      keyName: 'REST Locked Key',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['admin'],
      pathPrefixes: ['space:space_rest_lock:'],
      spaceIds: ['space_rest_lock'],
    });

    const trustedHeaders = {
      host: '127.0.0.1:3000',
      origin: 'http://127.0.0.1:3000',
      'content-type': 'application/json',
    };
    const authSpy = vi.spyOn(principalMod, 'requireAuthenticated');
    try {
      // API key via REST: GET succeeds, POST/PUT/DELETE /api/admin/doc & POST /api/admin/revisions ALL return 403 forbidden!
      authSpy.mockResolvedValue(apiKey);

      const keyGet = await adminDocGet(
        new Request('http://127.0.0.1:3000/api/admin/doc?space=rest-lock&path=policy.mdx', {
          headers: trustedHeaders,
        }),
      );
      expect(keyGet.status).toBe(200);

      const keyPost = await adminDocPost(
        new Request('http://127.0.0.1:3000/api/admin/doc', {
          method: 'POST',
          headers: trustedHeaders,
          body: JSON.stringify({ space: 'rest-lock', path: 'blocked.mdx', title: 'Blocked', content: 'No' }),
        }),
      );
      expect(keyPost.status).toBe(403);
      expect((await keyPost.json()).error).toBe('forbidden');

      const keyPut = await adminDocPut(
        new Request('http://127.0.0.1:3000/api/admin/doc', {
          method: 'PUT',
          headers: trustedHeaders,
          body: JSON.stringify({
            space: 'rest-lock',
            path: 'policy.mdx',
            content: docContent('Hacked', 'Blocked'),
            expectedVersion: 2,
          }),
        }),
      );
      expect(keyPut.status).toBe(403);
      expect((await keyPut.json()).error).toBe('forbidden');

      const keyDelete = await adminDocDelete(
        new Request('http://127.0.0.1:3000/api/admin/doc', {
          method: 'DELETE',
          headers: trustedHeaders,
          body: JSON.stringify({ space: 'rest-lock', path: 'policy.mdx', expectedVersion: 2 }),
        }),
      );
      expect(keyDelete.status).toBe(403);
      expect((await keyDelete.json()).error).toBe('forbidden');

      const keyRestore = await adminRevisionsPost(
        new Request('http://127.0.0.1:3000/api/admin/revisions', {
          method: 'POST',
          headers: trustedHeaders,
          body: JSON.stringify({ space: 'rest-lock', path: 'policy.mdx', version: 1, expectedVersion: 2 }),
        }),
      );
      expect(keyRestore.status).toBe(403);
      expect((await keyRestore.json()).error).toBe('forbidden');

      // importFromZip with API key principal also returns 403 forbidden
      const sampleZip = zipSync({ 'x.mdx': strToU8('---\ntitle: X\n---\n\nBody') });
      await expectDocsError(
        importFromZip(sampleZip, { spaceSlug: 'rest-lock', principal: apiKey }),
        'forbidden',
      );

      // Human user via REST: POST, PUT, DELETE, and restore revision ALL still succeed!
      authSpy.mockResolvedValue(adminUser);
      const humanPost = await adminDocPost(
        new Request('http://127.0.0.1:3000/api/admin/doc', {
          method: 'POST',
          headers: trustedHeaders,
          body: JSON.stringify({ space: 'rest-lock', path: 'human.mdx', title: 'Human', content: 'Allowed' }),
        }),
      );
      expect(humanPost.status).toBe(201);

      const humanPut = await adminDocPut(
        new Request('http://127.0.0.1:3000/api/admin/doc', {
          method: 'PUT',
          headers: trustedHeaders,
          body: JSON.stringify({
            space: 'rest-lock',
            path: 'policy.mdx',
            content: docContent('Policy v3', '## Rules\n\nHuman edit ok.'),
            expectedVersion: 2,
          }),
        }),
      );
      expect(humanPut.status).toBe(200);

      const humanRestore = await adminRevisionsPost(
        new Request('http://127.0.0.1:3000/api/admin/revisions', {
          method: 'POST',
          headers: trustedHeaders,
          body: JSON.stringify({ space: 'rest-lock', path: 'policy.mdx', version: 1, expectedVersion: 3 }),
        }),
      );
      expect(humanRestore.status).toBe(200);

      const humanDelete = await adminDocDelete(
        new Request('http://127.0.0.1:3000/api/admin/doc', {
          method: 'DELETE',
          headers: trustedHeaders,
          body: JSON.stringify({ space: 'rest-lock', path: 'human.mdx', expectedVersion: 1 }),
        }),
      );
      expect(humanDelete.status).toBe(200);
    } finally {
      authSpy.mockRestore();
    }
  });

  it('rejects all 22 Windows reserved device names in validateSpaceSlug with 400 bad_request', () => {
    const windowsReserved = [
      'con',
      'prn',
      'aux',
      'nul',
      'com1',
      'com2',
      'com3',
      'com4',
      'com5',
      'com6',
      'com7',
      'com8',
      'com9',
      'lpt1',
      'lpt2',
      'lpt3',
      'lpt4',
      'lpt5',
      'lpt6',
      'lpt7',
      'lpt8',
      'lpt9',
    ];
    expect(windowsReserved).toHaveLength(22);
    for (const slug of windowsReserved) {
      let caught: unknown;
      try {
        validateSpaceSlug(slug);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DocsError);
      expect((caught as DocsError).code).toBe('bad_request');
      expect((caught as DocsError).status).toBe(400);
    }
  });

  it('counts MCP tool calls strictly per target spaceId so private space calls never increment space_main or anonymous /api/stats', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    await db.insert(schema.spaces).values({
      id: 'space_priv_calls',
      slug: 'priv-calls',
      name: 'Private Calls',
      description: 'Private',
      visibility: 'private',
      allowMcpWrite: true,
      version: 1,
    });
    await db.insert(schema.spaceStats).values({
      spaceId: 'space_priv_calls',
      version: 1,
      docCount: 0,
      revisionCount: 0,
      mcpCallCount: 0,
      contentSignature: '',
    });

    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'public-doc.mdx',
      title: 'Public Doc',
      content: 'Public body.',
    });
    await docs.createDoc(ownerUser, {
      space: 'priv-calls',
      path: 'secret-doc.mdx',
      title: 'Secret Doc',
      content: 'Private body.',
    });

    const privKey = await issueKey(ownerUser, {
      name: 'Priv Call Key',
      scopes: ['read', 'write'],
      pathPrefixes: ['content/docs/*'],
      writeMode: 'direct',
      spaceIds: ['space_priv_calls'],
    });
    const mainKey = await issueKey(ownerUser, {
      name: 'Main Call Key',
      scopes: ['read'],
      pathPrefixes: ['content/docs/*'],
      spaceIds: [DEFAULT_SPACE_ID],
    });

    const invokeMcp = async (token: string, id: number, name: string, args: Record<string, unknown>) => {
      const res = await mcpPost(
        new Request('http://127.0.0.1:3000/api/mcp', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3000',
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        }),
      );
      return { status: res.status, text: await res.text() };
    };

    // 1. Two authorized MCP tool calls against private space `priv-calls`
    const privRead = await invokeMcp(privKey.token, 1, 'read_doc', {
      space: 'priv-calls',
      path: 'secret-doc.mdx',
    });
    expect(privRead.status).toBe(200);
    expect(privRead.text).toContain('Private body.');

    const privTree = await invokeMcp(privKey.token, 2, 'get_tree', { space: 'priv-calls' });
    expect(privTree.status).toBe(200);
    expect(privTree.text).toContain('secret-doc.mdx');

    // 2. Unauthorized / failing MCP call (privKey trying to access `main`) must NOT increment either counter
    const privUnauthorized = await invokeMcp(privKey.token, 3, 'read_doc', {
      space: 'main',
      path: 'public-doc.mdx',
    });
    expect(privUnauthorized.status).toBe(200);
    expect(privUnauthorized.text).toContain('not_found');

    expect(await readCallCount('space_priv_calls')).toBe(2);
    expect(await readCallCount(DEFAULT_SPACE_ID)).toBe(0);

    // Anonymous /api/stats must report `calls: 0` (zero private-space activity leaked!)
    const anonStatsRes = await statsGet(
      new Request('http://127.0.0.1:3000/api/stats', { headers: { host: '127.0.0.1:3000' } }),
    );
    expect(anonStatsRes.status).toBe(200);
    expect((await anonStatsRes.json()).calls).toBe(0);

    // 3. Authorized MCP tool call against `main` increments ONLY `space_main`
    const mainRead = await invokeMcp(mainKey.token, 4, 'read_doc', {
      space: 'main',
      path: 'public-doc.mdx',
    });
    expect(mainRead.status).toBe(200);
    expect(mainRead.text).toContain('Public body.');
    expect(await readCallCount(DEFAULT_SPACE_ID)).toBe(1);
    expect(await readCallCount('space_priv_calls')).toBe(2);
  });

  it('maps PostgreSQL 40P01 deadlock errors in docs service write transactions to 409 version_conflict', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await seedDefaultMembers(db);

    const txSpy = vi.spyOn(db, 'transaction').mockRejectedValueOnce(
      Object.assign(new Error('deadlock detected'), { code: '40P01' }),
    );
    try {
      const err = await expectDocsError(
        docs.createDoc(ownerUser, { space: 'main', path: 'deadlock.mdx', title: 'DL', content: 'Body' }),
        'version_conflict',
      );
      expect(err.status).toBe(409);
      expect(err.message).toBe('Concurrent modification conflict; please retry');
    } finally {
      txSpy.mockRestore();
    }

    const txCauseSpy = vi.spyOn(db, 'transaction').mockRejectedValueOnce(
      Object.assign(new Error('Failed query'), {
        cause: Object.assign(new Error('deadlock detected'), { code: '40P01' }),
      }),
    );
    try {
      const err = await expectDocsError(
        docs.createDoc(ownerUser, { space: 'main', path: 'deadlock2.mdx', title: 'DL2', content: 'Body' }),
        'version_conflict',
      );
      expect(err.status).toBe(409);
      expect(err.message).toBe('Concurrent modification conflict; please retry');
    } finally {
      txCauseSpy.mockRestore();
    }
  });
});

describe('v0.4 Wave 3: MCP media tools (create_asset_upload & list_assets) and per-space counting', () => {
  const TINY_PNG = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
    0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
    0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
    0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
    0x44, 0xae, 0x42, 0x60, 0x82,
  ]);

  it('supports create_asset_upload -> PUT /api/assets/upload/[token] -> list_assets -> GET asset, enforces allow_mcp_write & 404 isolation, and counts calls per space', async () => {
    const tempAssetsDir = mkdtempSync(path.join(os.tmpdir(), 'nextstian-mcp-assets-'));
    const prevAssetsDir = process.env.NEXTSTIAN_ASSETS_DIR;
    process.env.NEXTSTIAN_ASSETS_DIR = tempAssetsDir;

    try {
      const db = await resetDbForTests({ dataDir: 'memory://' });
      await seedDefaultMembers(db);

      await db.insert(schema.spaces).values({
        id: 'space_priv_media',
        slug: 'priv-media',
        name: 'Private Media',
        visibility: 'private',
        allowMcpWrite: true,
      });
      await db.insert(schema.spaceStats).values({
        spaceId: 'space_priv_media',
        version: 1,
        docCount: 0,
        revisionCount: 0,
        mcpCallCount: 0,
        contentSignature: '',
      });
      await db.insert(schema.spaceMembers).values({
        spaceId: 'space_priv_media',
        userId: ownerUser.userId,
        role: 'owner',
      });

      const privIssued = await issueKey(ownerUser, {
        name: 'Private Media Bot',
        scopes: ['read', 'write'],
        pathPrefixes: ['priv-media/*'],
        writeMode: 'direct',
        spaceIds: ['space_priv_media'],
      });
      const mainOnlyIssued = await issueKey(ownerUser, {
        name: 'Main Only Bot',
        scopes: ['read', 'write'],
        pathPrefixes: ['main/*'],
        writeMode: 'direct',
        spaceIds: [DEFAULT_SPACE_ID],
      });

      const privPrincipal = createApiKeyPrincipal({
        keyId: privIssued.key.id,
        keyName: privIssued.key.name,
        userId: ownerUser.userId,
        userRole: ownerUser.role,
        scopes: ['read', 'write'],
        pathPrefixes: ['space:space_priv_media:'],
        spaceIds: ['space_priv_media'],
      });
      const mainOnlyPrincipal = createApiKeyPrincipal({
        keyId: mainOnlyIssued.key.id,
        keyName: mainOnlyIssued.key.name,
        userId: ownerUser.userId,
        userRole: ownerUser.role,
        scopes: ['read', 'write'],
        pathPrefixes: ['space:space_main:'],
        spaceIds: [DEFAULT_SPACE_ID],
      });

      const privServer = createDocsMcpServer(privPrincipal);
      const privClient = new Client({ name: 'priv-media-client', version: '0.4.0' });
      const [privCT, privST] = InMemoryTransport.createLinkedPair();
      await Promise.all([privServer.connect(privST), privClient.connect(privCT)]);

      const mainServer = createDocsMcpServer(mainOnlyPrincipal);
      const mainClient = new Client({ name: 'main-only-client', version: '0.4.0' });
      const [mainCT, mainST] = InMemoryTransport.createLinkedPair();
      await Promise.all([mainServer.connect(mainST), mainClient.connect(mainCT)]);

      try {
        // 1. main-only key trying to list_assets or create_asset_upload on private space gets unified 404
        const unauthList = await callMcpTool<{ error: string }>(mainClient, 'list_assets', {
          space: 'priv-media',
        });
        expect(unauthList.isError).toBe(true);
        expect(unauthList.data.error).toBe('not_found');

        const unauthUpload = await callMcpTool<{ error: string }>(mainClient, 'create_asset_upload', {
          space: 'priv-media',
          filename: 'leak.png',
        });
        expect(unauthUpload.isError).toBe(true);
        expect(unauthUpload.data.error).toBe('not_found');

        // 2. Authorized private key issues short-lived upload URL with sanitized alt
        const uploadTicket = await callMcpTool<{
          uploadUrl: string;
          uploadToken: string;
          assetId: string;
          space: string;
          filename: string;
          maxBytes: number;
          expiresAt: string;
          markdownRef: string;
        }>(privClient, 'create_asset_upload', {
          space: 'priv-media',
          filename: 'arch-diagram.png',
          alt: 'System [Arch]',
        });
        expect(uploadTicket.isError).toBe(false);
        expect(uploadTicket.data.space).toBe('priv-media');
        expect(uploadTicket.data.uploadUrl).toBe(`/api/assets/upload/${uploadTicket.data.uploadToken}`);
        expect(uploadTicket.data.markdownRef).toBe(
          `![System \\[Arch\\]](/api/spaces/priv-media/assets/${uploadTicket.data.assetId})`,
        );

        // 3. PUT /api/assets/upload/[token] consumes single-use token and stores PNG
        const putRes = await assetUploadTokenPut(
          new Request(`http://127.0.0.1:3000${uploadTicket.data.uploadUrl}`, {
            method: 'PUT',
            headers: {
              host: '127.0.0.1:3000',
              'content-type': 'image/png',
            },
            body: TINY_PNG,
          }),
          { params: Promise.resolve({ token: uploadTicket.data.uploadToken }) },
        );
        expect(putRes.status).toBe(201);
        const putBody = (await putRes.json()) as { asset: { id: string; sizeBytes: number } };
        expect(putBody.asset.id).toBe(uploadTicket.data.assetId);
        expect(putBody.asset.sizeBytes).toBe(TINY_PNG.byteLength);

        // 4. list_assets returns the uploaded asset
        const listed = await callMcpTool<{
          space: string;
          assets: Array<{ id: string; filename: string; mimeType: string; sizeBytes: number }>;
        }>(privClient, 'list_assets', { space: 'priv-media' });
        expect(listed.isError).toBe(false);
        expect(listed.data.space).toBe('priv-media');
        expect(listed.data.assets).toHaveLength(1);
        expect(listed.data.assets[0]).toMatchObject({
          id: uploadTicket.data.assetId,
          filename: 'arch-diagram.png',
          mimeType: 'image/png',
          sizeBytes: TINY_PNG.byteLength,
        });

        // 5. GET /api/spaces/priv-media/assets/[id] serves exact PNG bytes with strict security headers
        const getRes = await spaceAssetGet(
          new Request(
            `http://127.0.0.1:3000/api/spaces/priv-media/assets/${uploadTicket.data.assetId}`,
            {
              headers: {
                host: '127.0.0.1:3000',
                authorization: `Bearer ${privIssued.token}`,
              },
            },
          ),
          { params: Promise.resolve({ slug: 'priv-media', id: uploadTicket.data.assetId }) },
        );
        expect(getRes.status).toBe(200);
        expect(getRes.headers.get('x-content-type-options')).toBe('nosniff');
        expect(getRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
        expect(getRes.headers.get('cache-control')).toBe('private, no-store');
        const downloaded = new Uint8Array(await getRes.arrayBuffer());
        expect(downloaded).toEqual(TINY_PNG);

        // 6. Private space MCP calls incremented ONLY space_priv_media, NEVER space_main!
        expect(await readCallCount('space_priv_media')).toBe(2);
        expect(await readCallCount(DEFAULT_SPACE_ID)).toBe(0);

        // 7. allow_mcp_write = false blocks create_asset_upload (forbidden) while list_assets still succeeds
        await db
          .update(schema.spaces)
          .set({ allowMcpWrite: false })
          .where(eq(schema.spaces.id, 'space_priv_media'));

        const blockedUpload = await callMcpTool<{ error: string }>(
          privClient,
          'create_asset_upload',
          {
            space: 'priv-media',
            filename: 'blocked.png',
          },
        );
        expect(blockedUpload.isError).toBe(true);
        expect(blockedUpload.data.error).toBe('forbidden');

        const stillReadableList = await callMcpTool<{ assets: unknown[] }>(
          privClient,
          'list_assets',
          { space: 'priv-media' },
        );
        expect(stillReadableList.isError).toBe(false);
        expect(stillReadableList.data.assets).toHaveLength(1);
        expect(await readCallCount('space_priv_media')).toBe(3);
        expect(await readCallCount(DEFAULT_SPACE_ID)).toBe(0);

        // 8. Path-prefix-restricted key is denied MCP create_asset_upload (forbidden); a propose-only key gets a pending upload
        const prefixIssued = await issueKey(ownerUser, {
          name: 'Prefix Restricted Media Bot',
          scopes: ['read', 'write'],
          pathPrefixes: ['main/mcp/*'],
          writeMode: 'direct',
          spaceIds: [DEFAULT_SPACE_ID],
        });
        const prefixPrincipal = createApiKeyPrincipal({
          keyId: prefixIssued.key.id,
          keyName: prefixIssued.key.name,
          userId: ownerUser.userId,
          userRole: ownerUser.role,
          scopes: ['read', 'write'],
          pathPrefixes: ['space:space_main:mcp'],
          spaceIds: [DEFAULT_SPACE_ID],
        });
        const proposeIssued = await issueKey(ownerUser, {
          name: 'Propose Mode Media Bot',
          scopes: ['read', 'write'],
          pathPrefixes: ['*'],
          spaceIds: [DEFAULT_SPACE_ID],
          writeMode: 'propose',
        });
        const proposePrincipal = createApiKeyPrincipal({
          keyId: proposeIssued.key.id,
          keyName: proposeIssued.key.name,
          userId: ownerUser.userId,
          userRole: ownerUser.role,
          scopes: ['read', 'write'],
          pathPrefixes: [''],
          spaceIds: [DEFAULT_SPACE_ID],
          writeMode: 'propose',
        });

        for (const restrictedPrincipal of [prefixPrincipal, proposePrincipal]) {
          const rServer = createDocsMcpServer(restrictedPrincipal);
          const rClient = new Client({ name: 'restricted-media-client', version: '0.4.0' });
          const [rCT, rST] = InMemoryTransport.createLinkedPair();
          await Promise.all([rServer.connect(rST), rClient.connect(rCT)]);
          try {
            const upload = await callMcpTool<{ error?: string; pendingReview?: boolean }>(
              rClient,
              'create_asset_upload',
              {
                space: 'main',
                filename: 'restricted.png',
              },
            );
            if (restrictedPrincipal === proposePrincipal) {
              expect(upload.isError).toBeFalsy();
              expect(upload.data.pendingReview).toBe(true);
            } else {
              expect(upload.isError).toBe(true);
              expect(upload.data.error).toBe('forbidden');
            }
          } finally {
            await rClient.close();
            await rServer.close();
          }
        }
      } finally {
        await privClient.close();
        await privServer.close();
        await mainClient.close();
        await mainServer.close();
      }
    } finally {
      if (prevAssetsDir === undefined) delete process.env.NEXTSTIAN_ASSETS_DIR;
      else process.env.NEXTSTIAN_ASSETS_DIR = prevAssetsDir;
      rmSync(tempAssetsDir, { recursive: true, force: true });
    }
  });
});
