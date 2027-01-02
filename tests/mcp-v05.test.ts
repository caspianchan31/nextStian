import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { POST as mcpPost } from '@/app/api/mcp/route';
import { buildPlaygroundTemplate } from '@/components/playground';
import { issueKey } from '@/lib/auth/keys';
import { createApiKeyPrincipal, createUserPrincipal, type Principal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { normalizeDocPath, toSegments } from '@/lib/docs/paths';
import { readCallCount } from '@/lib/docs/revisions';
import * as docs from '@/lib/docs/service';
import { clearSearchCacheForTests } from '@/lib/docs/source';
import { DocsError } from '@/lib/errors';
import { PROMPT_NAMES } from '@/lib/mcp/prompts';
import { parseDocResourceUri, RESOURCE_TEMPLATE_URI } from '@/lib/mcp/resources';
import { createDocsMcpServer } from '@/lib/mcp/server';
import { TOOL_CATALOG } from '@/lib/mcp/tool-names';

const prevSkipStarterSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

afterAll(async () => {
  await closeDb();
  if (prevSkipStarterSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = prevSkipStarterSeed;
});

const ownerUser = createUserPrincipal({
  id: 'u_v05_owner',
  email: 'owner@v05.test',
  name: 'V05 Owner',
  role: 'owner',
});

const memberUser = createUserPrincipal({
  id: 'u_v05_member',
  email: 'member@v05.test',
  name: 'V05 Member',
  role: 'member',
});

const SPACE_ENG_ID = 'space_v05_eng';
const SPACE_GUIDE_ID = 'space_v05_guide';
const SPACE_SECRET_ID = 'space_v05_secret';

async function seedBase(db: AppDb) {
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
        id: memberUser.userId,
        name: memberUser.name,
        email: memberUser.email,
        emailVerified: true,
        role: 'member',
      },
    ])
    .onConflictDoNothing();

  await db
    .insert(schema.spaces)
    .values([
      {
        id: SPACE_ENG_ID,
        slug: 'eng',
        name: 'Engineering',
        description: 'Engineering docs',
        visibility: 'internal',
        allowMcpWrite: true,
        version: 1,
      },
      {
        id: SPACE_GUIDE_ID,
        slug: 'guide',
        name: 'Guide',
        description: 'Guide docs',
        visibility: 'public',
        allowMcpWrite: true,
        version: 1,
      },
      {
        id: SPACE_SECRET_ID,
        slug: 'secret',
        name: 'Secret Vault',
        description: 'Private docs',
        visibility: 'private',
        allowMcpWrite: true,
        version: 1,
      },
    ])
    .onConflictDoNothing();

  await db
    .insert(schema.spaceStats)
    .values([
      { spaceId: SPACE_ENG_ID, version: 1, docCount: 0, revisionCount: 0, mcpCallCount: 0, contentSignature: '' },
      { spaceId: SPACE_GUIDE_ID, version: 1, docCount: 0, revisionCount: 0, mcpCallCount: 0, contentSignature: '' },
      { spaceId: SPACE_SECRET_ID, version: 1, docCount: 0, revisionCount: 0, mcpCallCount: 0, contentSignature: '' },
    ])
    .onConflictDoNothing();

  await db
    .insert(schema.spaceMembers)
    .values([
      { spaceId: DEFAULT_SPACE_ID, userId: ownerUser.userId, role: 'owner' },
      { spaceId: DEFAULT_SPACE_ID, userId: memberUser.userId, role: 'editor' },
      { spaceId: SPACE_ENG_ID, userId: ownerUser.userId, role: 'owner' },
      { spaceId: SPACE_ENG_ID, userId: memberUser.userId, role: 'editor' },
      { spaceId: SPACE_GUIDE_ID, userId: ownerUser.userId, role: 'owner' },
      { spaceId: SPACE_GUIDE_ID, userId: memberUser.userId, role: 'editor' },
      { spaceId: SPACE_SECRET_ID, userId: ownerUser.userId, role: 'owner' },
    ])
    .onConflictDoNothing();
}

function docMdx(title: string, body: string, description?: string) {
  const desc = description ? `description: ${description}\n` : '';
  return `---\ntitle: ${title}\n${desc}---\n\n${body}\n`;
}

async function expectDocsError(promise: Promise<unknown>, code: DocsError['code']): Promise<DocsError> {
  try {
    await promise;
    throw new Error(`Expected DocsError("${code}") but resolved`);
  } catch (error) {
    expect(error).toBeInstanceOf(DocsError);
    const docsErr = error as DocsError;
    expect(docsErr.code).toBe(code);
    return docsErr;
  }
}

