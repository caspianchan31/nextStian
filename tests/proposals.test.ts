import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DELETE as adminDocDelete,
  POST as adminDocPost,
  PUT as adminDocPut,
} from '@/app/api/admin/doc/route';
import { GET as adminKeysGet, POST as adminKeysPost } from '@/app/api/admin/keys/route';
import { GET as adminProposalsGet } from '@/app/api/admin/proposals/route';
import { GET as adminProposalDetailGet } from '@/app/api/admin/proposals/[id]/route';
import { POST as adminProposalApprovePost } from '@/app/api/admin/proposals/[id]/approve/route';
import { POST as adminProposalRejectPost } from '@/app/api/admin/proposals/[id]/reject/route';
import { GET as statsGet } from '@/app/api/stats/route';
import { issueKey, listKeys, verifyToken } from '@/lib/auth/keys';
import * as principalMod from '@/lib/auth/principal';
import {
  ANONYMOUS_PRINCIPAL,
  createApiKeyPrincipal,
  createUserPrincipal,
  type Principal,
} from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import * as docs from '@/lib/docs/service';
import { clearSearchCacheForTests } from '@/lib/docs/source';
import { DocsError } from '@/lib/errors';
import { createDocsMcpServer } from '@/lib/mcp/server';
import {
  approveProposal,
  countPendingProposalsForSpace,
  getProposal,
  listProposals,
  listProposalsForApiKey,
  rejectProposal,
} from '@/lib/proposals/service';

const prevSkipStarterSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

afterAll(async () => {
  if (prevSkipStarterSeed === undefined) {
    delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  } else {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = prevSkipStarterSeed;
  }
  await closeDb();
});

const ownerUser = createUserPrincipal({
  id: 'u_prop_owner',
  email: 'prop-owner@example.com',
  name: 'Olivia Owner',
  role: 'owner',
});

const editorUser = createUserPrincipal({
  id: 'u_prop_editor',
  email: 'prop-editor@example.com',
  name: 'Ethan Editor',
  role: 'member',
});

const viewerUser = createUserPrincipal({
  id: 'u_prop_viewer',
  email: 'prop-viewer@example.com',
  name: 'Vera Viewer',
  role: 'member',
});

const outsiderUser = createUserPrincipal({
  id: 'u_prop_outsider',
  email: 'prop-outsider@example.com',
  name: 'Oscar Outsider',
  role: 'member',
});

function docContent(title: string, body: string, description?: string) {
  const descLine = description ? `description: ${description}\n` : '';
  return `---\ntitle: ${title}\n${descLine}---\n\n${body}\n`;
}

async function seedUsersAndMembers(db: AppDb) {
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
        id: editorUser.userId,
        name: editorUser.name,
        email: editorUser.email,
        emailVerified: true,
        role: 'member',
      },
      {
        id: viewerUser.userId,
        name: viewerUser.name,
        email: viewerUser.email,
        emailVerified: true,
        role: 'member',
      },
      {
        id: outsiderUser.userId,
        name: outsiderUser.name,
        email: outsiderUser.email,
        emailVerified: true,
        role: 'member',
      },
    ])
    .onConflictDoNothing();

  await db
    .insert(schema.spaceMembers)
    .values([
      { spaceId: DEFAULT_SPACE_ID, userId: ownerUser.userId, role: 'owner' },
      { spaceId: DEFAULT_SPACE_ID, userId: editorUser.userId, role: 'editor' },
      { spaceId: DEFAULT_SPACE_ID, userId: viewerUser.userId, role: 'viewer' },
    ])
    .onConflictDoNothing();
}

async function expectDocsError(
  promise: Promise<unknown>,
  code: DocsError['code'],
): Promise<DocsError> {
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
    // Plain text response
  }
  return { isError: Boolean(res.isError), data: data as T };
}

