import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ANONYMOUS_PRINCIPAL,
  createApiKeyPrincipal,
  createUserPrincipal,
  type Principal,
} from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema } from '@/lib/db';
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

    // Recreate same path with different casing -> succeeds due to partial unique index
    const recreated = await docs.createDoc(adminUser, {
      path: 'DST/B-Moved.mdx',
      title: 'Recreated B',
      content: 'Fresh start',
    });
    expect(recreated.version).toBe(1);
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