async function withMcpClient<T>(
  principal: Principal,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const server = createDocsMcpServer(principal);
  const client = new Client({ name: 'v05-test-client', version: '0.5.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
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
    // plain text
  }
  return { isError: Boolean(res.isError), data: data as T };
}

async function readSpaceVersion(db: AppDb, spaceId: string): Promise<number> {
  const [row] = await db
    .select({ version: schema.spaces.version })
    .from(schema.spaces)
    .where(eq(schema.spaces.id, spaceId))
    .limit(1);
  return row?.version ?? 0;
}

beforeEach(async () => {
  clearSearchCacheForTests();
  const db = await resetDbForTests();
  await seedBase(db);
});

describe('v0.5 P2: Duplicate <slug>/ space-prefix guard & Path Guard hardening', () => {
  it('rejects duplicate <slug>/ prefix on MCP/API-key createDoc and moveDoc when top-level <slug>/ folder does not exist', async () => {
    const engApiKey = createApiKeyPrincipal({
      keyId: 'key_eng_dup',
      keyName: 'Eng Bot',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['read', 'write', 'tree'],
      pathPrefixes: [''],
      spaceIds: [SPACE_ENG_ID],
    });

    // Direct API key call with explicit space='eng' and path='eng/arch.mdx' -> 400 bad_request
    const err = await expectDocsError(
      docs.createDoc(engApiKey, {
        space: 'eng',
        path: 'eng/arch.mdx',
        title: 'Arch',
        content: '## Arch\n\nContent.',
      }),
      'bad_request',
    );
    expect(err.status).toBe(400);
    expect(err.message).toContain('When "space" ("eng") is explicitly specified');
    expect(err.message).toContain('without repeating the "eng/" prefix');

    // Case-insensitive match (ENG/arch.mdx) also rejected
    await expectDocsError(
      docs.createDoc(engApiKey, {
        space: 'eng',
        path: 'ENG/arch.mdx',
        title: 'Arch Upper',
        content: 'Body.',
      }),
      'bad_request',
    );

    // MCP user call (`viaMcp: true`) also rejected
    await withMcpClient(ownerUser, async (client) => {
      const mcpRes = await callMcpTool<{ error: string; message: string }>(client, 'create_doc', {
        space: 'eng',
        path: 'eng/runbook.mdx',
        title: 'Runbook',
        content: 'Body.',
      });
      expect(mcpRes.isError).toBe(true);
      expect(mcpRes.data.error).toBe('bad_request');
      expect(mcpRes.data.message).toContain('without repeating the "eng/" prefix');
    });

    // Pure relative path works cleanly
    const created = await docs.createDoc(engApiKey, {
      space: 'eng',
      path: 'arch.mdx',
      title: 'Arch',
      content: '## Overview\n\nClean path.',
    });
    expect(created.path).toBe('arch.mdx');

    // moveDoc target repeating `eng/` is also rejected when `eng/` folder does not exist
    const moveErr = await expectDocsError(
      docs.moveDoc(engApiKey, {
        space: 'eng',
        from: 'arch.mdx',
        to: 'eng/arch-moved.mdx',
      }),
      'bad_request',
    );
    expect(moveErr.message).toContain('without repeating the "eng/" prefix');
  });

  it('allows reading, patching, and creating sibling docs under guide/ when guide/ top-level folder already exists in guide space', async () => {
    // Human Web Editor intentionally creates first `guide/intro.mdx` inside space `guide`
    const existing = await docs.createDoc(ownerUser, {
      space: 'guide',
      path: 'guide/intro.mdx',
      title: 'Guide Intro',
      content: '## Start\n\nInitial intro.',
    });
    expect(existing.path).toBe('guide/intro.mdx');

    const guideKey = createApiKeyPrincipal({
      keyId: 'key_guide_ok',
      keyName: 'Guide Bot',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['read', 'write', 'delete'],
      pathPrefixes: [''],
      spaceIds: [SPACE_GUIDE_ID],
    });

    // Reading existing `guide/intro.mdx` works
    const read = await docs.readDoc(guideKey, 'guide/intro.mdx', 'guide');
    expect(read.path).toBe('guide/intro.mdx');

    // Patching existing `guide/intro.mdx` works
    const patched = await docs.patchSection(
      guideKey,
      {
        space: 'guide',
        path: 'guide/intro.mdx',
        heading: 'Start',
        content: 'Updated intro.',
        expectedVersion: 1,
      },
      { viaMcp: true },
    );
    expect(patched.version).toBe(2);

    // Creating a sibling `guide/next.mdx` inside existing `guide/` folder works via MCP too!
    await withMcpClient(guideKey, async (client) => {
      const sibling = await callMcpTool<{ path: string; version: number }>(client, 'create_doc', {
        space: 'guide',
        path: 'guide/next.mdx',
        title: 'Guide Next',
        content: '## Next\n\nPart 2.',
      });
      expect(sibling.isError).toBe(false);
      expect(sibling.data.path).toBe('guide/next.mdx');
    });
  });

  it('hardens path validation against control chars, bidi overrides, drive prefixes, backslashes, and encoded traversal', () => {
    const badPaths = [
      'C:\\Windows\\System32\\evil.mdx',
      'a\\b.mdx',
      'a/\u0000b.mdx',
      'a/\u202Eb.mdx',
      'a/\u2066b.mdx',
      'a/\nb.mdx',
      'a/%2e%2e/b.mdx',
      '../secret.mdx',
      './dot.mdx',
    ];
    for (const bad of badPaths) {
      expect(() => toSegments(bad)).toThrow(DocsError);
      expect(() => normalizeDocPath(bad)).toThrow(DocsError);
    }
  });
});

describe('v0.5 MCP Resources (nextstian://<space>/<path>) & strict isolation', () => {
  it('exposes resource template, lists only authorized spaces/prefixes, and reads Markdown source with uniform side-channel-free errors', async () => {
    const db = await resetDbForTests();
    await seedBase(db);

    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'index.mdx',
      title: 'Main Home',
      content: '## Home\n\nPublic main index.',
    });
    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'mcp/overview.mdx',
      title: 'MCP Overview',
      content: '## Overview\n\nAllowed MCP doc.',
    });
    const restrictedDoc = await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'mcp/restricted.mdx',
      title: 'Restricted MCP Doc',
      content: '## Restricted\n\nThis must stay hidden from the scoped key.',
    });
    await db
      .update(schema.documents)
      .set({ accessMode: 'restricted' })
      .where(eq(schema.documents.id, restrictedDoc.docId));
    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'ai/private-notes.mdx',
      title: 'AI Notes',
      content: '## Secret AI\n\nOut-of-prefix doc.',
    });
    await docs.createDoc(ownerUser, {
      space: 'secret',
      path: 'vault.mdx',
      title: 'Vault',
      content: '## Top Secret\n\nClassified Obsidian payload.',
    });
    await docs.createDoc(ownerUser, {
      space: 'eng',
      path: '指南/入门.mdx',
      title: '中文入门',
      content: '## 快速开始\n\nUnicode 资源读取。',
    });

    // Scoped member key: ONLY main/mcp/* (no access to main/ai/*, eng, or private secret space)
    const scopedKey = createApiKeyPrincipal({
      keyId: 'key_res_scoped',
      keyName: 'Scoped Resource Reader',
      userId: memberUser.userId,
      userRole: 'member',
      scopes: ['read'],
      pathPrefixes: ['space:space_main:mcp'],
      spaceIds: [DEFAULT_SPACE_ID, SPACE_SECRET_ID], // secret is NOT accessible because member is not in secret space_members!
    });

    await withMcpClient(scopedKey, async (client) => {
      // 1. Resource template registered
      const templates = await client.listResourceTemplates();
      expect(templates.resourceTemplates.some((t) => t.uriTemplate === RESOURCE_TEMPLATE_URI)).toBe(true);

      // 2. resources/list contains ONLY nextstian://main/mcp/overview.mdx
      const listed = await client.listResources();
      expect(listed.resources.map((r) => r.uri)).toEqual(['nextstian://main/mcp/overview.mdx']);
      expect(listed.resources[0].mimeType).toBe('text/markdown');

      // 3. resources/read succeeds for authorized resource
      const okRead = await client.readResource({ uri: 'nextstian://main/mcp/overview.mdx' });
      expect(okRead.contents).toHaveLength(1);
      expect(okRead.contents[0]).toMatchObject({
        uri: 'nextstian://main/mcp/overview.mdx',
        mimeType: 'text/markdown',
      });
      expect('text' in okRead.contents[0] ? okRead.contents[0].text : '').toContain('Allowed MCP doc.');

      // 4. Side-channel check: nonexistent doc, private space doc, and out-of-prefix doc MUST return identical error
      const captureErr = async (uri: string) => {
        try {
          await client.readResource({ uri });
          throw new Error(`Expected readResource(${uri}) to fail`);
        } catch (err) {
          const e = err as { code?: number; message?: string };
          return { code: e.code, message: e.message };
        }
      };

      const errNonexistent = await captureErr('nextstian://main/mcp/does-not-exist.mdx');
      const errOutOfPrefix = await captureErr('nextstian://main/ai/private-notes.mdx');
      const errPrivateSpace = await captureErr('nextstian://secret/vault.mdx');
      const errUnknownSpace = await captureErr('nextstian://ghost-space/index.mdx');

      expect(errNonexistent.message).toContain(docs.NOT_FOUND_MESSAGE);
      expect(errOutOfPrefix).toEqual(errNonexistent);
      expect(errPrivateSpace).toEqual(errNonexistent);
      expect(errUnknownSpace).toEqual(errNonexistent);

      // 5. Malformed / traversal URIs rejected BEFORE URL normalization
      for (const badUri of [
        'https://main/mcp/overview.mdx',
        'file:///etc/passwd',
        'nextstian://main/mcp/../ai/private-notes.mdx',
        'nextstian://main/mcp/%2e%2e/ai/private-notes.mdx',
        'nextstian://main/mcp/overview.mdx?raw=1',
        'nextstian://main/mcp/bad\u0000.mdx',
      ]) {
        await expect(client.readResource({ uri: badUri })).rejects.toThrow();
      }
    });

    // Owner reads Unicode resource in `eng` and private resource in `secret`
    const ownerEngSecretKey = createApiKeyPrincipal({
      keyId: 'key_owner_res',
      keyName: 'Owner Res Bot',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['read'],
      pathPrefixes: [''],
      spaceIds: [SPACE_ENG_ID, SPACE_SECRET_ID],
    });

    await withMcpClient(ownerEngSecretKey, async (client) => {
      const listed = await client.listResources();
      const uris = listed.resources.map((r) => r.uri);
      expect(uris).toContain('nextstian://secret/vault.mdx');
      const unicodeUri = uris.find((u) => u.startsWith('nextstian://eng/'));
      expect(unicodeUri).toBeDefined();

      const unicodeRead = await client.readResource({ uri: unicodeUri! });
      expect('text' in unicodeRead.contents[0] ? unicodeRead.contents[0].text : '').toContain(
        'Unicode 资源读取',
      );
    });

    // Direct parser unit assertions
    expect(parseDocResourceUri('nextstian://main/mcp/overview.mdx')).toEqual({
      spaceSlug: 'main',
      path: 'mcp/overview.mdx',
    });
    expect(() => parseDocResourceUri('nextstian://main/../index.mdx')).toThrow(DocsError);
  });
});

