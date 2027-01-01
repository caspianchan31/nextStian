import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as listRoute } from '@/app/api/v1/pages/[id]/actions/route';
import { POST as runRoute } from '@/app/api/v1/pages/[id]/actions/[actionId]/route';
import { issueKey, verifyToken } from '@/lib/auth/keys';
import { createUserPrincipal, type UserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { createDoc } from '@/lib/docs/service';
import { searchIndexedPages, searchReadableSpaces, searchReadableSpacesPaged } from '@/lib/docs/source';
import { listPageActions, runPageAction } from '@/lib/extensions/page-actions';
import { setExtensionsForTests } from '@/lib/extensions/registry';
import { runWithTimeout } from '@/lib/extensions/run';
import type { PageAction, PageActionContext, SearchProvider, WebhookSink } from '@/lib/extensions/types';
import { createDocsMcpServer } from '@/lib/mcp/server';
import { emitSpaceWebhookEvent, flushPendingWebhooksForTests } from '@/lib/webhooks/dispatcher';
import type { WebhookMessage } from '@/lib/webhooks/envelope';

const user = (id: string, role: 'owner' | 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });
const owner = user('ext-owner', 'owner');
const editor = user('ext-editor', 'member');
const viewer = user('ext-viewer', 'member');

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
let ids: { open: string; area: string; hidden: string; vault: string };

async function page(path: string, title: string, space = 'main') {
  const created = await createDoc(owner, { space, path, title, content: `Alpha BODY_${title} text` });
  return created.docId;
}

async function token(
  creator: UserPrincipal,
  scopes: string[],
  extra: { pathPrefixes?: string[]; writeMode?: 'direct' | 'propose' } = {},
) {
  const issued = await issueKey(creator, { name: 'ext', scopes, pathPrefixes: ['*'], writeMode: 'direct', ...extra });
  return issued.token;
}

const headers = (bearer?: string): Record<string, string> => ({
  host: '127.0.0.1:3000',
  ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
});

function list(pageId: string, bearer?: string, space = 'main') {
  return listRoute(
    new Request(`http://127.0.0.1:3000/api/v1/pages/${pageId}/actions?space=${space}`, { headers: headers(bearer) }),
    { params: Promise.resolve({ id: pageId }) },
  );
}

function run(pageId: string, actionId: string, bearer?: string, contentType = 'application/json') {
  return runRoute(
    new Request(`http://127.0.0.1:3000/api/v1/pages/${pageId}/actions/${actionId}`, {
      method: 'POST',
      headers: { ...headers(bearer), 'content-type': contentType },
      body: '{}',
    }),
    { params: Promise.resolve({ id: pageId, actionId }) },
  );
}

async function actionIds(response: Response) {
  expect(response.status).toBe(200);
  return ((await response.json()) as { actions: Array<{ id: string }> }).actions.map((action) => action.id);
}

beforeEach(async () => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  await resetDbForTests({ dataDir: 'memory://' });
  const db = await ensureDbReady();
  await db.insert(schema.user).values(
    [owner, editor, viewer].map((item) => ({
      id: item.userId,
      name: item.userId,
      email: `${item.userId}@example.com`,
      emailVerified: true,
      role: item.role,
    })),
  );
  await db.update(schema.spaces).set({ visibility: 'public' }).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
  await db.insert(schema.spaces).values({ id: 'space_vault', slug: 'vault', name: 'Vault', visibility: 'private', seededAt: new Date() });
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
  ]);
  ids = {
    open: await page('open.mdx', 'Open'),
    area: await page('area/inside.mdx', 'Inside'),
    hidden: await page('hidden.mdx', 'Hidden'),
    vault: await page('secret.mdx', 'Vault', 'vault'),
  };
  await db.update(schema.documents).set({ accessMode: 'restricted' }).where(eq(schema.documents.id, ids.hidden));
  await flushPendingWebhooksForTests();
});

afterEach(() => {
  setExtensionsForTests(null);
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
  await closeDb();
});