function makeTrustedRequest(
  url: string,
  options?: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
  },
): Request {
  const method = options?.method ?? 'GET';
  const headers: Record<string, string> = {
    origin: 'http://127.0.0.1:3000',
    host: '127.0.0.1:3000',
    ...(options?.body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...options?.headers,
  };
  return new Request(url, {
    method,
    headers,
    ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
}

async function withMockedUser<T>(principal: Principal, fn: () => Promise<T>): Promise<T> {
  const resolveSpy = vi.spyOn(principalMod, 'resolvePrincipal').mockResolvedValue(principal);
  const requireUserSpy =
    principal.kind === 'user'
      ? vi.spyOn(principalMod, 'requireUser').mockResolvedValue(principal)
      : undefined;
  try {
    return await fn();
  } finally {
    resolveSpy.mockRestore();
    requireUserSpy?.mockRestore();
  }
}

let db: AppDb;

beforeEach(async () => {
  vi.restoreAllMocks();
  clearSearchCacheForTests();
  db = await resetDbForTests({ dataDir: 'memory://' });
  await seedUsersAndMembers(db);
});

describe('API Key writeMode persistence and HTTP validation', () => {
  it('defaults writeMode to direct, persists propose mode, exposes in listKeys/verifyToken, and rejects invalid values with 400', async () => {
    const directIssued = await issueKey(ownerUser, {
      name: 'Direct Bot',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
    });
    expect(directIssued.key.writeMode).toBe('direct');

    const proposeIssued = await issueKey(ownerUser, {
      name: 'Propose Bot',
      scopes: ['read', 'write', 'tree', 'delete', 'admin'],
      pathPrefixes: ['*'],
      writeMode: 'propose',
    });
    expect(proposeIssued.key.writeMode).toBe('propose');

    // Persisted in DB and returned by listKeys
    const allKeys = await listKeys(ownerUser);
    const byId = new Map(allKeys.map((k) => [k.id, k]));
    expect(byId.get(directIssued.key.id)?.writeMode).toBe('direct');
    expect(byId.get(proposeIssued.key.id)?.writeMode).toBe('propose');

    // verifyToken preserves writeMode
    const verifiedDirect = await verifyToken(directIssued.token);
    expect(verifiedDirect?.writeMode).toBe('direct');
    const verifiedPropose = await verifyToken(proposeIssued.token);
    expect(verifiedPropose?.writeMode).toBe('propose');

    // Service-level invalid writeMode -> bad_request
    await expectDocsError(
      issueKey(ownerUser, {
        name: 'Invalid Mode Bot',
        scopes: ['read'],
        pathPrefixes: ['*'],
        writeMode: 'invalid' as 'direct',
      }),
      'bad_request',
    );

    // HTTP POST /api/admin/keys accepts writeMode='propose' and rejects invalid values with 400
    await withMockedUser(ownerUser, async () => {
      const okRes = await adminKeysPost(
        makeTrustedRequest('http://127.0.0.1:3000/api/admin/keys', {
          method: 'POST',
          body: {
            name: 'HTTP Propose Key',
            scopes: ['read', 'write'],
            pathPrefixes: ['*'],
            writeMode: 'propose',
          },
        }),
      );
      expect(okRes.status).toBe(200);
      const okBody = (await okRes.json()) as { key: { id: string; writeMode: string } };
      expect(okBody.key.writeMode).toBe('propose');

      const badRes = await adminKeysPost(
        makeTrustedRequest('http://127.0.0.1:3000/api/admin/keys', {
          method: 'POST',
          body: {
            name: 'Bad Mode Key',
            scopes: ['read', 'write'],
            pathPrefixes: ['*'],
            writeMode: 'readonly',
          },
        }),
      );
      expect(badRes.status).toBe(400);
      const badBody = (await badRes.json()) as { error: string };
      expect(badBody.error).toBe('bad_request');

      const listRes = await adminKeysGet(
        makeTrustedRequest('http://127.0.0.1:3000/api/admin/keys'),
      );
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as { keys: Array<{ id: string; writeMode: string }> };
      expect(listBody.keys.find((k) => k.id === okBody.key.id)?.writeMode).toBe('propose');
    });
  });
});

describe('Propose-mode API key interception (REST, service & MCP)', () => {
  it('routes create, patch_section, replace, and update_frontmatter into pending proposals without modifying live docs, revisions, or space_stats, and blocks invalid MDX', async () => {
    // Seed an existing live document
    const seeded = await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'guides/intro.mdx',
      title: 'Intro Guide',
      description: 'Initial desc',
      content: '## Overview\n\nOriginal overview.\n\n## Details\n\nOriginal details.',
    });
    expect(seeded.version).toBe(1);

    const [statsBefore] = await db
      .select()
      .from(schema.spaceStats)
      .where(eq(schema.spaceStats.spaceId, DEFAULT_SPACE_ID));
    const revsBefore = await db.select().from(schema.revisions);

    const { token: proposeToken } = await issueKey(ownerUser, {
      name: 'AI Draft Agent',
      scopes: ['read', 'write', 'tree', 'delete', 'admin'],
      pathPrefixes: ['*'],
      writeMode: 'propose',
    });
    const proposePrincipal = (await verifyToken(proposeToken))!;
    expect(proposePrincipal.writeMode).toBe('propose');

    // 1. REST POST /api/admin/doc -> creates pending proposal, live doc NOT created
    const restCreateRes = await adminDocPost(
      makeTrustedRequest('http://127.0.0.1:3000/api/admin/doc', {
        method: 'POST',
        headers: { authorization: `Bearer ${proposeToken}` },
        body: {
          space: 'main',
          path: 'guides/new-page.mdx',
          title: 'New Proposed Page',
          content: '## Hello\n\nDraft from REST.',
        },
      }),
    );
    expect(restCreateRes.status).toBe(201);
    const restCreateBody = (await restCreateRes.json()) as {
      proposed: boolean;
      proposalId: string;
      status: string;
      baseVersion: number | null;
      path: string;
      space: string;
    };
    expect(restCreateBody).toMatchObject({
      proposed: true,
      status: 'pending',
      baseVersion: null,
      path: 'guides/new-page.mdx',
      space: 'main',
    });
    expect(restCreateBody.proposalId).toMatch(/^prop_/);

    // 2. REST PUT /api/admin/doc -> creates pending replace proposal
    const restReplaceRes = await adminDocPut(
      makeTrustedRequest('http://127.0.0.1:3000/api/admin/doc', {
        method: 'PUT',
        headers: { authorization: `Bearer ${proposeToken}` },
        body: {
          space: 'main',
          path: 'guides/intro.mdx',
          content: docContent('Intro Updated', '## Overview\n\nReplaced via REST.'),
          expectedVersion: 1,
          summary: 'REST proposal summary',
        },
      }),
    );
    expect(restReplaceRes.status).toBe(200);
    const restReplaceBody = (await restReplaceRes.json()) as {
      proposed: boolean;
      proposalId: string;
      status: string;
      baseVersion: number | null;
      path: string;
      space: string;
    };
    expect(restReplaceBody).toMatchObject({
      proposed: true,
      status: 'pending',
      baseVersion: 1,
      path: 'guides/intro.mdx',
      space: 'main',
    });

    // 3. MCP create_doc, patch_section, replace_doc, update_frontmatter
    const server = createDocsMcpServer(proposePrincipal);
    const client = new Client({ name: 'propose-agent', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const mcpCreate = await callMcpTool<{
        proposed: boolean;
        proposalId: string;
        status: string;
        baseVersion: number | null;
        path: string;
        space: string;
      }>(client, 'create_doc', {
        space: 'main',
        path: 'guides/mcp-draft.mdx',
        title: 'MCP Draft',
        content: '## Section\n\nDraft via MCP.',
      });
      expect(mcpCreate.isError).toBe(false);
      expect(mcpCreate.data).toMatchObject({
        proposed: true,
        status: 'pending',
        baseVersion: null,
        path: 'guides/mcp-draft.mdx',
        space: 'main',
      });

      const mcpPatch = await callMcpTool<{
        proposed: boolean;
        proposalId: string;
        status: string;
        baseVersion: number | null;
        path: string;
        space: string;
      }>(client, 'patch_section', {
        space: 'main',
        path: 'guides/intro.mdx',
        heading: 'Overview',
        content: 'Patched overview via MCP.',
        mode: 'replace',
        expectedVersion: 1,
      });
      expect(mcpPatch.isError).toBe(false);
      expect(mcpPatch.data).toMatchObject({
        proposed: true,
        status: 'pending',
        baseVersion: 1,
        path: 'guides/intro.mdx',
        space: 'main',
      });

      const patchDetail = await getProposal(ownerUser, mcpPatch.data.proposalId);
      expect(patchDetail.action).toBe('patch_section');
      expect(patchDetail.targetHeading).toBe('Overview');
      expect(patchDetail.proposedContent).toContain('Patched overview via MCP.');
      expect(patchDetail.proposedContent).toContain('Original details.');

      const mcpFm = await callMcpTool<{
        proposed: boolean;
        proposalId: string;
        status: string;
        baseVersion: number | null;
        path: string;
        space: string;
      }>(client, 'update_frontmatter', {
        space: 'main',
        path: 'guides/intro.mdx',
        set: { description: 'Proposed new description' },
        expectedVersion: 1,
      });
      expect(mcpFm.isError).toBe(false);
      expect(mcpFm.data).toMatchObject({
        proposed: true,
        status: 'pending',
        baseVersion: 1,
        path: 'guides/intro.mdx',
        space: 'main',
      });

      // Invalid MDX must be blocked at proposal time (zero proposal created)
      const beforeCount = (await db.select().from(schema.proposals)).length;
      const badMdx = await callMcpTool<{ error: string }>(client, 'create_doc', {
        space: 'main',
        path: 'guides/xss.mdx',
        title: 'Bad',
        content: 'import evil from "x";\n\n<script>alert(1)</script>',
      });
      expect(badMdx.isError).toBe(true);
      expect(badMdx.data.error).toBe('invalid_content');

      // Stale expectedVersion blocked at proposal time
      const stalePatch = await callMcpTool<{ error: string }>(client, 'patch_section', {
        space: 'main',
        path: 'guides/intro.mdx',
        heading: 'Overview',
        content: 'Wrong version',
        expectedVersion: 99,
      });
      expect(stalePatch.isError).toBe(true);
      expect(stalePatch.data.error).toBe('version_conflict');

      // Duplicate stem on create_doc blocked at proposal time
      const dupCreate = await callMcpTool<{ error: string }>(client, 'create_doc', {
        space: 'main',
        path: 'guides/intro.md',
        title: 'Duplicate',
        content: 'Dup',
      });
      expect(dupCreate.isError).toBe(true);
      expect(dupCreate.data.error).toBe('already_exists');

      expect((await db.select().from(schema.proposals)).length).toBe(beforeCount);
    } finally {
      await client.close();
      await server.close();
    }

    // Verify live documents, revisions, and space_stats (docCount, version, revisionCount) were NOT altered!
    const liveDocs = await db.select().from(schema.documents);
    expect(liveDocs).toHaveLength(1);
    expect(liveDocs[0].version).toBe(1);
    expect(liveDocs[0].content).toContain('Original overview.');

    const revsAfter = await db.select().from(schema.revisions);
    expect(revsAfter).toHaveLength(revsBefore.length);

    const [statsAfter] = await db
      .select()
      .from(schema.spaceStats)
      .where(eq(schema.spaceStats.spaceId, DEFAULT_SPACE_ID));
    expect(statsAfter.version).toBe(statsBefore.version);
    expect(statsAfter.docCount).toBe(statsBefore.docCount);
    expect(statsAfter.revisionCount).toBe(statsBefore.revisionCount);
  });

  it('blocks structural and destructive writes (move_doc, reorder_tree, delete_doc, restore_revision) with 403 forbidden for propose keys', async () => {
    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'guides/target.mdx',
      title: 'Target',
      content: '## Body\n\nKeep me safe.',
    });

    const { token: proposeToken } = await issueKey(ownerUser, {
      name: 'Propose Admin Key',
      scopes: ['admin'],
      pathPrefixes: ['*'],
      writeMode: 'propose',
    });
    const proposePrincipal = (await verifyToken(proposeToken))!;

    // Service-level checks
    await expectDocsError(
      docs.moveDoc(proposePrincipal, {
        space: 'main',
        from: 'guides/target.mdx',
        to: 'guides/moved.mdx',
      }),
      'forbidden',
    );
    await expectDocsError(
      docs.reorderTree(proposePrincipal, {
        space: 'main',
        folder: 'guides',
        pages: ['target'],
      }),
      'forbidden',
    );
    await expectDocsError(
      docs.deleteDoc(proposePrincipal, {
        space: 'main',
        path: 'guides/target.mdx',
      }),
      'forbidden',
    );
    await expectDocsError(
      docs.restoreRevision(proposePrincipal, {
        space: 'main',
        path: 'guides/target.mdx',
        version: 1,
      }),
      'forbidden',
    );

    // REST DELETE /api/admin/doc -> 403
    const deleteRes = await adminDocDelete(
      makeTrustedRequest('http://127.0.0.1:3000/api/admin/doc', {
        method: 'DELETE',
        headers: { authorization: `Bearer ${proposeToken}` },
        body: { space: 'main', path: 'guides/target.mdx' },
      }),
    );
    expect(deleteRes.status).toBe(403);
    expect(((await deleteRes.json()) as { error: string }).error).toBe('forbidden');

    // MCP checks for all 4 destructive tools
    const server = createDocsMcpServer(proposePrincipal);
    const client = new Client({ name: 'propose-agent', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      for (const [toolName, args] of [
        ['move_doc', { space: 'main', from: 'guides/target.mdx', to: 'guides/moved.mdx' }],
        ['reorder_tree', { space: 'main', folder: 'guides', pages: ['target'] }],
        ['delete_doc', { space: 'main', path: 'guides/target.mdx' }],
        ['restore_revision', { space: 'main', path: 'guides/target.mdx', version: 1 }],
      ] as const) {
        const res = await callMcpTool<{ error: string }>(client, toolName, { ...args });
        expect(res.isError).toBe(true);
        expect(res.data.error).toBe('forbidden');
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('blocks propose keys with 403 when target space has allowMcpWrite = false', async () => {
    await db.insert(schema.spaces).values({
      id: 'space_locked',
      slug: 'locked',
      name: 'Locked Space',
      visibility: 'public',
      allowMcpWrite: false,
      createdBy: ownerUser.userId,
    });
    await db.insert(schema.spaceMembers).values({
      spaceId: 'space_locked',
      userId: ownerUser.userId,
      role: 'owner',
    });
    await docs.createDoc(ownerUser, {
      space: 'locked',
      path: 'policy.mdx',
      title: 'Policy',
      content: '## Rules\n\nStrict rules.',
    });

    const { token } = await issueKey(ownerUser, {
      name: 'Locked Space Propose Key',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      spaceIds: ['space_locked'],
      writeMode: 'propose',
    });
    const proposePrincipal = (await verifyToken(token))!;

    await expectDocsError(
      docs.createDoc(proposePrincipal, {
        space: 'locked',
        path: 'draft.mdx',
        title: 'Draft',
        content: 'Should fail',
      }),
      'forbidden',
    );
    await expectDocsError(
      docs.patchSection(proposePrincipal, {
        space: 'locked',
        path: 'policy.mdx',
        heading: 'Rules',
        content: 'Nope',
        expectedVersion: 1,
      }),
      'forbidden',
    );
    await expectDocsError(
      docs.replaceDoc(proposePrincipal, {
        space: 'locked',
        path: 'policy.mdx',
        content: docContent('Policy', 'Nope'),
        expectedVersion: 1,
      }),
      'forbidden',
    );
    await expectDocsError(
      docs.updateFrontmatter(proposePrincipal, {
        space: 'locked',
        path: 'policy.mdx',
        set: { description: 'Nope' },
      }),
      'forbidden',
    );

    expect(await db.select().from(schema.proposals)).toHaveLength(0);
  });
});

describe('Proposal review RBAC, private space isolation, and API key self-approval denial', () => {
  it('denies API keys (403), anonymous (401), non-members on private space (404), and viewers (403), while allowing editors/owners', async () => {
    await db.insert(schema.spaces).values({
      id: 'space_secret',
      slug: 'secret',
      name: 'Secret Space',
      visibility: 'private',
      allowMcpWrite: true,
      createdBy: ownerUser.userId,
    });
    await db.insert(schema.spaceMembers).values([
      { spaceId: 'space_secret', userId: ownerUser.userId, role: 'owner' },
      { spaceId: 'space_secret', userId: editorUser.userId, role: 'editor' },
      { spaceId: 'space_secret', userId: viewerUser.userId, role: 'viewer' },
    ]);

    const { token: proposeToken } = await issueKey(ownerUser, {
      name: 'Secret Propose Agent',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      spaceIds: ['space_secret'],
      writeMode: 'propose',
    });
    const proposeKey = (await verifyToken(proposeToken))!;

    const created = await docs.createDoc(proposeKey, {
      space: 'secret',
      path: 'plan.mdx',
      title: 'Secret Plan',
      content: '## Plan\n\nTop secret.',
    });
    expect(created.proposed).toBe(true);
    const proposalId = created.proposalId!;

    // Anonymous -> 401
    const anonList = await adminProposalsGet(
      makeTrustedRequest('http://127.0.0.1:3000/api/admin/proposals'),
    );
    expect(anonList.status).toBe(401);
    expect(anonList.headers.get('cache-control')).toBe('private, no-store');

    const anonApprove = await adminProposalApprovePost(
      makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${proposalId}/approve`, {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: proposalId }) },
    );
    expect(anonApprove.status).toBe(401);

    // API key attempting to list, view, approve, or reject -> 403 forbidden
    const keyList = await adminProposalsGet(
      makeTrustedRequest('http://127.0.0.1:3000/api/admin/proposals', {
        headers: { authorization: `Bearer ${proposeToken}` },
      }),
    );
    expect(keyList.status).toBe(403);

    const keyGet = await adminProposalDetailGet(
      makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${proposalId}`, {
        headers: { authorization: `Bearer ${proposeToken}` },
      }),
      { params: Promise.resolve({ id: proposalId }) },
    );
    expect(keyGet.status).toBe(403);

    const keyApprove = await adminProposalApprovePost(
      makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${proposalId}/approve`, {
        method: 'POST',
        headers: { authorization: `Bearer ${proposeToken}` },
        body: { reviewNote: 'Self approve attempt' },
      }),
      { params: Promise.resolve({ id: proposalId }) },
    );
    expect(keyApprove.status).toBe(403);

    const keyReject = await adminProposalRejectPost(
      makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${proposalId}/reject`, {
        method: 'POST',
        headers: { authorization: `Bearer ${proposeToken}` },
        body: { reviewNote: 'Self reject attempt' },
      }),
      { params: Promise.resolve({ id: proposalId }) },
    );
    expect(keyReject.status).toBe(403);

    // Non-member outsider -> unified 404 everywhere, and global list hides private proposals
    await withMockedUser(outsiderUser, async () => {
      const globalList = await adminProposalsGet(
        makeTrustedRequest('http://127.0.0.1:3000/api/admin/proposals'),
      );
      expect(globalList.status).toBe(200);
      const listJson = (await globalList.json()) as {
        proposals: unknown[];
        counts: { all: number };
      };
      expect(listJson.proposals).toHaveLength(0);
      expect(listJson.counts.all).toBe(0);

      const spaceList = await adminProposalsGet(
        makeTrustedRequest('http://127.0.0.1:3000/api/admin/proposals?space=secret'),
      );
      expect(spaceList.status).toBe(404);

      const detailRes = await adminProposalDetailGet(
        makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${proposalId}`),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(detailRes.status).toBe(404);

      const approveRes = await adminProposalApprovePost(
        makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${proposalId}/approve`, {
          method: 'POST',
        }),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(approveRes.status).toBe(404);

      const rejectRes = await adminProposalRejectPost(
        makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${proposalId}/reject`, {
          method: 'POST',
        }),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(rejectRes.status).toBe(404);
    });

    // Space viewer -> can read detail (200), but approve/reject denied with 403
    await withMockedUser(viewerUser, async () => {
      const detailRes = await adminProposalDetailGet(
        makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${proposalId}`),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(detailRes.status).toBe(200);

      const approveRes = await adminProposalApprovePost(
        makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${proposalId}/approve`, {
          method: 'POST',
        }),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(approveRes.status).toBe(403);

      const rejectRes = await adminProposalRejectPost(
        makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${proposalId}/reject`, {
          method: 'POST',
        }),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(rejectRes.status).toBe(403);
    });

    // Space editor -> can approve (200)
    await withMockedUser(editorUser, async () => {
      const approveRes = await adminProposalApprovePost(
        makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${proposalId}/approve`, {
          method: 'POST',
          body: { reviewNote: 'Looks great!' },
        }),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(approveRes.status).toBe(200);
      const body = (await approveRes.json()) as {
        proposal: { status: string; reviewNote: string; mergedVersion: number };
        document: { path: string; version: number; spaceSlug: string };
      };
      expect(body.proposal.status).toBe('approved');
      expect(body.proposal.reviewNote).toBe('Looks great!');
      expect(body.proposal.mergedVersion).toBe(1);
      expect(body.document).toMatchObject({
        spaceSlug: 'secret',
        path: 'plan.mdx',
        version: 1,
      });
    });
  });
});

describe('Atomic approval, concurrency, stale persistence, and dual-actor revision trail', () => {
  it('merges create & update proposals atomically with dual-actor revision snapshot, folder_meta update, and version increments', async () => {
    // Seed folder_meta with explicit pages array (without "...") so create approval appends it
    await db.insert(schema.folderMeta).values({
      spaceId: DEFAULT_SPACE_ID,
      folder: 'guides',
      meta: { title: 'Guides', pages: ['existing'] },
      version: 1,
    });
    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'guides/existing.mdx',
      title: 'Existing',
      content: '## Intro\n\nVersion 1 body.',
    });

    const { token } = await issueKey(ownerUser, {
      name: 'Claude Docs Agent',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'propose',
    });
    const agentKey = (await verifyToken(token))!;

    // 1. Propose new document
    const createProp = await docs.createDoc(agentKey, {
      space: 'main',
      path: 'guides/brand-new.mdx',
      title: 'Brand New',
      content: '## Start\n\nProposed content.',
    });
    expect(createProp.proposed).toBe(true);

    const createDetail = await getProposal(editorUser, createProp.proposalId!);
    expect(createDetail.currentContent).toBeNull();
    expect(createDetail.currentVersion).toBeNull();
    expect(createDetail.baseContent).toBeNull();

    const approvedCreate = await approveProposal(editorUser, createProp.proposalId!, {
      reviewNote: 'Approved new guide',
    });
    expect(approvedCreate.conflict).toBe(false);
    if (!approvedCreate.conflict) {
      expect(approvedCreate.document.version).toBe(1);
      expect(approvedCreate.proposal.status).toBe('approved');
      expect(approvedCreate.proposal.mergedVersion).toBe(1);
    }

    // Verify folder_meta appended `brand-new`
    const [folderRow] = await db
      .select()
      .from(schema.folderMeta)
      .where(eq(schema.folderMeta.folder, 'guides'));
    expect((folderRow.meta as { pages?: string[] }).pages).toEqual(['existing', 'brand-new']);

    // 2. Propose patch_section on existing doc
    const patchProp = await docs.patchSection(agentKey, {
      space: 'main',
      path: 'guides/existing.mdx',
      heading: 'Intro',
      content: 'Version 2 from agent proposal.',
      mode: 'replace',
      expectedVersion: 1,
    });
    expect(patchProp.proposed).toBe(true);

    const patchDetail = await getProposal(editorUser, patchProp.proposalId!);
    expect(patchDetail.currentVersion).toBe(1);
    expect(patchDetail.currentContent).toContain('Version 1 body.');
    expect(patchDetail.baseContent).toContain('Version 1 body.');
    expect(patchDetail.proposedContent).toContain('Version 2 from agent proposal.');

    const [spaceBefore] = await db
      .select()
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));

    const approvedPatch = await approveProposal(editorUser, patchProp.proposalId!, {
      reviewNote: 'Verified accuracy',
    });
    expect(approvedPatch.conflict).toBe(false);
    if (!approvedPatch.conflict) {
      expect(approvedPatch.document.version).toBe(2);
      expect(approvedPatch.proposal.status).toBe('approved');
      expect(approvedPatch.proposal.reviewerName).toBe(editorUser.name);
      expect(approvedPatch.proposal.reviewNote).toBe('Verified accuracy');
    }

    // Verify live doc updated and revision records dual-actor + proposal ID + reviewNote
    const live = await docs.readDoc(ownerUser, 'guides/existing.mdx', 'main');
    expect(live.version).toBe(2);
    expect(live.content).toContain('Version 2 from agent proposal.');

    const history = await docs.listRevisions(ownerUser, 'guides/existing.mdx', 'main');
    const latestRev = history.revisions[0];
    expect(latestRev.version).toBe(2);
    expect(latestRev.action).toBe('patch_section');
    expect(latestRev.actor.type).toBe('user');
    expect(latestRev.actor.id).toBe(editorUser.userId);
    expect(latestRev.actor.name).toContain(editorUser.name);
    expect(latestRev.actor.name).toContain('Claude Docs Agent');
    expect(latestRev.summary).toContain(patchProp.proposalId!);
    expect(latestRev.summary).toContain('Claude Docs Agent');
    expect(latestRev.summary).toContain('Verified accuracy');

    // Verify space version incremented
    const [spaceAfter] = await db
      .select()
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    expect(spaceAfter.version).toBe(spaceBefore.version + 1);
  });

  it('allows strictly 1 success (200) and 1 conflict (409) on concurrent approvals of the same pending proposal', async () => {
    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'race.mdx',
      title: 'Race Doc',
      content: '## Body\n\nInitial.',
    });

    const { token } = await issueKey(ownerUser, {
      name: 'Race Agent',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'propose',
    });
    const agentKey = (await verifyToken(token))!;

    const prop = await docs.replaceDoc(agentKey, {
      space: 'main',
      path: 'race.mdx',
      content: docContent('Race Doc', '## Body\n\nUpdated once.'),
      expectedVersion: 1,
    });
    const proposalId = prop.proposalId!;

    await withMockedUser(ownerUser, async () => {
      const [res1, res2] = await Promise.all([
        adminProposalApprovePost(
          makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${proposalId}/approve`, {
            method: 'POST',
            body: { reviewNote: 'First click' },
          }),
          { params: Promise.resolve({ id: proposalId }) },
        ),
        adminProposalApprovePost(
          makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${proposalId}/approve`, {
            method: 'POST',
            body: { reviewNote: 'Second click' },
          }),
          { params: Promise.resolve({ id: proposalId }) },
        ),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 409]);
    });

    // Live doc incremented strictly once (v2)
    const live = await docs.readDoc(ownerUser, 'race.mdx', 'main');
    expect(live.version).toBe(2);
  });

  it('commits status=stale to DB and returns HTTP 409 without overwriting live content when live document version advanced, was deleted, or create path collided', async () => {
    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'evolving.mdx',
      title: 'Evolving',
      content: '## Notes\n\nLive v1.',
    });
    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'doomed.mdx',
      title: 'Doomed',
      content: '## Notes\n\nWill be deleted.',
    });

    const { token } = await issueKey(ownerUser, {
      name: 'Stale Agent',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'propose',
    });
    const agentKey = (await verifyToken(token))!;

    // Proposal 1: based on v1 of evolving.mdx
    const staleUpdateProp = await docs.replaceDoc(agentKey, {
      space: 'main',
      path: 'evolving.mdx',
      content: docContent('Evolving', '## Notes\n\nOutdated AI edit.'),
      expectedVersion: 1,
    });

    // Proposal 2: based on v1 of doomed.mdx
    const deletedDocProp = await docs.replaceDoc(agentKey, {
      space: 'main',
      path: 'doomed.mdx',
      content: docContent('Doomed', '## Notes\n\nEdit after delete.'),
      expectedVersion: 1,
    });

    // Proposal 3: create collision.mdx
    const collisionCreateProp = await docs.createDoc(agentKey, {
      space: 'main',
      path: 'collision.mdx',
      title: 'Agent Collision',
      content: '## Body\n\nAgent version.',
    });

    // Human advances evolving.mdx to v2, deletes doomed.mdx, and creates collision.mdx
    await docs.replaceDoc(ownerUser, {
      space: 'main',
      path: 'evolving.mdx',
      content: docContent('Evolving', '## Notes\n\nHuman v2 content.'),
      expectedVersion: 1,
    });
    await docs.deleteDoc(ownerUser, { space: 'main', path: 'doomed.mdx', expectedVersion: 1 });
    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'collision.mdx',
      title: 'Human Collision',
      content: '## Body\n\nHuman won the path.',
    });

    await withMockedUser(ownerUser, async () => {
      // Approve Proposal 1 -> HTTP 409, status persisted as 'stale' in DB!
      const res1 = await adminProposalApprovePost(
        makeTrustedRequest(
          `http://127.0.0.1:3000/api/admin/proposals/${staleUpdateProp.proposalId}/approve`,
          { method: 'POST' },
        ),
        { params: Promise.resolve({ id: staleUpdateProp.proposalId! }) },
      );
      expect(res1.status).toBe(409);
      const body1 = (await res1.json()) as {
        error: string;
        proposal: { status: string; currentVersion: number; currentContent: string };
      };
      expect(body1.error).toBe('version_conflict');
      expect(body1.proposal.status).toBe('stale');
      expect(body1.proposal.currentVersion).toBe(2);
      expect(body1.proposal.currentContent).toContain('Human v2 content.');

      // Re-query DB directly to prove transaction COMMITTED status='stale' (not rolled back!)
      const [dbRow1] = await db
        .select()
        .from(schema.proposals)
        .where(eq(schema.proposals.id, staleUpdateProp.proposalId!));
      expect(dbRow1.status).toBe('stale');
      expect(dbRow1.reviewedAt).not.toBeNull();
      expect(dbRow1.reviewerId).toBe(ownerUser.userId);

      // Live document was NOT overwritten
      const live1 = await docs.readDoc(ownerUser, 'evolving.mdx', 'main');
      expect(live1.version).toBe(2);
      expect(live1.content).toContain('Human v2 content.');

      // Approve Proposal 2 (deleted doc) -> HTTP 409 + persisted 'stale'
      const res2 = await adminProposalApprovePost(
        makeTrustedRequest(
          `http://127.0.0.1:3000/api/admin/proposals/${deletedDocProp.proposalId}/approve`,
          { method: 'POST' },
        ),
        { params: Promise.resolve({ id: deletedDocProp.proposalId! }) },
      );
      expect(res2.status).toBe(409);
      const [dbRow2] = await db
        .select()
        .from(schema.proposals)
        .where(eq(schema.proposals.id, deletedDocProp.proposalId!));
      expect(dbRow2.status).toBe('stale');

      // Approve Proposal 3 (create path collision) -> HTTP 409 + persisted 'stale' + live doc untouched
      const res3 = await adminProposalApprovePost(
        makeTrustedRequest(
          `http://127.0.0.1:3000/api/admin/proposals/${collisionCreateProp.proposalId}/approve`,
          { method: 'POST' },
        ),
        { params: Promise.resolve({ id: collisionCreateProp.proposalId! }) },
      );
      expect(res3.status).toBe(409);
      const [dbRow3] = await db
        .select()
        .from(schema.proposals)
        .where(eq(schema.proposals.id, collisionCreateProp.proposalId!));
      expect(dbRow3.status).toBe('stale');

      const live3 = await docs.readDoc(ownerUser, 'collision.mdx', 'main');
      expect(live3.content).toContain('Human won the path.');
    });
  });

  it('rejects a pending proposal cleanly and prevents subsequent approve/reject', async () => {
    const { token } = await issueKey(ownerUser, {
      name: 'Reject Test Agent',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'propose',
    });
    const agentKey = (await verifyToken(token))!;

    const prop = await docs.createDoc(agentKey, {
      space: 'main',
      path: 'unwanted.mdx',
      title: 'Unwanted',
      content: '## Draft\n\nPlease reject.',
    });

    const rejected = await rejectProposal(editorUser, prop.proposalId!, {
      reviewNote: 'Out of scope',
    });
    expect(rejected.status).toBe('rejected');
    expect(rejected.reviewNote).toBe('Out of scope');
    expect(rejected.reviewerName).toBe(editorUser.name);
    expect(rejected.reviewedAt).not.toBeNull();

    // Subsequent approve or reject -> version_conflict
    await expectDocsError(approveProposal(ownerUser, prop.proposalId!), 'version_conflict');
    await expectDocsError(rejectProposal(ownerUser, prop.proposalId!), 'version_conflict');
  });
});

describe('MCP list_proposals space & prefix isolation and /api/stats pendingProposals', () => {
  it('strictly isolates list_proposals by spaceIds and pathPrefixes with zero cross-space or cross-prefix leakage', async () => {
    await db.insert(schema.spaces).values({
      id: 'space_eng',
      slug: 'eng',
      name: 'Engineering',
      visibility: 'private',
      allowMcpWrite: true,
      createdBy: ownerUser.userId,
    });
    await db.insert(schema.spaceMembers).values({
      spaceId: 'space_eng',
      userId: ownerUser.userId,
      role: 'owner',
    });

    const { token: fullProposeToken } = await issueKey(ownerUser, {
      name: 'Full Propose Bot',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      spaceIds: [DEFAULT_SPACE_ID, 'space_eng'],
      writeMode: 'propose',
    });
    const fullProposeKey = (await verifyToken(fullProposeToken))!;

    // Create 3 proposals: main/mcp/a.mdx, main/secret/b.mdx, eng/internal.mdx
    const pMcp = await docs.createDoc(fullProposeKey, {
      space: 'main',
      path: 'mcp/a.mdx',
      title: 'MCP A',
      content: '## A\n\nIn mcp prefix.',
    });
    await docs.createDoc(fullProposeKey, {
      space: 'main',
      path: 'secret/b.mdx',
      title: 'Secret B',
      content: '## B\n\nOutside mcp prefix.',
    });
    await docs.createDoc(fullProposeKey, {
      space: 'eng',
      path: 'internal.mdx',
      title: 'Eng Internal',
      content: '## Eng\n\nPrivate space.',
    });

    // Scoped key: ONLY main space and ONLY `mcp` path prefix
    const { token: scopedToken } = await issueKey(ownerUser, {
      name: 'MCP Prefix Reader',
      scopes: ['read'],
      pathPrefixes: ['main/mcp/*'],
      spaceIds: [DEFAULT_SPACE_ID],
      writeMode: 'direct',
    });
    const scopedPrincipal = (await verifyToken(scopedToken))!;

    const server = createDocsMcpServer(scopedPrincipal);
    const client = new Client({ name: 'scoped-reader', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // Unfiltered list_proposals sees ONLY main/mcp/a.mdx (counts also strictly isolated!)
      const listed = await callMcpTool<{
        proposals: Array<{ id: string; spaceSlug: string; path: string; status: string }>;
        counts: { all: number; pending: number };
      }>(client, 'list_proposals', {});
      expect(listed.isError).toBe(false);
      expect(listed.data.proposals).toHaveLength(1);
      expect(listed.data.proposals[0].id).toBe(pMcp.proposalId);
      expect(listed.data.proposals[0].path).toBe('mcp/a.mdx');
      expect(listed.data.counts).toMatchObject({ all: 1, pending: 1 });

      // Filtering by status='approved' returns empty list while counts still reflect allowed scope
      const approvedOnly = await callMcpTool<{
        proposals: unknown[];
        counts: { all: number; pending: number; approved: number };
      }>(client, 'list_proposals', { space: 'main', status: 'approved' });
      expect(approvedOnly.isError).toBe(false);
      expect(approvedOnly.data.proposals).toHaveLength(0);
      expect(approvedOnly.data.counts).toMatchObject({ all: 1, pending: 1, approved: 0 });

      // Querying unauthorized private space `eng` returns unified 404 not_found
      const hiddenSpace = await callMcpTool<{ error: string }>(client, 'list_proposals', {
        space: 'eng',
      });
      expect(hiddenSpace.isError).toBe(true);
      expect(hiddenSpace.data.error).toBe('not_found');
    } finally {
      await client.close();
      await server.close();
    }

    // Write-only API key (no read scope) is denied list_proposals with forbidden
    const writeOnlyKey = createApiKeyPrincipal({
      keyId: 'key_write_only',
      keyName: 'Write Only',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['write'],
      pathPrefixes: [''],
      spaceIds: [DEFAULT_SPACE_ID],
      writeMode: 'propose',
    });
    await expectDocsError(listProposalsForApiKey(writeOnlyKey), 'forbidden');
  });

  it('returns pendingProposals=0 for anonymous /api/stats and live pending count for signed-in members', async () => {
    const { token } = await issueKey(ownerUser, {
      name: 'Stats Propose Agent',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'propose',
    });
    const agentKey = (await verifyToken(token))!;

    const p1 = await docs.createDoc(agentKey, {
      space: 'main',
      path: 'mcp/one.mdx',
      title: 'One',
      content: '## One\n\nDraft 1.',
    });
    await docs.createDoc(agentKey, {
      space: 'main',
      path: 'other/two.mdx',
      title: 'Two',
      content: '## Two\n\nDraft 2.',
    });

    // Service-level check for anonymous
    expect(await countPendingProposalsForSpace(ANONYMOUS_PRINCIPAL, DEFAULT_SPACE_ID)).toBe(0);
    expect(await countPendingProposalsForSpace(editorUser, DEFAULT_SPACE_ID)).toBe(2);

    // HTTP GET /api/stats as anonymous -> ALWAYS 0
    const anonRes = await statsGet(
      makeTrustedRequest('http://127.0.0.1:3000/api/stats?space=main'),
    );
    expect(anonRes.status).toBe(200);
    const anonBody = (await anonRes.json()) as { pendingProposals: number };
    expect(anonBody.pendingProposals).toBe(0);

    // HTTP GET /api/stats as signed-in viewer/editor -> 2
    await withMockedUser(viewerUser, async () => {
      const userRes = await statsGet(
        makeTrustedRequest('http://127.0.0.1:3000/api/stats?space=main'),
      );
      expect(userRes.status).toBe(200);
      const userBody = (await userRes.json()) as { pendingProposals: number };
      expect(userBody.pendingProposals).toBe(2);
    });

    // Approve one proposal -> count drops from 2 to 1
    await approveProposal(editorUser, p1.proposalId!);
    const { counts } = await listProposals(editorUser, { spaceSlug: 'main' });
    expect(counts).toMatchObject({ all: 2, pending: 1, approved: 1, rejected: 0, stale: 0 });

    await withMockedUser(editorUser, async () => {
      const userResAfter = await statsGet(
        makeTrustedRequest('http://127.0.0.1:3000/api/stats?space=main'),
      );
      expect(userResAfter.status).toBe(200);
      const userBodyAfter = (await userResAfter.json()) as { pendingProposals: number };
      expect(userBodyAfter.pendingProposals).toBe(1);
    });
  });
});