describe('v0.5 MCP Prompts (review_document, draft_section_patch, summarize_space_overview)', () => {
  it('lists exact 3 prompts, generates versioned & prefix-filtered prompts, and rejects private/out-of-prefix targets without leakage', async () => {
    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'mcp/guide.mdx',
      title: 'MCP Guide',
      content: '## Setup\n\nInstall client.\n\n## Security\n\nUse least privilege.',
    });
    await docs.patchSection(ownerUser, {
      space: 'main',
      path: 'mcp/guide.mdx',
      heading: 'Setup',
      content: 'Install v0.5 client.',
      expectedVersion: 1,
    });
    await docs.createDoc(ownerUser, {
      space: 'main',
      path: 'internal/hidden.mdx',
      title: 'Hidden Internal',
      content: '## Private\n\nHiddenNeedle999.',
    });
    await docs.createDoc(ownerUser, {
      space: 'secret',
      path: 'keys.mdx',
      title: 'Secret Keys',
      content: '## Keys\n\nSecretNeedle777.',
    });

    const scopedKey = createApiKeyPrincipal({
      keyId: 'key_prompt_scoped',
      keyName: 'Prompt Scoped Bot',
      userId: memberUser.userId,
      userRole: 'member',
      scopes: ['read'],
      pathPrefixes: ['space:space_main:mcp'],
      spaceIds: [DEFAULT_SPACE_ID, SPACE_SECRET_ID],
    });

    await withMcpClient(scopedKey, async (client) => {
      // 1. prompts/list returns exact 3 names
      const listed = await client.listPrompts();
      expect(listed.prompts.map((p) => p.name)).toEqual([...PROMPT_NAMES]);
      expect(listed.prompts.map((p) => p.name)).toEqual([
        'review_document',
        'draft_section_patch',
        'summarize_space_overview',
      ]);

      // 2. review_document includes title, v2, outline, focus, and full content
      const review = await client.getPrompt({
        name: 'review_document',
        arguments: { space: 'main', path: 'mcp/guide.mdx', focus: 'security links' },
      });
      expect(review.messages).toHaveLength(1);
      const reviewText =
        review.messages[0].content.type === 'text' ? review.messages[0].content.text : '';
      expect(reviewText).toContain('MCP Guide');
      expect(reviewText).toContain('v2');
      expect(reviewText).toContain('security links');
      expect(reviewText).toContain('Install v0.5 client.');

      // 3. draft_section_patch carries exact optimistic-lock expectedVersion: 2
      const draft = await client.getPrompt({
        name: 'draft_section_patch',
        arguments: {
          space: 'main',
          path: 'mcp/guide.mdx',
          heading: 'Security',
          instruction: 'Add token rotation advice',
        },
      });
      const draftText =
        draft.messages[0].content.type === 'text' ? draft.messages[0].content.text : '';
      expect(draftText).toContain('"expectedVersion": 2');
      expect(draftText).toContain('Use least privilege.');
      expect(draftText).toContain('Add token rotation advice');

      // 4. summarize_space_overview includes ONLY mcp/guide.mdx, NEVER internal/hidden.mdx!
      const summary = await client.getPrompt({
        name: 'summarize_space_overview',
        arguments: { space: 'main' },
      });
      const summaryText =
        summary.messages[0].content.type === 'text' ? summary.messages[0].content.text : '';
      expect(summaryText).toContain('mcp/guide.mdx');
      expect(summaryText).not.toContain('internal/hidden.mdx');
      expect(summaryText).not.toContain('Hidden Internal');

      // 5. Private space and out-of-prefix prompts reject uniformly without leaking existence
      const errOutOfPrefix = await client
        .getPrompt({ name: 'review_document', arguments: { space: 'main', path: 'internal/hidden.mdx' } })
        .then(() => null, (e: Error) => e.message);
      const errPrivate = await client
        .getPrompt({ name: 'review_document', arguments: { space: 'secret', path: 'keys.mdx' } })
        .then(() => null, (e: Error) => e.message);
      const errMissing = await client
        .getPrompt({ name: 'review_document', arguments: { space: 'main', path: 'mcp/missing.mdx' } })
        .then(() => null, (e: Error) => e.message);

      expect(errMissing).toContain(docs.NOT_FOUND_MESSAGE);
      expect(errOutOfPrefix).toBe(errMissing);
      expect(errPrivate).toBe(errMissing);

      await expect(
        client.getPrompt({ name: 'summarize_space_overview', arguments: { space: 'secret' } }),
      ).rejects.toThrow(docs.NOT_FOUND_MESSAGE);
    });
  });
});