describe('search provider', () => {
  it('sees only readable pages and cannot return others or its own text', async () => {
    let offered: string[] = [];
    const provider: SearchProvider = {
      id: 'fake',
      async search({ pages }) {
        offered = pages.map((item) => item.pageId);
        return [
          { pageId: ids.hidden },
          { pageId: ids.vault },
          { pageId: 'missing' },
          { pageId: ids.open, anchor: 'intro', content: 'INJECTED' } as never,
          { pageId: ids.open },
          { pageId: ids.area, anchor: 'bad anchor"><script>' },
        ];
      },
    };
    setExtensionsForTests({ searchProvider: provider });

    const results = await searchReadableSpaces(viewer, 'Alpha');
    expect([...offered].sort()).toEqual([ids.open, ids.area].sort());
    expect(results.map((hit) => [hit.content, hit.url])).toEqual([
      ['Open', '/docs/main/open#intro'],
      ['Inside', '/docs/main/area/inside'],
    ]);
    expect(await searchReadableSpaces(viewer, 'Alpha', 'main', { limit: 1 })).toHaveLength(1);
  });

  it('serves MCP search within the key path prefix', async () => {
    let offered: string[] = [];
    setExtensionsForTests({
      searchProvider: {
        id: 'fake',
        async search({ pages }) {
          offered = pages.map((item) => item.pageId);
          return [{ pageId: ids.open }, { pageId: ids.area }];
        },
      },
    });
    const principal = (await verifyToken(await token(owner, ['read'], { pathPrefixes: ['main/area/*'] })))!;
    const server = createDocsMcpServer(principal);
    const client = new Client({ name: 'extensions-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const response = await client.callTool({ name: 'search_docs', arguments: { query: 'Alpha' } });
      const text = (response.content as Array<{ text: string }>)[0].text;
      expect((JSON.parse(text) as { hits: Array<{ path: string }> }).hits.map((hit) => hit.path)).toEqual([
        'area/inside.mdx',
      ]);
      expect(offered).toEqual([ids.area]);
    } finally {
      await client.close();
    }
  });

  it('falls back to the built-in search when the provider fails or declines', async () => {
    const builtIn = (await searchReadableSpaces(viewer, 'Alpha')).map((hit) => hit.url);
    expect(builtIn.length).toBeGreaterThan(0);
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const failing: Array<SearchProvider['search']> = [
      async () => {
        throw new Error('PROVIDER_SECRET');
      },
      async () => null,
      async () => 'not-a-list' as never,
    ];
    for (const search of failing) {
      setExtensionsForTests({ searchProvider: { id: 'broken', search } });
      expect((await searchReadableSpaces(viewer, 'Alpha')).map((hit) => hit.url)).toEqual(builtIn);
      const indexed = await searchIndexedPages(viewer, 'Alpha', [{ slug: 'main' }]);
      expect(indexed?.hits.map((hit) => hit.url)).toEqual(builtIn);
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain('PROVIDER_SECRET');
  });

  it('applies filters before the provider and counts facets over what it returns', async () => {
    let offered: string[] = [];
    setExtensionsForTests({
      searchProvider: {
        id: 'fake',
        async search({ pages }) {
          offered = pages.map((item) => item.pageId);
          return [{ pageId: ids.hidden }, { pageId: ids.open, anchor: 'intro' }, { pageId: ids.area }];
        },
      },
    });

    const found = await searchReadableSpacesPaged(viewer, 'Alpha', 'main', {
      filters: { ancestor: ids.open },
      facets: true,
    });
    expect(offered).toEqual([ids.open]);
    expect(found.results).toMatchObject([
      { pageId: ids.open, version: 1, citationUrl: `/cite/${ids.open}/1#intro`, highlights: [] },
    ]);
    expect(found.facets).toMatchObject({ space: [{ value: 'main', count: 1 }], complete: true });
  });

  it('is skipped for tag filters and blank queries', async () => {
    const search = vi.fn(async () => []);
    setExtensionsForTests({ searchProvider: { id: 'fake', search } });
    await searchReadableSpaces(viewer, 'Alpha', undefined, { tag: ['x'] });
    await searchReadableSpaces(viewer, '  ', 'main');
    expect(search).not.toHaveBeenCalled();
  });
});

describe('webhook sinks', () => {
  it('receive sanitized copies, and a failing sink affects nobody', async () => {
    const received: WebhookMessage[] = [];
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sinks: WebhookSink[] = [
      {
        id: 'mutates-then-throws',
        receive(event) {
          event.data.title = 'changed';
          throw new Error('SINK_SECRET');
        },
      },
      { id: 'records', receive: (event) => void received.push(event) },
    ];
    setExtensionsForTests({ webhookSinks: sinks });

    await emitSpaceWebhookEvent({
      spaceId: DEFAULT_SPACE_ID,
      spaceSlug: 'main',
      event: 'doc.updated',
      actor: { type: 'user', id: 'ACTOR_ID', name: 'Owner' },
      data: { title: 'Kept', content: 'BODY', secret: 'S', token: 'T' },
    });
    await createDoc(owner, { space: 'main', path: 'fresh.mdx', title: 'Fresh', content: 'FRESH_BODY' });
    await flushPendingWebhooksForTests();

    expect(received.map((event) => event.event)).toEqual(['doc.updated', 'doc.created']);
    expect(received[0]).toMatchObject({ version: '1', space: { slug: 'main' }, actor: { type: 'user', name: 'Owner' } });
    expect(received[0].data).toEqual({ title: 'Kept' });
    expect(JSON.stringify(received)).not.toMatch(/BODY|ACTOR_ID/);
    expect(JSON.stringify(log.mock.calls)).not.toContain('SINK_SECRET');
  });

  it('stops waiting for a hanging extension and aborts its signal', async () => {
    let signal: AbortSignal | undefined;
    await expect(
      runWithTimeout(10, (given) => {
        signal = given;
        return new Promise(() => undefined);
      }),
    ).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(signal?.aborted).toBe(true);
  });
});

describe('page actions', () => {
  const contexts: PageActionContext[] = [];
  const actions: PageAction[] = [
    {
      id: 'inspect',
      label: 'Inspect',
      requires: 'read',
      async run(context) {
        contexts.push(context);
        return { message: 'ok', url: 'javascript:alert(1)' };
      },
    },
    {
      id: 'publish',
      label: 'Publish',
      requires: 'write',
      async run(context) {
        contexts.push(context);
        return { url: 'https://example.com/published' };
      },
    },
  ];

  beforeEach(() => {
    contexts.length = 0;
  });

  it('lists nothing while no extension is installed', async () => {
    expect(await actionIds(await list(ids.open, await token(owner, ['read', 'write'])))).toEqual([]);
  });

  it('lists and runs only what the principal may do', async () => {
    setExtensionsForTests({ pageActions: actions });
    const writeKey = await token(owner, ['read', 'write']);
    const readKey = await token(owner, ['read']);
    const proposeKey = await token(owner, ['read', 'write'], { writeMode: 'propose' });

    expect(await actionIds(await list(ids.open, writeKey))).toEqual(['inspect', 'publish']);
    expect(await actionIds(await list(ids.open, readKey))).toEqual(['inspect']);
    expect(await actionIds(await list(ids.open, proposeKey))).toEqual(['inspect']);
    expect(await actionIds(await list(ids.open))).toEqual([]);

    const inspected = await run(ids.open, 'inspect', readKey);
    expect(inspected.status).toBe(200);
    expect(await inspected.json()).toEqual({ apiVersion: '1', actionId: 'inspect', result: { message: 'ok' } });
    expect(contexts[0].page).toMatchObject({ pageId: ids.open, path: 'open.mdx', spaceSlug: 'main' });
    expect(contexts[0].page.content).toContain('BODY_Open');
    expect(Object.keys(contexts[0]).sort()).toEqual(['actor', 'page', 'signal']);
    expect(Object.keys(contexts[0].actor).sort()).toEqual(['name', 'type']);

    expect((await run(ids.open, 'publish', readKey)).status).toBe(403);
    expect((await run(ids.open, 'publish', proposeKey)).status).toBe(403);
    expect((await run(ids.open, 'publish')).status).toBe(401);
    expect((await run(ids.open, 'publish', writeKey, 'text/plain')).status).toBe(400);
    expect((await run(ids.open, 'missing', writeKey)).status).toBe(404);
    expect(contexts).toHaveLength(1);

    expect((await run(ids.open, 'publish', writeKey)).status).toBe(200);
    await expect(runPageAction(viewer, ids.open, 'main', 'publish')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(runPageAction(editor, ids.open, 'main', 'publish')).resolves.toEqual({
      url: 'https://example.com/published',
    });
    expect((await listPageActions(viewer, ids.open, 'main')).map((action) => action.id)).toEqual(['inspect']);
  });

  it('requires an edit grant on a restricted page for write actions', async () => {
    setExtensionsForTests({ pageActions: actions });
    const db = await ensureDbReady();
    await db.insert(schema.documentPermissions).values({
      spaceId: DEFAULT_SPACE_ID,
      documentId: ids.hidden,
      subjectType: 'user',
      subjectId: editor.userId,
      role: 'viewer',
    });
    expect((await listPageActions(editor, ids.hidden, 'main')).map((action) => action.id)).toEqual(['inspect']);
    await expect(runPageAction(editor, ids.hidden, 'main', 'publish')).rejects.toMatchObject({ code: 'not_found' });
    expect(contexts).toHaveLength(0);
  });

  it('answers 404 for hidden pages, other spaces and paths outside the key prefix', async () => {
    setExtensionsForTests({ pageActions: actions });
    for (const pageId of [ids.hidden, ids.vault, 'missing']) {
      const space = pageId === ids.vault ? 'vault' : 'main';
      await expect(listPageActions(viewer, pageId, space)).rejects.toMatchObject({ code: 'not_found' });
      await expect(runPageAction(editor, pageId, space, 'publish')).rejects.toMatchObject({ code: 'not_found' });
    }
    const areaKey = await token(owner, ['read', 'write'], { pathPrefixes: ['main/area/*'] });
    expect((await list(ids.open, areaKey)).status).toBe(404);
    expect((await run(ids.open, 'inspect', areaKey)).status).toBe(404);
    expect((await run(ids.area, 'publish', areaKey)).status).toBe(200);
    expect(contexts).toHaveLength(1);
  });

  it('refuses API key write actions when the space disables key writes', async () => {
    setExtensionsForTests({ pageActions: actions });
    const writeKey = await token(owner, ['read', 'write']);
    const db = await ensureDbReady();
    await db.update(schema.spaces).set({ allowMcpWrite: false }).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    expect((await run(ids.open, 'publish', writeKey)).status).toBe(403);
    await expect(runPageAction(editor, ids.open, 'main', 'publish')).resolves.toBeTruthy();
  });

  it('hides what a failing action threw', async () => {
    setExtensionsForTests({
      pageActions: [
        {
          id: 'broken',
          label: 'Broken',
          requires: 'read',
          async run({ page: target }) {
            throw new Error(target.content);
          },
        },
      ],
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await run(ids.open, 'broken', await token(owner, ['read']));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('BODY_Open');
    expect(JSON.stringify(log.mock.calls)).not.toContain('BODY_Open');
  });
});
