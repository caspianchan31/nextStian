import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DELETE as adminDocDelete,
  PATCH as adminDocPatch,
  POST as adminDocPost,
  PUT as adminDocPut,
} from '@/app/api/admin/doc/route';
import { GET as adminKeysGet, POST as adminKeysPost, PUT as adminKeysPut } from '@/app/api/admin/keys/route';
import { GET as adminProposalsGet } from '@/app/api/admin/proposals/route';
import { GET as adminProposalDetailGet } from '@/app/api/admin/proposals/[id]/route';
import { POST as adminProposalApprovePost } from '@/app/api/admin/proposals/[id]/approve/route';
import { POST as adminProposalRejectPost } from '@/app/api/admin/proposals/[id]/reject/route';
import { GET as statsGet } from '@/app/api/stats/route';
import { issueKey, listKeys, revokeKey, updateKey, verifyToken } from '@/lib/auth/keys';
import * as principalMod from '@/lib/auth/principal';
import {
  ANONYMOUS_PRINCIPAL,
  createApiKeyPrincipal,
  createUserPrincipal,
  type Principal,
} from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import * as docs from '@/lib/docs/service';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import { clearSearchCacheForTests } from '@/lib/docs/source';
import { DocsError } from '@/lib/errors';
import { createDocsMcpServer } from '@/lib/mcp/server';
import {
  approveProposal,
  countPendingProposalsForSpace,
  createProposal,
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
  it('defaults writeMode to propose, persists direct mode, exposes in listKeys/verifyToken, and rejects invalid values with 400', async () => {
    const defaultIssued = await issueKey(ownerUser, {
      name: 'Default Bot',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
    });
    expect(defaultIssued.key.writeMode).toBe('propose');

    const directIssued = await issueKey(ownerUser, {
      name: 'Direct Bot',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'direct',
    });
    expect(directIssued.key.writeMode).toBe('direct');

    // Editing a key without writeMode keeps the mode it already has
    const kept = await updateKey(ownerUser, {
      id: directIssued.key.id,
      name: 'Direct Bot',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
    });
    expect(kept.writeMode).toBe('direct');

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

      const defaultRes = await adminKeysPost(
        makeTrustedRequest('http://127.0.0.1:3000/api/admin/keys', {
          method: 'POST',
          body: { name: 'HTTP Default Key', scopes: ['read', 'write'], pathPrefixes: ['*'] },
        }),
      );
      expect(defaultRes.status).toBe(200);
      expect(((await defaultRes.json()) as { key: { writeMode: string } }).key.writeMode).toBe('propose');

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

describe('API Key second-pass permission editing', () => {
  it('updates the grant in place while preserving the original secret', async () => {
    const issued = await issueKey(ownerUser, {
      name: 'Editable Agent',
      scopes: ['read'],
      pathPrefixes: ['*'],
    });
    const before = await verifyToken(issued.token);
    expect(before?.keyId).toBe(issued.key.id);
    expect(before?.scopes).toEqual(['read']);

    await withMockedUser(ownerUser, async () => {
      const response = await adminKeysPut(
        makeTrustedRequest('http://127.0.0.1:3000/api/admin/keys', {
          method: 'PUT',
          body: {
            id: issued.key.id,
            name: 'Editable Agent Updated',
            scopes: ['read', 'write'],
            pathPrefixes: ['main/engineering/*'],
            spaceIds: [DEFAULT_SPACE_ID],
            writeMode: 'propose',
          },
        }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as { key: { id: string; name: string; scopes: string[]; writeMode: string } };
      expect(body.key.id).toBe(issued.key.id);
      expect(body.key.name).toBe('Editable Agent Updated');
      expect(body.key.scopes).toEqual(['read', 'write']);
      expect(body.key.writeMode).toBe('propose');
    });

    const after = await verifyToken(issued.token);
    expect(after?.keyId).toBe(issued.key.id);
    expect(after?.scopes).toEqual(['read', 'write']);
    expect(after?.writeMode).toBe('propose');
  });

  it('keeps ordinary members from editing another owner key', async () => {
    const issued = await issueKey(ownerUser, {
      name: 'Owner-only key',
      scopes: ['read'],
      pathPrefixes: ['*'],
    });

    await withMockedUser(editorUser, async () => {
      const response = await adminKeysPut(
        makeTrustedRequest('http://127.0.0.1:3000/api/admin/keys', {
          method: 'PUT',
          body: {
            id: issued.key.id,
            name: 'Hijack attempt',
            scopes: ['read', 'write'],
            pathPrefixes: ['*'],
          },
        }),
      );
      expect(response.status).toBe(403);
      expect((await response.json()).error).toBe('forbidden');
    });

    const unchanged = await verifyToken(issued.token);
    expect(unchanged?.keyId).toBe(issued.key.id);
    expect(unchanged?.scopes).toEqual(['read']);
  });

  it('does not update a key that was revoked before the write reached the database', async () => {
    const issued = await issueKey(ownerUser, {
      name: 'Revocation race key',
      scopes: ['read'],
      pathPrefixes: ['*'],
    });
    await revokeKey(ownerUser, issued.key.id);

    await withMockedUser(ownerUser, async () => {
      const response = await adminKeysPut(
        makeTrustedRequest('http://127.0.0.1:3000/api/admin/keys', {
          method: 'PUT',
          body: {
            id: issued.key.id,
            name: 'Should stay revoked',
            scopes: ['read'],
            pathPrefixes: ['*'],
          },
        }),
      );
      expect(response.status).toBe(404);
      expect((await response.json()).error).toBe('not_found');
    });
  });
});

describe('v0.6 page action HTTP contract', () => {
  it('supports rename and move through PATCH, preserves the extension, and rejects stale or read-only writes', async () => {
    const created = await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'qa/mobile-page.mdx',
      title: 'Mobile page action',
      description: 'Page action test',
      content: docContent('Mobile page action', 'Body', 'Page action test'),
    });
    expect(created.version).toBe(1);

    const ownerKey = await issueKey(ownerUser, {
      name: 'Page action owner key',
      scopes: ['read', 'write', 'tree', 'delete'],
      pathPrefixes: ['*'],
      writeMode: 'direct',
    });
    const viewerKey = await issueKey(viewerUser, {
      name: 'Page action viewer key',
      scopes: ['read', 'write', 'tree', 'delete'],
      pathPrefixes: ['*'],
      writeMode: 'direct',
    });

    const renamed = await adminDocPatch(
      makeTrustedRequest('http://127.0.0.1:3000/api/admin/doc', {
        method: 'PATCH',
        headers: { authorization: `Bearer ${ownerKey.token}` },
        body: {
          space: 'main',
          from: 'qa/mobile-page.mdx',
          to: 'qa/renamed-page',
          syncTitle: true,
          expectedVersion: 1,
        },
      }),
    );
    expect(renamed.status).toBe(200);
    const renamedBody = (await renamed.json()) as { path: string; version: number };
    expect(renamedBody.path).toBe('qa/renamed-page.mdx');
    expect(renamedBody.version).toBe(3);
    const renamedDoc = await docs.readDoc(ownerUser, 'qa/renamed-page.mdx', 'main');
    expect(renamedDoc.title).toBe('renamed-page');

    const stale = await adminDocPatch(
      makeTrustedRequest('http://127.0.0.1:3000/api/admin/doc', {
        method: 'PATCH',
        headers: { authorization: `Bearer ${ownerKey.token}` },
        body: {
          space: 'main',
          from: 'qa/renamed-page.mdx',
          to: 'qa/stale-page.mdx',
          expectedVersion: 1,
        },
      }),
    );
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toBe('version_conflict');

    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'qa/keep-human-title.mdx',
      title: 'Human title stays',
      content: docContent('Human title stays', 'Keep the existing title.'),
    });
    const movedWithoutSync = await adminDocPatch(
      makeTrustedRequest('http://127.0.0.1:3000/api/admin/doc', {
        method: 'PATCH',
        headers: { authorization: `Bearer ${ownerKey.token}` },
        body: {
          space: 'main',
          from: 'qa/keep-human-title.mdx',
          to: 'qa/path-only-name.mdx',
          expectedVersion: 1,
        },
      }),
    );
    expect(movedWithoutSync.status).toBe(200);
    const movedWithoutSyncBody = (await movedWithoutSync.json()) as { version: number };
    expect(movedWithoutSyncBody.version).toBe(2);
    const pathOnlyDoc = await docs.readDoc(ownerUser, 'qa/path-only-name.mdx', 'main');
    expect(pathOnlyDoc.title).toBe('Human title stays');

    const viewer = await adminDocPatch(
      makeTrustedRequest('http://127.0.0.1:3000/api/admin/doc', {
        method: 'PATCH',
        headers: { authorization: `Bearer ${viewerKey.token}` },
        body: {
          space: 'main',
          from: 'qa/renamed-page.mdx',
          to: 'qa/viewer-page.mdx',
          expectedVersion: 2,
        },
      }),
    );
    expect(viewer.status).toBe(403);
    expect((await viewer.json()).error).toBe('forbidden');

    const deleted = await adminDocDelete(
      makeTrustedRequest('http://127.0.0.1:3000/api/admin/doc', {
        method: 'DELETE',
        headers: { authorization: `Bearer ${ownerKey.token}` },
        body: { space: 'main', path: 'qa/renamed-page.mdx', expectedVersion: 3 },
      }),
    );
    expect(deleted.status).toBe(200);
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

    // 1. REST POST /api/admin/doc -> blocked with 403 forbidden for propose keys (must use /api/mcp)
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
    expect(restCreateRes.status).toBe(403);
    const restCreateBody = (await restCreateRes.json()) as { error: string; message: string };
    expect(restCreateBody.error).toBe('forbidden');
    expect(restCreateBody.message).toContain('/api/mcp');

    // 2. REST PUT /api/admin/doc -> blocked with 403 forbidden for propose keys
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
    expect(restReplaceRes.status).toBe(403);
    const restReplaceBody = (await restReplaceRes.json()) as { error: string; message: string };
    expect(restReplaceBody.error).toBe('forbidden');
    expect(restReplaceBody.message).toContain('/api/mcp');

    // REST DELETE /api/admin/doc -> blocked with 403 forbidden for propose keys
    const restDeleteRes = await adminDocDelete(
      makeTrustedRequest('http://127.0.0.1:3000/api/admin/doc', {
        method: 'DELETE',
        headers: { authorization: `Bearer ${proposeToken}` },
        body: {
          space: 'main',
          path: 'guides/intro.mdx',
          expectedVersion: 1,
        },
      }),
    );
    expect(restDeleteRes.status).toBe(403);
    expect(((await restDeleteRes.json()) as { error: string }).error).toBe('forbidden');

    // Verify REST 403 rejections created zero proposals
    expect(await db.select().from(schema.proposals)).toHaveLength(0);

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
      expect(mcpCreate.data.proposalId).toMatch(/^prop_/);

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

      const mcpReplace = await callMcpTool<{
        proposed: boolean;
        proposalId: string;
        status: string;
        baseVersion: number | null;
        path: string;
        space: string;
      }>(client, 'replace_doc', {
        space: 'main',
        path: 'guides/intro.mdx',
        content: docContent('Intro Updated', '## Overview\n\nReplaced via MCP.'),
        expectedVersion: 1,
        summary: 'MCP replace proposal',
      });
      expect(mcpReplace.isError).toBe(false);
      expect(mcpReplace.data).toMatchObject({
        proposed: true,
        status: 'pending',
        baseVersion: 1,
        path: 'guides/intro.mdx',
        space: 'main',
      });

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
    expect(createDetail.baseContent).toBe('');

    const approvedCreate = await approveProposal(editorUser, createProp.proposalId!, {
      reviewNote: 'Approved new guide',
    });
    expect(approvedCreate.conflict).toBe(false);
    if (!approvedCreate.conflict) {
      expect(approvedCreate.document.version).toBe(1);
      expect(approvedCreate.proposal.status).toBe('approved');
      expect(approvedCreate.proposal.mergedVersion).toBe(1);
      // Pre-merge baseline for `create` stays `''` even after merge (never equals live proposedContent)
      expect(approvedCreate.proposal.baseContent).toBe('');
      expect(approvedCreate.proposal.currentContent).toBe(approvedCreate.proposal.proposedContent);
      expect(approvedCreate.proposal.currentVersion).toBe(1);
      expect(approvedCreate.proposal.baseContent).not.toBe(approvedCreate.proposal.proposedContent);
    }

    const createDetailAfter = await getProposal(editorUser, createProp.proposalId!);
    expect(createDetailAfter.baseContent).toBe('');
    expect(createDetailAfter.currentContent).toBe(createDetailAfter.proposedContent);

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
    const expectedV1Baseline = patchDetail.baseContent;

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
      // Pre-merge baseline remains v1 revision content, distinct from merged v2 proposedContent
      expect(approvedPatch.proposal.baseContent).toBe(expectedV1Baseline);
      expect(approvedPatch.proposal.baseContent).toContain('Version 1 body.');
      expect(approvedPatch.proposal.baseContent).not.toBe(approvedPatch.proposal.proposedContent);
      expect(approvedPatch.proposal.currentVersion).toBe(2);
      expect(approvedPatch.proposal.currentContent).toBe(approvedPatch.proposal.proposedContent);
    }

    const patchDetailAfter = await getProposal(editorUser, patchProp.proposalId!);
    expect(patchDetailAfter.baseContent).toBe(expectedV1Baseline);
    expect(patchDetailAfter.baseContent).not.toBe(patchDetailAfter.proposedContent);
    expect(patchDetailAfter.currentVersion).toBe(2);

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

  it('allows rejecting stale proposals for cleanup while continuing to return 409 on approved or already rejected proposals', async () => {
    const { token } = await issueKey(ownerUser, {
      name: 'Stale Cleanup Agent',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'propose',
    });
    const agentKey = (await verifyToken(token))!;

    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'stale-cleanup.mdx',
      title: 'Stale Cleanup',
      content: '## Body\n\nv1 content.',
    });

    const staleProp = await docs.replaceDoc(agentKey, {
      space: 'main',
      path: 'stale-cleanup.mdx',
      content: '---\ntitle: Stale Cleanup\n---\n\n## Body\n\nAgent v1 proposal.\n',
      expectedVersion: 1,
      summary: 'Agent stale update',
    });

    // Advance live doc to v2 so approving staleProp marks it as 'stale'
    await docs.replaceDoc(ownerUser, {
      space: 'main',
      path: 'stale-cleanup.mdx',
      content: '---\ntitle: Stale Cleanup\n---\n\n## Body\n\nHuman v2 content.\n',
      expectedVersion: 1,
    });

    const conflictOutcome = await approveProposal(editorUser, staleProp.proposalId!);
    expect(conflictOutcome.conflict).toBe(true);
    expect(conflictOutcome.proposal.status).toBe('stale');

    // Now reject the stale proposal via HTTP route -> 200, transitions stale -> rejected
    const principalSpy = vi.spyOn(principalMod, 'resolvePrincipal').mockResolvedValue(editorUser);
    try {
      const rejectRes = await adminProposalRejectPost(
        makeTrustedRequest(
          `http://127.0.0.1:3000/api/admin/proposals/${staleProp.proposalId!}/reject`,
          {
            method: 'POST',
            body: { reviewNote: 'Superseded by human v2' },
          },
        ),
        { params: Promise.resolve({ id: staleProp.proposalId! }) },
      );
      expect(rejectRes.status).toBe(200);
      const rejectBody = (await rejectRes.json()) as {
        proposal: { status: string; reviewNote: string | null; reviewerId: string | null; reviewerName: string | null; reviewedAt: string | null };
      };
      expect(rejectBody.proposal.status).toBe('rejected');
      expect(rejectBody.proposal.reviewNote).toBe('Superseded by human v2');
      expect(rejectBody.proposal.reviewerId).toBe(editorUser.userId);
      expect(rejectBody.proposal.reviewerName).toBe(editorUser.name);
      expect(rejectBody.proposal.reviewedAt).not.toBeNull();

      // Re-rejecting an already rejected proposal still returns 409
      const reRejectRes = await adminProposalRejectPost(
        makeTrustedRequest(
          `http://127.0.0.1:3000/api/admin/proposals/${staleProp.proposalId!}/reject`,
          { method: 'POST', body: { reviewNote: 'Second reject' } },
        ),
        { params: Promise.resolve({ id: staleProp.proposalId! }) },
      );
      expect(reRejectRes.status).toBe(409);

      // Approved proposal still cannot be rejected (409)
      const okProp = await docs.createDoc(agentKey, {
        space: 'main',
        path: 'approved-doc.mdx',
        title: 'Approved Doc',
        content: '## Ok\n\nApproved.',
      });
      const approved = await approveProposal(editorUser, okProp.proposalId!);
      expect(approved.conflict).toBe(false);

      const rejectApprovedRes = await adminProposalRejectPost(
        makeTrustedRequest(
          `http://127.0.0.1:3000/api/admin/proposals/${okProp.proposalId!}/reject`,
          { method: 'POST', body: { reviewNote: 'Too late' } },
        ),
        { params: Promise.resolve({ id: okProp.proposalId! }) },
      );
      expect(rejectApprovedRes.status).toBe(409);
    } finally {
      principalSpy.mockRestore();
    }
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

describe('Wave R1B: member-only proposal visibility, space lock on write, and pre-merge baseContent', () => {
  it('enforces member-only visibility on public & internal spaces (403), uniform 404 on private spaces, and allows all member roles + site owner', async () => {
    const spaceAdminUser = createUserPrincipal({
      id: 'u_prop_space_admin',
      email: 'space-admin@example.com',
      name: 'Ada SpaceAdmin',
      role: 'member',
    });
    const spaceOwnerUser = createUserPrincipal({
      id: 'u_prop_space_owner',
      email: 'space-owner@example.com',
      name: 'Owen SpaceOwner',
      role: 'member',
    });
    const nonMemberSiteAdmin = createUserPrincipal({
      id: 'u_prop_site_admin',
      email: 'site-admin@example.com',
      name: 'Sam SiteAdmin',
      role: 'admin',
    });
    const globalOwnerNotInTable = createUserPrincipal({
      id: 'u_prop_global_owner',
      email: 'global-owner@example.com',
      name: 'Grace GlobalOwner',
      role: 'owner',
    });

    await db
      .insert(schema.user)
      .values([
        {
          id: spaceAdminUser.userId,
          name: spaceAdminUser.name,
          email: spaceAdminUser.email,
          emailVerified: true,
          role: 'member',
        },
        {
          id: spaceOwnerUser.userId,
          name: spaceOwnerUser.name,
          email: spaceOwnerUser.email,
          emailVerified: true,
          role: 'member',
        },
        {
          id: nonMemberSiteAdmin.userId,
          name: nonMemberSiteAdmin.name,
          email: nonMemberSiteAdmin.email,
          emailVerified: true,
          role: 'admin',
        },
        {
          id: globalOwnerNotInTable.userId,
          name: globalOwnerNotInTable.name,
          email: globalOwnerNotInTable.email,
          emailVerified: true,
          role: 'owner',
        },
      ])
      .onConflictDoNothing();

    await db.insert(schema.spaces).values([
      {
        id: 'space_internal',
        slug: 'internal-hub',
        name: 'Internal Hub',
        visibility: 'internal',
        allowMcpWrite: true,
        createdBy: ownerUser.userId,
      },
      {
        id: 'space_priv_iso',
        slug: 'priv-iso',
        name: 'Private Iso',
        visibility: 'private',
        allowMcpWrite: true,
        createdBy: ownerUser.userId,
      },
    ]);

    // Add all 4 explicit space roles to both `main` (public) and `internal-hub` (internal)
    await db
      .insert(schema.spaceMembers)
      .values([
        { spaceId: DEFAULT_SPACE_ID, userId: spaceAdminUser.userId, role: 'admin' },
        { spaceId: DEFAULT_SPACE_ID, userId: spaceOwnerUser.userId, role: 'owner' },
        { spaceId: 'space_internal', userId: viewerUser.userId, role: 'viewer' },
        { spaceId: 'space_internal', userId: editorUser.userId, role: 'editor' },
        { spaceId: 'space_internal', userId: spaceAdminUser.userId, role: 'admin' },
        { spaceId: 'space_internal', userId: spaceOwnerUser.userId, role: 'owner' },
        { spaceId: 'space_priv_iso', userId: viewerUser.userId, role: 'viewer' },
      ])
      .onConflictDoNothing();

    const { token: proposeToken } = await issueKey(ownerUser, {
      name: 'Visibility Bot',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      spaceIds: [DEFAULT_SPACE_ID, 'space_internal', 'space_priv_iso'],
      writeMode: 'propose',
    });
    const proposeKey = (await verifyToken(proposeToken))!;

    const pubProp = await docs.createDoc(proposeKey, {
      space: 'main',
      path: 'pub-draft.mdx',
      title: 'Public Draft',
      content: '## Public\n\nUnpublished draft.',
    });
    const intProp = await docs.createDoc(proposeKey, {
      space: 'internal-hub',
      path: 'int-draft.mdx',
      title: 'Internal Draft',
      content: '## Internal\n\nInternal draft.',
    });
    const privProp = await docs.createDoc(proposeKey, {
      space: 'priv-iso',
      path: 'priv-draft.mdx',
      title: 'Private Draft',
      content: '## Private\n\nSecret draft.',
    });

    // Non-member logged-in users (regular member AND non-member site admin):
    // - public & internal spaces -> 403 forbidden on explicit space list & detail
    // - private space -> 404 not_found (no side channel)
    // - global list (no space param) -> 200 with empty list (auto-filtered)
    // - countPendingProposalsForSpace -> 0
    for (const nonMember of [outsiderUser, nonMemberSiteAdmin]) {
      await expectDocsError(listProposals(nonMember, { spaceSlug: 'main' }), 'forbidden');
      await expectDocsError(listProposals(nonMember, { spaceSlug: 'internal-hub' }), 'forbidden');
      await expectDocsError(listProposals(nonMember, { spaceSlug: 'priv-iso' }), 'not_found');

      await expectDocsError(getProposal(nonMember, pubProp.proposalId!), 'forbidden');
      await expectDocsError(getProposal(nonMember, intProp.proposalId!), 'forbidden');
      await expectDocsError(getProposal(nonMember, privProp.proposalId!), 'not_found');

      const global = await listProposals(nonMember);
      expect(global.proposals).toHaveLength(0);
      expect(global.counts.all).toBe(0);

      expect(await countPendingProposalsForSpace(nonMember, DEFAULT_SPACE_ID)).toBe(0);
      expect(await countPendingProposalsForSpace(nonMember, 'space_internal')).toBe(0);
      expect(await countPendingProposalsForSpace(nonMember, 'space_priv_iso')).toBe(0);

      await withMockedUser(nonMember, async () => {
        const pubListRes = await adminProposalsGet(
          makeTrustedRequest('http://127.0.0.1:3000/api/admin/proposals?space=main'),
        );
        expect(pubListRes.status).toBe(403);

        const intListRes = await adminProposalsGet(
          makeTrustedRequest('http://127.0.0.1:3000/api/admin/proposals?space=internal-hub'),
        );
        expect(intListRes.status).toBe(403);

        const privListRes = await adminProposalsGet(
          makeTrustedRequest('http://127.0.0.1:3000/api/admin/proposals?space=priv-iso'),
        );
        expect(privListRes.status).toBe(404);

        const pubDetailRes = await adminProposalDetailGet(
          makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${pubProp.proposalId}`),
          { params: Promise.resolve({ id: pubProp.proposalId! }) },
        );
        expect(pubDetailRes.status).toBe(403);

        const intDetailRes = await adminProposalDetailGet(
          makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${intProp.proposalId}`),
          { params: Promise.resolve({ id: intProp.proposalId! }) },
        );
        expect(intDetailRes.status).toBe(403);

        const privDetailRes = await adminProposalDetailGet(
          makeTrustedRequest(`http://127.0.0.1:3000/api/admin/proposals/${privProp.proposalId}`),
          { params: Promise.resolve({ id: privProp.proposalId! }) },
        );
        expect(privDetailRes.status).toBe(404);

        const globalRes = await adminProposalsGet(
          makeTrustedRequest('http://127.0.0.1:3000/api/admin/proposals'),
        );
        expect(globalRes.status).toBe(200);
        const globalJson = (await globalRes.json()) as { proposals: unknown[]; counts: { all: number } };
        expect(globalJson.proposals).toHaveLength(0);
        expect(globalJson.counts.all).toBe(0);

        const statsRes = await statsGet(
          makeTrustedRequest('http://127.0.0.1:3000/api/stats?space=main'),
        );
        expect(statsRes.status).toBe(200);
        expect(((await statsRes.json()) as { pendingProposals: number }).pendingProposals).toBe(0);
      });
    }

    // Anonymous countPendingProposalsForSpace is always 0
    expect(await countPendingProposalsForSpace(ANONYMOUS_PRINCIPAL, DEFAULT_SPACE_ID)).toBe(0);
    expect(await countPendingProposalsForSpace(ANONYMOUS_PRINCIPAL, 'space_internal')).toBe(0);

    // All 4 space member roles (viewer, editor, admin, owner) AND site owner (even without space_members row) can read
    for (const allowedUser of [
      viewerUser,
      editorUser,
      spaceAdminUser,
      spaceOwnerUser,
      globalOwnerNotInTable,
    ]) {
      const pubList = await listProposals(allowedUser, { spaceSlug: 'main' });
      expect(pubList.proposals.map((p) => p.id)).toContain(pubProp.proposalId);
      const intList = await listProposals(allowedUser, { spaceSlug: 'internal-hub' });
      expect(intList.proposals.map((p) => p.id)).toContain(intProp.proposalId);

      const pubDetail = await getProposal(allowedUser, pubProp.proposalId!);
      expect(pubDetail.id).toBe(pubProp.proposalId);
      const intDetail = await getProposal(allowedUser, intProp.proposalId!);
      expect(intDetail.id).toBe(intProp.proposalId);

      expect(await countPendingProposalsForSpace(allowedUser, DEFAULT_SPACE_ID)).toBe(1);
      expect(await countPendingProposalsForSpace(allowedUser, 'space_internal')).toBe(1);
    }

    // Global owner (not in space_members) can also read private space proposals
    const privDetailForGlobalOwner = await getProposal(globalOwnerNotInTable, privProp.proposalId!);
    expect(privDetailForGlobalOwner.id).toBe(privProp.proposalId);
    expect(await countPendingProposalsForSpace(globalOwnerNotInTable, 'space_priv_iso')).toBe(1);
  });

  it('locks target space row in createProposal and returns 404 (zero 500 FK errors) when space is deleted before or concurrently during write', async () => {
    await db.insert(schema.spaces).values({
      id: 'space_ephemeral',
      slug: 'ephemeral',
      name: 'Ephemeral Space',
      visibility: 'public',
      allowMcpWrite: true,
      createdBy: ownerUser.userId,
    });
    await db.insert(schema.spaceMembers).values({
      spaceId: 'space_ephemeral',
      userId: ownerUser.userId,
      role: 'owner',
    });

    const { token } = await issueKey(ownerUser, {
      name: 'Ephemeral Bot',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      spaceIds: ['space_ephemeral'],
      writeMode: 'propose',
    });
    const proposeKey = (await verifyToken(token))!;

    // 1. Concurrent race: space exists during resolveAuthorizedSpace, then gets deleted right before tx locks `spaces` FOR NO KEY UPDATE
    const origTransaction = db.transaction.bind(db);
    const txSpy = vi.spyOn(db, 'transaction').mockImplementationOnce(async (callback, config) => {
      await db.delete(schema.spaces).where(eq(schema.spaces.id, 'space_ephemeral'));
      return origTransaction(callback, config);
    });

    await expectDocsError(
      createProposal(proposeKey, {
        spaceSlug: 'ephemeral',
        documentId: null,
        path: 'race-page.mdx',
        title: 'Race Page',
        action: 'create',
        baseVersion: null,
        proposedContent: docContent('Race Page', '## Body\n\nHello.'),
      }),
      'not_found',
    );
    expect(txSpy).toHaveBeenCalledTimes(1);

    // 2. Already-deleted space returns 404 not_found as well
    await expectDocsError(
      createProposal(proposeKey, {
        spaceSlug: 'ephemeral',
        documentId: null,
        path: 'after-delete.mdx',
        title: 'After Delete',
        action: 'create',
        baseVersion: null,
        proposedContent: docContent('After Delete', '## Body\n\nGone.'),
      }),
      'not_found',
    );

    // 3. PostgreSQL deadlock 40P01 maps cleanly to 409 version_conflict
    const deadlockErr = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    vi.spyOn(db, 'transaction').mockRejectedValueOnce(deadlockErr);
    await expectDocsError(
      createProposal(
        createApiKeyPrincipal({
          keyId: proposeKey.keyId,
          keyName: proposeKey.keyName,
          userId: ownerUser.userId,
          userRole: 'owner',
          scopes: ['read', 'write'],
          pathPrefixes: ['*'],
          spaceIds: [DEFAULT_SPACE_ID],
          writeMode: 'propose',
        }),
        {
          spaceSlug: 'main',
          documentId: null,
          path: 'deadlock-page.mdx',
          title: 'Deadlock Page',
          action: 'create',
          baseVersion: null,
          proposedContent: docContent('Deadlock Page', '## Body\n\nRetry me.'),
        },
      ),
      'version_conflict',
    );
  });

  it('returns accurate baseContent on reject and fallback path lookup, and returns null currentContent/currentVersion when target doc is soft-deleted', async () => {
    const originalDoc = await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'guides/lifecycle.mdx',
      title: 'Lifecycle',
      content: '## Status\n\nOriginal live v1 body.',
    });

    const { token } = await issueKey(ownerUser, {
      name: 'Lifecycle Bot',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'propose',
    });
    const agentKey = (await verifyToken(token))!;

    // 1. Reject create proposal -> baseContent is ''
    const createProp = await docs.createDoc(agentKey, {
      space: 'main',
      path: 'guides/rejected-create.mdx',
      title: 'Rejected Create',
      content: '## Body\n\nNew doc content.',
    });
    const rejectedCreate = await rejectProposal(editorUser, createProp.proposalId!, {
      reviewNote: 'Not needed',
    });
    expect(rejectedCreate.baseContent).toBe('');
    expect(rejectedCreate.proposedContent).toContain('New doc content.');

    // 2. Patch proposal on existing doc, then soft-delete target doc AND recreate a brand-new doc at the same path
    const patchProp = await docs.patchSection(agentKey, {
      space: 'main',
      path: 'guides/lifecycle.mdx',
      heading: 'Status',
      content: 'Proposed v2 edit.',
      mode: 'replace',
      expectedVersion: 1,
    });

    await docs.deleteDoc(ownerUser, {
      space: 'main',
      path: 'guides/lifecycle.mdx',
      expectedVersion: 1,
    });

    // Pending proposal on soft-deleted doc MUST report currentContent: null, currentVersion: null
    const detailAfterDelete = await getProposal(editorUser, patchProp.proposalId!);
    expect(detailAfterDelete.currentContent).toBeNull();
    expect(detailAfterDelete.currentVersion).toBeNull();
    expect(detailAfterDelete.baseContent).toContain('Original live v1 body.');
    expect(detailAfterDelete.baseContent).not.toBe(detailAfterDelete.proposedContent);

    // Even if another document is created at the same path later, this update proposal's target doc is still deleted
    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'guides/lifecycle.mdx',
      title: 'Recreated Lifecycle',
      content: '## Status\n\nBrand new document.',
    });
    const detailAfterRecreate = await getProposal(editorUser, patchProp.proposalId!);
    expect(detailAfterRecreate.currentContent).toBeNull();
    expect(detailAfterRecreate.currentVersion).toBeNull();
    expect(detailAfterRecreate.baseContent).toContain('Original live v1 body.');

    // Attempting to approve persists status='stale' and returns HTTP 409
    await withMockedUser(editorUser, async () => {
      const approveRes = await adminProposalApprovePost(
        makeTrustedRequest(
          `http://127.0.0.1:3000/api/admin/proposals/${patchProp.proposalId}/approve`,
          { method: 'POST' },
        ),
        { params: Promise.resolve({ id: patchProp.proposalId! }) },
      );
      expect(approveRes.status).toBe(409);
      const body = (await approveRes.json()) as {
        error: string;
        proposal: {
          status: string;
          currentContent: string | null;
          currentVersion: number | null;
          baseContent: string | null;
        };
      };
      expect(body.error).toBe('version_conflict');
      expect(body.proposal.status).toBe('stale');
      expect(body.proposal.currentContent).toBeNull();
      expect(body.proposal.currentVersion).toBeNull();
      expect(body.proposal.baseContent).toContain('Original live v1 body.');
    });

    const [persistedStale] = await db
      .select()
      .from(schema.proposals)
      .where(eq(schema.proposals.id, patchProp.proposalId!));
    expect(persistedStale.status).toBe('stale');

    // 3. Fallback baseContent lookup by (spaceId, path, baseVersion) when proposal.documentId is NULL
    await db
      .update(schema.proposals)
      .set({ documentId: null })
      .where(eq(schema.proposals.id, patchProp.proposalId!));
    expect(originalDoc.version).toBe(1);
    const detailFallback = await getProposal(editorUser, patchProp.proposalId!);
    expect(detailFallback.documentId).toBeNull();
    expect(detailFallback.currentContent).toBeNull();
    expect(detailFallback.currentVersion).toBeNull();
    expect(detailFallback.baseContent).toContain('Original live v1 body.');
  });

  it('orders proposals by status priority (pending -> stale -> approved -> rejected) then createdAt DESC in listProposals and listProposalsForApiKey', async () => {
    const { token } = await issueKey(ownerUser, {
      name: 'Priority Sort Bot',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'propose',
    });
    const agentKey = (await verifyToken(token))!;

    const seedBase = Date.UTC(2026, 0, 1, 10, 0, 0);
    const makeProposal = async (
      id: string,
      path: string,
      status: 'pending' | 'stale' | 'approved' | 'rejected',
      offsetMinutes: number,
    ) => {
      await db.insert(schema.proposals).values({
        id,
        spaceId: DEFAULT_SPACE_ID,
        documentId: null,
        path,
        title: id,
        targetHeading: null,
        action: 'create',
        baseVersion: null,
        proposedContent: docContent(id, 'Body'),
        summary: id,
        status,
        authorKeyId: agentKey.keyId,
        authorName: agentKey.keyName,
        createdAt: new Date(seedBase + offsetMinutes * 60_000),
      });
    };

    // Intentionally insert newer approved/rejected proposals and older pending/stale ones
    await makeProposal('prop_pending_old', 'sort/pending-old.mdx', 'pending', 1);
    await makeProposal('prop_pending_new', 'sort/pending-new.mdx', 'pending', 2);
    await makeProposal('prop_stale_old', 'sort/stale-old.mdx', 'stale', 3);
    await makeProposal('prop_stale_new', 'sort/stale-new.mdx', 'stale', 4);
    await makeProposal('prop_approved_old', 'sort/approved-old.mdx', 'approved', 5);
    await makeProposal('prop_approved_new', 'sort/approved-new.mdx', 'approved', 6);
    await makeProposal('prop_rejected_old', 'sort/rejected-old.mdx', 'rejected', 7);
    await makeProposal('prop_rejected_new', 'sort/rejected-new.mdx', 'rejected', 8);

    const expectedOrder = [
      'prop_pending_new',
      'prop_pending_old',
      'prop_stale_new',
      'prop_stale_old',
      'prop_approved_new',
      'prop_approved_old',
      'prop_rejected_new',
      'prop_rejected_old',
    ];

    const userList = await listProposals(editorUser, { spaceSlug: 'main' });
    expect(userList.proposals.map((p) => p.id)).toEqual(expectedOrder);

    const keyList = await listProposalsForApiKey(agentKey, { spaceSlug: 'main' });
    expect(keyList.proposals.map((p) => p.id)).toEqual(expectedOrder);
  });
});