describe('v0.5 20th MCP Tool: atomic batch_write (direct rollback, direct commit, propose mode, limits, HTTP /api/mcp)', () => {
  it('registers 21 tools in TOOL_CATALOG and provides a valid Playground template for batch_write', () => {
    expect(TOOL_CATALOG).toHaveLength(21);
    expect(TOOL_CATALOG.some((t) => t.name === 'batch_write' && t.scope === 'write')).toBe(true);

    const template = buildPlaygroundTemplate(
      'batch_write',
      { path: 'mcp/overview.mdx', url: '/docs/main/mcp/overview', version: 3 },
      'main',
    );
    expect(template.space).toBe('main');
    expect(Array.isArray(template.operations)).toBe(true);
    expect((template.operations as unknown[]).length).toBeGreaterThanOrEqual(1);
  });

  it('requires expectedVersion for batch patch and replace operations before any write starts', async () => {
    const db = await resetDbForTests();
    await seedBase(db);
    await docs.createDoc(ownerUser, {
      space: 'eng',
      path: 'version-required.mdx',
      title: 'Version Required',
      content: '## Section One\n\nOriginal content.',
    });
    await docs.createDoc(ownerUser, {
      space: 'eng',
      path: 'single-frontmatter.mdx',
      title: 'Single Frontmatter',
      content: '## Section One\n\nSingle tool content.',
    });

    const directKey = createApiKeyPrincipal({
      keyId: 'key_batch_required_version',
      keyName: 'Required Version Bot',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['read', 'write'],
      pathPrefixes: [''],
      spaceIds: [SPACE_ENG_ID],
      writeMode: 'direct',
    });

    await withMcpClient(directKey, async (client) => {
      const singleUpdate = await callMcpTool<{ error?: string }>(client, 'update_frontmatter', {
        space: 'eng',
        path: 'single-frontmatter.mdx',
        set: { description: 'Optional single-tool version' },
      });
      expect(singleUpdate.isError).toBe(false);
      expect(await docs.readDoc(ownerUser, 'single-frontmatter.mdx', 'eng')).toMatchObject({ version: 2 });

      const missingPatch = await callMcpTool<{ error?: string }>(client, 'batch_write', {
        space: 'eng',
        operations: [
          { action: 'create_doc', path: 'must-not-exist.mdx', title: 'No Partial Write', content: '## Draft\n\nDraft.' },
          { action: 'patch_section', path: 'version-required.mdx', heading: 'Section One', content: 'Missing version.' },
        ],
      });
      expect(missingPatch.isError).toBe(true);
      expect(await docs.readDoc(ownerUser, 'version-required.mdx', 'eng')).toMatchObject({ version: 1 });
      await expectDocsError(docs.readDoc(ownerUser, 'must-not-exist.mdx', 'eng'), 'not_found');

      const missingReplace = await callMcpTool<{ error?: string }>(client, 'batch_write', {
        space: 'eng',
        operations: [
          { action: 'create_doc', path: 'must-not-exist-replace.mdx', title: 'No Partial Replace', content: '## Draft\n\nDraft.' },
          { action: 'replace', path: 'version-required.mdx', content: docMdx('Missing Replace Version', '## Section One\n\nMissing version.') },
        ],
      });
      expect(missingReplace.isError).toBe(true);
      await expectDocsError(docs.readDoc(ownerUser, 'must-not-exist-replace.mdx', 'eng'), 'not_found');
      expect(await docs.readDoc(ownerUser, 'version-required.mdx', 'eng')).toMatchObject({ version: 1 });

      const missingFrontmatter = await callMcpTool<{ error?: string }>(client, 'batch_write', {
        space: 'eng',
        operations: [
          { action: 'create_doc', path: 'must-not-exist-frontmatter.mdx', title: 'No Partial Frontmatter', content: '## Draft\n\nDraft.' },
          { action: 'update_frontmatter', path: 'version-required.mdx', set: { description: 'Missing version.' } },
        ],
      });
      expect(missingFrontmatter.isError).toBe(true);
      await expectDocsError(docs.readDoc(ownerUser, 'must-not-exist-frontmatter.mdx', 'eng'), 'not_found');
      expect(await docs.readDoc(ownerUser, 'version-required.mdx', 'eng')).toMatchObject({ version: 1 });

      const staleFrontmatter = await callMcpTool<{ error?: string }>(client, 'batch_write', {
        space: 'eng',
        operations: [
          { action: 'create_doc', path: 'must-not-exist-stale-frontmatter.mdx', title: 'No Partial Stale Frontmatter', content: '## Draft\n\nDraft.' },
          { action: 'update_frontmatter', path: 'version-required.mdx', set: { description: 'Stale version.' }, expectedVersion: 99 },
        ],
      });
      expect(staleFrontmatter.isError).toBe(true);
      await expectDocsError(docs.readDoc(ownerUser, 'must-not-exist-stale-frontmatter.mdx', 'eng'), 'not_found');
      expect(await docs.readDoc(ownerUser, 'version-required.mdx', 'eng')).toMatchObject({ version: 1 });
    });
  });

  it('rolls back the ENTIRE PostgreSQL/PGlite transaction on expectedVersion conflict or invalid MDX in direct mode', async () => {
    const db = await resetDbForTests();
    await seedBase(db);

    await docs.createDoc(ownerUser, {
      space: 'eng',
      path: 'doc-b.mdx',
      title: 'Doc B',
      content: '## Section One\n\nOriginal B content.',
    });
    const spaceVerBefore = await readSpaceVersion(db, SPACE_ENG_ID);
    const revsBefore = await db
      .select()
      .from(schema.revisions)
      .where(eq(schema.revisions.spaceId, SPACE_ENG_ID));

    const directKey = createApiKeyPrincipal({
      keyId: 'key_batch_direct',
      keyName: 'Direct Batch Bot',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['read', 'write'],
      pathPrefixes: [''],
      spaceIds: [SPACE_ENG_ID],
      writeMode: 'direct',
    });

    await withMcpClient(directKey, async (client) => {
      // Case 1: Step 1 creates doc-a, Step 2 patches doc-b, Step 3 triggers expectedVersion conflict (expected 99 != 2)
      const conflictRes = await callMcpTool<{ error: string }>(client, 'batch_write', {
        space: 'eng',
        operations: [
          {
            action: 'create_doc',
            path: 'doc-a.mdx',
            title: 'Doc A',
            content: '## A\n\nShould be rolled back.',
          },
          {
            action: 'patch_section',
            path: 'doc-b.mdx',
            heading: 'Section One',
            content: 'Modified B that MUST roll back.',
            expectedVersion: 1,
          },
          {
            action: 'replace_doc',
            path: 'doc-b.mdx',
            content: docMdx('Doc B Conflict', '## Section One\n\nConflict.'),
            expectedVersion: 99,
          },
        ],
      });
      expect(conflictRes.isError).toBe(true);
      expect(conflictRes.data.error).toBe('version_conflict');

      // Verify ZERO partial effects in DB!
      await expectDocsError(docs.readDoc(ownerUser, 'doc-a.mdx', 'eng'), 'not_found');
      const docBAfterConflict = await docs.readDoc(ownerUser, 'doc-b.mdx', 'eng');
      expect(docBAfterConflict.version).toBe(1);
      expect(docBAfterConflict.content).toContain('Original B content.');
      expect(await readSpaceVersion(db, SPACE_ENG_ID)).toBe(spaceVerBefore);
      const revsAfterConflict = await db
        .select()
        .from(schema.revisions)
        .where(eq(schema.revisions.spaceId, SPACE_ENG_ID));
      expect(revsAfterConflict).toHaveLength(revsBefore.length);

      // Case 2: Step 1 creates doc-a, Step 2 updates doc-b, Step 3 injects forbidden JS `{process.env}` MDX
      const invalidMdxRes = await callMcpTool<{ error: string }>(client, 'batch_write', {
        space: 'eng',
        operations: [
          {
            action: 'create_doc',
            path: 'doc-a.mdx',
            title: 'Doc A',
            content: '## A\n\nShould also roll back.',
          },
          {
            action: 'patch_section',
            path: 'doc-b.mdx',
            heading: 'Section One',
            content: 'Should also roll back.',
            expectedVersion: 1,
          },
          {
            action: 'create_doc',
            path: 'doc-evil.mdx',
            title: 'Evil',
            content: 'Leak: {process.env.DATABASE_URL}',
          },
        ],
      });
      expect(invalidMdxRes.isError).toBe(true);
      expect(invalidMdxRes.data.error).toBe('invalid_content');

      // Verify ZERO partial effects in DB!
      await expectDocsError(docs.readDoc(ownerUser, 'doc-a.mdx', 'eng'), 'not_found');
      await expectDocsError(docs.readDoc(ownerUser, 'doc-evil.mdx', 'eng'), 'not_found');
      const docBAfterMdx = await docs.readDoc(ownerUser, 'doc-b.mdx', 'eng');
      expect(docBAfterMdx.version).toBe(1);
      expect(docBAfterMdx.content).toContain('Original B content.');
      expect(await readSpaceVersion(db, SPACE_ENG_ID)).toBe(spaceVerBefore);

      // Case 3: Duplicate space prefix on step 2 rolls back step 1
      const dupPrefixRes = await callMcpTool<{ error: string }>(client, 'batch_write', {
        space: 'eng',
        operations: [
          {
            action: 'create_doc',
            path: 'doc-a.mdx',
            title: 'Doc A',
            content: '## A\n\nRolled back by dup prefix.',
          },
          {
            action: 'create_doc',
            path: 'eng/duplicated.mdx',
            title: 'Dup',
            content: '## Dup\n\nBad path.',
          },
        ],
      });
      expect(dupPrefixRes.isError).toBe(true);
      expect(dupPrefixRes.data.error).toBe('bad_request');
      await expectDocsError(docs.readDoc(ownerUser, 'doc-a.mdx', 'eng'), 'not_found');
      expect(await readSpaceVersion(db, SPACE_ENG_ID)).toBe(spaceVerBefore);

      // Case 4: Valid multi-step batch commits atomically (including create + subsequent patch on same doc + frontmatter unset)
      const okBatch = await callMcpTool<{
        mode: string;
        count: number;
        results: Array<{ index: number; action: string; space: string; path: string; version: number }>;
      }>(client, 'batch_write', {
        space: 'eng',
        summary: 'Atomic release update',
        operations: [
          {
            action: 'create_doc',
            path: 'doc-a.mdx',
            title: 'Doc A',
            description: 'Initial desc',
            content: '## Intro\n\nHello A.',
          },
          {
            action: 'patch_section',
            path: 'doc-a.mdx',
            heading: 'Intro',
            mode: 'append',
            content: 'Appended in same batch.',
            expectedVersion: 1,
          },
          {
            action: 'update_frontmatter',
            path: 'doc-a.mdx',
            set: { title: 'Doc A Final' },
            unset: ['description'],
            expectedVersion: 2,
          },
          {
            action: 'replace',
            path: 'doc-b.mdx',
            content: docMdx('Doc B v2', '## Section One\n\nUpdated B atomically.'),
            expectedVersion: 1,
          },
        ],
      });
      expect(okBatch.isError).toBe(false);
      expect(okBatch.data.mode).toBe('direct');
      expect(okBatch.data.count).toBe(4);
      expect(okBatch.data.results.map((r) => ({ path: r.path, version: r.version }))).toEqual([
        { path: 'doc-a.mdx', version: 1 },
        { path: 'doc-a.mdx', version: 2 },
        { path: 'doc-a.mdx', version: 3 },
        { path: 'doc-b.mdx', version: 2 },
      ]);

      const readA = await docs.readDoc(ownerUser, 'doc-a.mdx', 'eng');
      expect(readA.version).toBe(3);
      expect(readA.title).toBe('Doc A Final');
      expect(readA.description).toBeUndefined();
      expect(readA.content).toContain('Appended in same batch.');

      const readB = await docs.readDoc(ownerUser, 'doc-b.mdx', 'eng');
      expect(readB.version).toBe(2);
      expect(readB.content).toContain('Updated B atomically.');
      expect(await readSpaceVersion(db, SPACE_ENG_ID)).toBe(spaceVerBefore + 1);
    });
  });

  it('creates N pending proposals atomically in propose mode and creates 0 proposals on any step failure', async () => {
    const db = await resetDbForTests();
    await seedBase(db);

    await docs.createDoc(ownerUser, {
      space: 'eng',
      path: 'spec.mdx',
      title: 'API Spec',
      content: '## Overview\n\nLive spec v1.',
    });

    const proposeKey = createApiKeyPrincipal({
      keyId: 'key_batch_propose',
      keyName: 'Propose Batch Bot',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['read', 'write'],
      pathPrefixes: [''],
      spaceIds: [SPACE_ENG_ID],
      writeMode: 'propose',
    });

    await withMcpClient(proposeKey, async (client) => {
      // 1. Step 2 invalid MDX -> 0 proposals created!
      const badPropose = await callMcpTool<{ error: string }>(client, 'batch_write', {
        space: 'eng',
        operations: [
          {
            action: 'create',
            path: 'draft-1.mdx',
            title: 'Draft 1',
            content: '## Draft\n\nValid draft.',
          },
          {
            action: 'patch_section',
            path: 'spec.mdx',
            heading: 'Overview',
            content: 'Forbidden {globalThis.process}',
            expectedVersion: 1,
          },
        ],
      });
      expect(badPropose.isError).toBe(true);
      expect(badPropose.data.error).toBe('invalid_content');

      const proposalsAfterFail = await db.select().from(schema.proposals);
      expect(proposalsAfterFail).toHaveLength(0);

      // 2. Valid propose batch -> 0 live doc changes, 2 pending proposals created atomically!
      const okPropose = await callMcpTool<{
        mode: string;
        count: number;
        proposalIds: string[];
        results: Array<{
          index: number;
          action: string;
          space: string;
          path: string;
          proposalId: string;
          status: string;
          baseVersion: number | null;
        }>;
      }>(client, 'batch_write', {
        space: 'eng',
        summary: 'Proposed batch changes',
        operations: [
          {
            action: 'create_doc',
            path: 'draft-1.mdx',
            title: 'Draft 1',
            content: '## Draft\n\nValid proposed doc.',
          },
          {
            action: 'patch_section',
            path: 'spec.mdx',
            heading: 'Overview',
            content: 'Proposed spec update.',
            expectedVersion: 1,
          },
        ],
      });

      expect(okPropose.isError).toBe(false);
      expect(okPropose.data.mode).toBe('propose');
      expect(okPropose.data.count).toBe(2);
      expect(okPropose.data.proposalIds).toHaveLength(2);
      expect(okPropose.data.results[0]).toMatchObject({
        index: 0,
        action: 'create',
        space: 'eng',
        path: 'draft-1.mdx',
        status: 'pending',
        baseVersion: null,
      });
      expect(okPropose.data.results[1]).toMatchObject({
        index: 1,
        action: 'patch_section',
        space: 'eng',
        path: 'spec.mdx',
        status: 'pending',
        baseVersion: 1,
      });

      // Live docs untouched!
      await expectDocsError(docs.readDoc(ownerUser, 'draft-1.mdx', 'eng'), 'not_found');
      const liveSpec = await docs.readDoc(ownerUser, 'spec.mdx', 'eng');
      expect(liveSpec.version).toBe(1);
      expect(liveSpec.content).toContain('Live spec v1.');

      const proposalsInDb = await db.select().from(schema.proposals);
      expect(proposalsInDb).toHaveLength(2);
      expect(proposalsInDb.every((p) => p.status === 'pending')).toBe(true);
    });
  });

  it('enforces allow_mcp_write = false, max 20 operations limit, and 2 MiB payload cap', async () => {
    const db = await resetDbForTests();
    await seedBase(db);

    await db
      .update(schema.spaces)
      .set({ allowMcpWrite: false })
      .where(eq(schema.spaces.id, SPACE_ENG_ID));

    const engKey = createApiKeyPrincipal({
      keyId: 'key_batch_limits',
      keyName: 'Limits Bot',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['read', 'write'],
      pathPrefixes: [''],
      spaceIds: [SPACE_ENG_ID, SPACE_GUIDE_ID],
    });

    await withMcpClient(engKey, async (client) => {
      // 1. allow_mcp_write = false -> forbidden
      const blocked = await callMcpTool<{ error: string }>(client, 'batch_write', {
        space: 'eng',
        operations: [
          { action: 'create_doc', path: 'nope.mdx', title: 'Nope', content: 'Body.' },
        ],
      });
      expect(blocked.isError).toBe(true);
      expect(blocked.data.error).toBe('forbidden');

      // 2. > 20 operations rejected
      const tooMany = Array.from({ length: 21 }, (_, idx) => ({
        action: 'create_doc' as const,
        path: `bulk/doc-${idx}.mdx`,
        title: `Doc ${idx}`,
        content: 'Body.',
      }));
      const overLimit = await callMcpTool(client, 'batch_write', {
        space: 'guide',
        operations: tooMany,
      });
      expect(overLimit.isError).toBe(true);
    });

    // 3. Direct service call enforces > 20 ops & > 2 MiB payload
    await expectDocsError(
      docs.batchWriteDocs(engKey, {
        space: 'guide',
        operations: Array.from({ length: 21 }, (_, idx) => ({
          action: 'create_doc',
          path: `doc-${idx}.mdx`,
          title: `Doc ${idx}`,
          content: 'Body.',
        })),
      }),
      'bad_request',
    );

    const hugeContent = 'a'.repeat(2 * 1024 * 1024 + 1024);
    await expectDocsError(
      docs.batchWriteDocs(engKey, {
        space: 'guide',
        operations: [
          { action: 'create_doc', path: 'huge.mdx', title: 'Huge', content: hugeContent },
        ],
      }),
      'bad_request',
    );
  });

  it('attributes HTTP /api/mcp call counts strictly per target spaceId for batch_write, resources/*, and prompts/* without polluting space_main', async () => {
    const db = await resetDbForTests();
    await seedBase(db);

    await docs.createDoc(ownerUser, {
      space: 'secret',
      path: 'plan.mdx',
      title: 'Secret Plan',
      content: '## Phase 1\n\nConfidential roadmap.',
    });

    const issued = await issueKey(ownerUser, {
      name: 'Secret Full MCP Key',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'direct',
      spaceIds: [SPACE_SECRET_ID],
    });

    const rpc = async (id: number, method: string, params: Record<string, unknown> = {}) => {
      const res = await mcpPost(
        new Request('http://127.0.0.1:3000/api/mcp', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3000',
            authorization: `Bearer ${issued.token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        }),
      );
      return { status: res.status, text: await res.text() };
    };

    // 1. resources/list -> counts +1 on SPACE_SECRET_ID (single readable space), 0 on main
    const rList = await rpc(1, 'resources/list');
    expect(rList.status).toBe(200);
    expect(rList.text).toContain('nextstian://secret/plan.mdx');

    // 2. resources/read -> counts +1 on SPACE_SECRET_ID
    const rRead = await rpc(2, 'resources/read', { uri: 'nextstian://secret/plan.mdx' });
    expect(rRead.status).toBe(200);
    expect(rRead.text).toContain('Confidential roadmap.');

    // 3. prompts/get -> counts +1 on SPACE_SECRET_ID
    const pGet = await rpc(3, 'prompts/get', {
      name: 'review_document',
      arguments: { space: 'secret', path: 'plan.mdx' },
    });
    expect(pGet.status).toBe(200);
    expect(pGet.text).toContain('Secret Plan');

    // 4. tools/call batch_write -> counts +1 on SPACE_SECRET_ID
    const bWrite = await rpc(4, 'tools/call', {
      name: 'batch_write',
      arguments: {
        space: 'secret',
        operations: [
          {
            action: 'create_doc',
            path: 'phase-2.mdx',
            title: 'Phase 2',
            content: '## Phase 2\n\nSecond milestone.',
          },
        ],
      },
    });
    expect(bWrite.status).toBe(200);
    expect(bWrite.text).toContain('phase-2.mdx');

    // 5. Unauthorized resources/read on main -> fails and counts 0 on both spaces
    const unauthRead = await rpc(5, 'resources/read', { uri: 'nextstian://main/index.mdx' });
    expect(unauthRead.status).toBe(200);
    expect(unauthRead.text).toContain(docs.NOT_FOUND_MESSAGE);

    expect(await readCallCount(SPACE_SECRET_ID)).toBe(4);
    expect(await readCallCount(DEFAULT_SPACE_ID)).toBe(0);
  });
});

describe('v0.5 F1B hardening: write-only key least privilege, version_conflict outline guard, and batch_write tightening', () => {
  it('blocks all 5 MCP Resource & Prompt endpoints for write-only API keys (without read scope) with zero leakage', async () => {
    const db = await resetDbForTests();
    await seedBase(db);

    await docs.createDoc(ownerUser, {
      space: 'eng',
      path: 'confidential.mdx',
      title: 'Confidential Spec',
      content: '## Secret Architecture\n\nWrite-only keys must never read this.',
    });

    const writeOnlyKey = createApiKeyPrincipal({
      keyId: 'key_write_only_mcp',
      keyName: 'Write Only Bot',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['write'],
      pathPrefixes: [''],
      spaceIds: [SPACE_ENG_ID],
    });

    // 1. In-memory MCP client: server does not advertise resources/prompts capabilities;
    //    list calls leak nothing and read/get calls reject.
    await withMcpClient(writeOnlyKey, async (client) => {
      const caps = client.getServerCapabilities();
      expect(caps?.resources).toBeUndefined();
      expect(caps?.prompts).toBeUndefined();

      const resList = await client.listResources();
      expect(resList.resources).toEqual([]);
      const tplList = await client.listResourceTemplates();
      expect(tplList.resourceTemplates).toEqual([]);
      const promptList = await client.listPrompts();
      expect(promptList.prompts).toEqual([]);

      await expect(
        client.readResource({ uri: 'nextstian://eng/confidential.mdx' }),
      ).rejects.toThrow();
      await expect(
        client.getPrompt({
          name: 'review_document',
          arguments: { space: 'eng', path: 'confidential.mdx' },
        }),
      ).rejects.toThrow();
    });

    // 2. HTTP /api/mcp JSON-RPC: all 5 endpoints return explicit JSON-RPC error with zero URI/template/prompt leakage
    const issuedWriteOnly = await issueKey(ownerUser, {
      name: 'HTTP Write Only Key',
      scopes: ['write'],
      pathPrefixes: ['*'],
      writeMode: 'direct',
      spaceIds: [SPACE_ENG_ID],
    });

    const rpc = async (id: number, method: string, params: Record<string, unknown> = {}) => {
      const res = await mcpPost(
        new Request('http://127.0.0.1:3000/api/mcp', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:3000',
            authorization: `Bearer ${issuedWriteOnly.token}`,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        }),
      );
      return { status: res.status, text: await res.text() };
    };

    const calls = [
      await rpc(1, 'resources/list'),
      await rpc(2, 'resources/templates/list'),
      await rpc(3, 'resources/read', { uri: 'nextstian://eng/confidential.mdx' }),
      await rpc(4, 'prompts/list'),
      await rpc(5, 'prompts/get', {
        name: 'review_document',
        arguments: { space: 'eng', path: 'confidential.mdx' },
      }),
    ];

    for (const res of calls) {
      expect(res.text).toContain('"error"');
      expect(res.text).not.toContain('nextstian://');
      expect(res.text).not.toContain('confidential.mdx');
      expect(res.text).not.toContain('Secret Architecture');
      expect(res.text).not.toContain('review_document');
      expect(res.text).not.toContain('draft_section_patch');
      expect(res.text).not.toContain('summarize_space_overview');
    }
  });

  it('omits document outline from 409 version_conflict errors when caller lacks read scope', async () => {
    const db = await resetDbForTests();
    await seedBase(db);

    await docs.createDoc(ownerUser, {
      space: 'eng',
      path: 'roadmap.mdx',
      title: 'Private Roadmap',
      content: '## Top Secret Milestone\n\nConfidential details.\n\n## Acquisition Target\n\nHidden.',
    });

    const writeOnlyKey = createApiKeyPrincipal({
      keyId: 'key_write_only_conflict',
      keyName: 'Write Only Conflict Bot',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['write'],
      pathPrefixes: [''],
      spaceIds: [SPACE_ENG_ID],
    });

    // Direct service calls: patchSection, replaceDoc, updateFrontmatter, batchWriteDocs
    const patchErr = await expectDocsError(
      docs.patchSection(writeOnlyKey, {
        space: 'eng',
        path: 'roadmap.mdx',
        heading: 'Top Secret Milestone',
        content: 'Overwrite attempt',
        expectedVersion: 99,
      }),
      'version_conflict',
    );
    expect(patchErr.status).toBe(409);
    expect(patchErr.details?.expectedVersion).toBe(99);
    expect(patchErr.details?.currentVersion).toBe(1);
    expect(patchErr.details?.outline).toBeUndefined();

    const replaceErr = await expectDocsError(
      docs.replaceDoc(writeOnlyKey, {
        space: 'eng',
        path: 'roadmap.mdx',
        content: docMdx('Probe', '## Probe\n\nProbe.'),
        expectedVersion: 99,
      }),
      'version_conflict',
    );
    expect(replaceErr.details?.outline).toBeUndefined();

    const batchErr = await expectDocsError(
      docs.batchWriteDocs(writeOnlyKey, {
        space: 'eng',
        operations: [
          {
            action: 'replace_doc',
            path: 'roadmap.mdx',
            content: docMdx('Probe', '## Probe\n\nProbe.'),
            expectedVersion: 99,
          },
        ],
      }),
      'version_conflict',
    );
    expect(batchErr.details?.outline).toBeUndefined();

    // MCP tool call also omits outline from JSON error payload
    await withMcpClient(writeOnlyKey, async (client) => {
      const mcpRes = await callMcpTool<Record<string, unknown>>(client, 'replace_doc', {
        space: 'eng',
        path: 'roadmap.mdx',
        content: docMdx('Probe', '## Probe\n\nProbe.'),
        expectedVersion: 99,
      });
      expect(mcpRes.isError).toBe(true);
      expect(mcpRes.data.error).toBe('version_conflict');
      expect(mcpRes.data.outline).toBeUndefined();
      expect(JSON.stringify(mcpRes.data)).not.toContain('Top Secret Milestone');
    });

    // Key WITH read scope still receives outline on version_conflict
    const readWriteKey = createApiKeyPrincipal({
      keyId: 'key_rw_conflict',
      keyName: 'RW Bot',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['read', 'write'],
      pathPrefixes: [''],
      spaceIds: [SPACE_ENG_ID],
    });
    const rwErr = await expectDocsError(
      docs.replaceDoc(readWriteKey, {
        space: 'eng',
        path: 'roadmap.mdx',
        content: docMdx('Probe', '## Probe\n\nProbe.'),
        expectedVersion: 99,
      }),
      'version_conflict',
    );
    expect(Array.isArray(rwErr.details?.outline)).toBe(true);
  });

  it('rejects batch_write atomic: false with 400 and rejects duplicate doc targets in propose-mode batch_write with 400', async () => {
    const db = await resetDbForTests();
    await seedBase(db);

    await docs.createDoc(ownerUser, {
      space: 'eng',
      path: 'spec.mdx',
      title: 'API Spec',
      content: '## Overview\n\nInitial.\n\n## Details\n\nMore info.',
    });

    const directKey = createApiKeyPrincipal({
      keyId: 'key_atomic_check',
      keyName: 'Atomic Check Bot',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['read', 'write'],
      pathPrefixes: [''],
      spaceIds: [SPACE_ENG_ID],
      writeMode: 'direct',
    });

    // 1. atomic: false rejected with 400 bad_request in service and MCP
    const atomicErr = await expectDocsError(
      docs.batchWriteDocs(directKey, {
        space: 'eng',
        atomic: false,
        operations: [
          {
            action: 'create_doc',
            path: 'should-not-exist.mdx',
            title: 'Nope',
            content: 'Body.',
          },
        ],
      }),
      'bad_request',
    );
    expect(atomicErr.status).toBe(400);

    await withMcpClient(directKey, async (client) => {
      // MCP initialize instructions include <OpenAPI /> and ```openapi
      const instructions = client.getInstructions() ?? '';
      expect(instructions).toContain('<OpenAPI />');
      expect(instructions).toContain('```openapi');

      const res = await callMcpTool(client, 'batch_write', {
        space: 'eng',
        atomic: false,
        operations: [
          {
            action: 'create_doc',
            path: 'should-not-exist.mdx',
            title: 'Nope',
            content: 'Body.',
          },
        ],
      });
      expect(res.isError).toBe(true);
    });

    // 2. propose-mode batch_write targeting the same document path twice is rejected with 400 bad_request
    const proposeKey = createApiKeyPrincipal({
      keyId: 'key_propose_dup_target',
      keyName: 'Propose Dup Target Bot',
      userId: ownerUser.userId,
      userRole: 'owner',
      scopes: ['read', 'write'],
      pathPrefixes: [''],
      spaceIds: [SPACE_ENG_ID],
      writeMode: 'propose',
    });

    const dupTargetErr = await expectDocsError(
      docs.batchWriteDocs(proposeKey, {
        space: 'eng',
        operations: [
          {
            action: 'patch_section',
            path: 'spec.mdx',
            heading: 'Overview',
            content: 'First edit.',
            expectedVersion: 1,
          },
          {
            action: 'patch_section',
            path: 'spec.mdx',
            heading: 'Details',
            content: 'Second conflicting edit on same doc.',
            expectedVersion: 1,
          },
        ],
      }),
      'bad_request',
    );
    expect(dupTargetErr.status).toBe(400);

    await withMcpClient(proposeKey, async (client) => {
      const mcpDupRes = await callMcpTool<{ error: string }>(client, 'batch_write', {
        space: 'eng',
        operations: [
          {
            action: 'patch_section',
            path: 'spec.mdx',
            heading: 'Overview',
            content: 'Edit 1',
            expectedVersion: 1,
          },
          {
            action: 'update_frontmatter',
            path: 'SPEC.mdx',
            set: { description: 'Conflict' },
            expectedVersion: 1,
          },
        ],
      });
      expect(mcpDupRes.isError).toBe(true);
      expect(mcpDupRes.data.error).toBe('bad_request');
    });

    const proposalsInDb = await db.select().from(schema.proposals);
    expect(proposalsInDb).toHaveLength(0);
  });
});
