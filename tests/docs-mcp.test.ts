import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as llmsFullGet } from '@/app/llms-full.txt/route';
import { GET as llmsMdxGet } from '@/app/llms.mdx/[...path]/route';
import { GET as llmsGet } from '@/app/llms.txt/route';
import { POST as mcpPost } from '@/app/api/mcp/route';
import { issueKey } from '@/lib/auth/keys';
import {
  ANONYMOUS_PRINCIPAL,
  createApiKeyPrincipal,
  createUserPrincipal,
  type Principal,
} from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema } from '@/lib/db';
import { FolderMetaSchema, sanitizeFolderMeta, validateFolderMeta } from '@/lib/docs/meta-schema';
import { parseDocsRouteSlug } from '@/lib/docs/paths';
import { countToolCall, readCallCount } from '@/lib/docs/revisions';
import * as docs from '@/lib/docs/service';
import {
  buildSource,
  clearSearchCacheForTests,
  getSourceMeta,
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
  await resetDbForTests({ dataDir: 'memory://' });
});

afterAll(async () => {
  await closeDb();
});

describe('DB-backed docs service, transactions & optimistic locking', () => {
  it('supports full CRUD, tree ordering, stats, revisions, and restoreRevision with real actor & restoredFrom', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });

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
      path: 'guide/locks.mdx',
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

    await docs.createDoc(adminUser, { path: 'src/a.mdx', title: 'A', content: 'Doc A' });
    await docs.createDoc(adminUser, { path: 'src/b.mdx', title: 'B', content: 'Doc B' });
    await docs.createDoc(adminUser, { path: 'dst/x.mdx', title: 'X', content: 'Doc X' });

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
      expect(toolNames).toHaveLength(16);

      // 1. create_doc
      const c1 = await callMcpTool<{ path: string; version: number }>(client, 'create_doc', {
        path: 'index',
        title: 'Home',
        content: '## Welcome\n\nMCP test home with keyword Xylophone.',
      });
      expect(c1.isError).toBe(false);
      expect(c1.data.path).toBe('index.mdx');

      const c2 = await callMcpTool<{ path: string; version: number }>(client, 'create_doc', {
        path: 'mcp/alpha',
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
    await docs.createDoc(adminUser, { path: 'mcp/allowed.mdx', title: 'Allowed', content: 'MCP doc' });
    await docs.createDoc(adminUser, { path: 'ai/blocked.mdx', title: 'Blocked', content: 'AI doc' });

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

    // 5. Cross-space moveDoc isolates old space's revision history by space_id
    await docs.moveDoc(adminUser, {
      from: 'secret/vault.mdx',
      to: 'main/declassified.mdx',
      expectedVersion: 2,
    });
    const declassifiedHistory = await docs.listRevisions(ANONYMOUS_PRINCIPAL, 'main/declassified.mdx');
    // Only the v3 move revision in `main` is visible; v1 & v2 from `secret` are NOT leaked!
    expect(declassifiedHistory.revisions).toHaveLength(1);
    expect(declassifiedHistory.revisions[0].action).toBe('move');
    expect(declassifiedHistory.revisions[0].spaceId).toBe(DEFAULT_SPACE_ID);
  });
});

describe('Wave R2B hardening: stem conflict, strict meta, prefix case bypass, side-channel, monotonic version, NUL, MCP', () => {
  it('blocks same-stem .md/.mdx conflicts in createDoc and moveDoc with 409 already_exists, and preserves both foo.mdx and foo/index.mdx in buildSource', async () => {
    await docs.createDoc(adminUser, {
      path: 'dup/a.md',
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
      path: 'foo/index.mdx',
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
      path: 'brk/page.mdx',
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
      path: 'Team/secret.mdx',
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

    // Case 1: soft-deleted v1 row directly in DB -> recreated starts at v2
    const v1 = await docs.createDoc(adminUser, {
      path: 'mono/direct.mdx',
      title: 'Direct v1',
      content: 'Original v1.',
    });
    expect(v1.version).toBe(1);
    await db
      .update(schema.documents)
      .set({ deletedAt: new Date() })
      .where(eq(schema.documents.id, v1.docId));

    const recreatedV2 = await docs.createDoc(adminUser, {
      path: 'mono/direct.mdx',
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
      path: 'mono/lifecycle.mdx',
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
      path: 'mono/lifecycle.md', // same stem, different extension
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
            path: 'nulcheck/yaml-escape.mdx',
            content: '---\ntitle: "a\\0b"\n---\n\nHello\n',
          }),
          'bad_request',
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await expectDocsError(
          docs.createDoc(adminUser, { path: 'nulcheck/body.mdx', title: 'Ok', content: 'Body with \0 nul' }),
          'bad_request',
        )
      ).status,
    ).toBe(400);

    await docs.createDoc(adminUser, { path: 'nulcheck/ok.mdx', title: 'Ok', content: 'Clean body.' });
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
      path: 'mcp/overview.mdx',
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

    await db.insert(schema.user).values({
      id: adminUser.userId,
      name: adminUser.name,
      email: adminUser.email,
      emailVerified: true,
      role: 'admin',
    });
    const issued = await issueKey(adminUser, {
      name: 'MCP Header Test Key',
      scopes: ['read', 'write'],
      pathPrefixes: ['content/docs/*'],
    });
    await docs.createDoc(adminUser, {
      path: 'mcp/overview.mdx',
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