describe('Issue #5 page ACL proposal isolation', () => {
  it('hides proposals targeting a child of an unreadable restricted page', async () => {
    const parent = await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'acl-parent.mdx',
      title: 'ACL Parent',
      content: docContent('ACL Parent', 'Parent body'),
    });
    const child = await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'acl-parent/child.mdx',
      parentId: parent.docId,
      title: 'ACL Child',
      content: docContent('ACL Child', 'Child body'),
    });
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

    const { token } = await issueKey(ownerUser, {
      name: 'ACL proposal bot',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      spaceIds: [DEFAULT_SPACE_ID],
      writeMode: 'propose',
    });
    const proposalKey = (await verifyToken(token))!;
    const proposal = await createProposal(proposalKey, {
      spaceSlug: 'main',
      documentId: child.docId,
      path: child.path,
      title: 'ACL Child',
      action: 'replace',
      baseVersion: child.version,
      proposedContent: docContent('ACL Child', 'Proposed secret body'),
      summary: 'Restricted child update',
    });

    const viewerList = await listProposals(viewerUser, { spaceSlug: 'main' });
    expect(viewerList.proposals.map((item) => item.id)).not.toContain(proposal.id);
    expect(viewerList.counts.all).toBe(0);
    await expectDocsError(getProposal(viewerUser, proposal.id), 'not_found');
    await expectDocsError(approveProposal(editorUser, proposal.id), 'not_found');
    await expectDocsError(rejectProposal(editorUser, proposal.id), 'not_found');
    expect(await countPendingProposalsForSpace(viewerUser, DEFAULT_SPACE_ID)).toBe(0);

    const ownerList = await listProposals(ownerUser, { spaceSlug: 'main' });
    expect(ownerList.proposals.map((item) => item.id)).toContain(proposal.id);
    expect((await getProposal(ownerUser, proposal.id)).id).toBe(proposal.id);
  });
});
