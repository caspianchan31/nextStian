import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import DocsPage, { generateMetadata } from '@/app/(shell)/docs/[[...slug]]/page';
import { GET as spaceGet } from '@/app/api/admin/spaces/[slug]/route';
import { GET as spacesGet } from '@/app/api/admin/spaces/route';
import { GET as statsGet } from '@/app/api/stats/route';
import { GET as metaGet } from '@/app/api/v1/meta/route';
import { GET as actionsGet } from '@/app/api/v1/pages/[id]/actions/route';
import { GET as pageGet } from '@/app/api/v1/pages/[id]/route';
import { GET as pagesGet } from '@/app/api/v1/pages/route';
import { uploadAsset } from '@/lib/assets/service';
import * as principalMod from '@/lib/auth/principal';
import {
  ANONYMOUS_PRINCIPAL,
  createApiKeyPrincipal,
  createUserPrincipal,
  type Principal,
} from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import * as docs from '@/lib/docs/service';
import { createDocsMcpServer } from '@/lib/mcp/server';
import { TOOL_CATALOG } from '@/lib/mcp/tool-names';
import { createProposal } from '@/lib/proposals/service';

vi.mock('server-only', () => ({}));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: () => {}, replace: () => {}, push: () => {} }),
  usePathname: () => '/docs/main',
  useSearchParams: () => new URLSearchParams(),
}));

const user = (id: string, role: 'owner' | 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });
const owner = user('read-owner', 'owner');
const editor = user('read-editor', 'member');
const viewer = user('read-viewer', 'member');

const key = (id: string, userId: string, scopes: Array<'read' | 'write' | 'tree' | 'delete'>) =>
  createApiKeyPrincipal({
    keyId: id,
    keyName: id,
    userId,
    userRole: 'member',
    scopes,
    pathPrefixes: [''],
    spaceIds: [DEFAULT_SPACE_ID],
  });

const ungranted: Array<[string, Principal]> = [
  ['a viewer', viewer],
  ['an editor without a grant', editor],
  ['a read-only API key', key('key-read', viewer.userId, ['read'])],
  ['a write API key without a grant', key('key-write', editor.userId, ['read', 'write', 'tree', 'delete'])],
];

interface HiddenIds {
  vault: string;
  inner: string;
  deep: string;
}

const ABSENT: HiddenIds = { vault: 'doc_absent_1', inner: 'doc_absent_2', deep: 'doc_absent_3' };
const HIDDEN_PATHS = ['vault.mdx', 'vault/inner.mdx', 'vault/inner/deep.mdx'];
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const content = (title: string, body: string) => `---\ntitle: ${title}\n---\n\n## Intro\n\n${body} sharedmarker\n`;

async function answer(action: () => Promise<unknown>): Promise<string> {
  try {
    return JSON.stringify(await action());
  } catch (error) {
    const { code, message } = error as { code?: unknown; message?: string };
    return JSON.stringify({ thrown: code, message });
  }
}

async function mcpSurfaces(principal: Principal, ids: HiddenIds) {
  const server = createDocsMcpServer(principal);
  const client = new Client({ name: 'acl-read-surface', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

  const surfaces: Record<string, string> = {};
  const calledTools = new Set<string>();
  const tool = async (name: string, args: Record<string, unknown>) => {
    calledTools.add(name);
    surfaces[`${name} ${JSON.stringify(Object.values(args).map((value) => labelFor(value, ids)))}`] = await answer(
      () => client.callTool({ name, arguments: args }),
    );
  };

  try {
    await tool('get_tree', {});
    await tool('get_tree', { space: 'main', folder: 'vault' });
    await tool('list_pages', {});
    await tool('list_pages', { space: 'main' });
    for (const query of ['sharedmarker', 'VAULTBODY', 'Vault', '机密内容']) await tool('search_docs', { query });
    await tool('search_docs', { query: 'sharedmarker', space: 'main', pathPrefix: 'vault' });
    await tool('list_proposals', {});
    await tool('list_proposals', { space: 'main' });
    await tool('list_assets', { space: 'main' });
    for (const documentId of Object.values(ids)) await tool('list_assets', { space: 'main', documentId });
    for (const docPath of HIDDEN_PATHS) {
      const url = `/docs/main/${docPath.replace(/\.mdx$/, '')}`;
      await tool('get_page', { url });
      await tool('get_page', { url: `${url}.md` });
      await tool('get_doc_outline', { space: 'main', path: docPath });
      await tool('read_doc', { space: 'main', path: docPath });
      await tool('read_doc', { path: `main/${docPath}` });
      await tool('read_section', { space: 'main', path: docPath, heading: 'Intro' });
      await tool('list_revisions', { space: 'main', path: docPath });
      surfaces[`resources/read ${docPath}`] = await answer(() =>
        client.readResource({ uri: `nextstian://main/${docPath}` }),
      );
      surfaces[`prompts/review_document ${docPath}`] = await answer(() =>
        client.getPrompt({ name: 'review_document', arguments: { path: docPath } }),
      );
      surfaces[`prompts/draft_section_patch ${docPath}`] = await answer(() =>
        client.getPrompt({ name: 'draft_section_patch', arguments: { path: docPath, heading: 'Intro' } }),
      );
    }
    surfaces['resources/list'] = await answer(() => client.listResources());
    surfaces['prompts/summarize_space_overview'] = await answer(() =>
      client.getPrompt({ name: 'summarize_space_overview', arguments: {} }),
    );
  } finally {
    await client.close();
  }
  return { surfaces, calledTools };
}

function labelFor(value: unknown, ids: HiddenIds): unknown {
  return Object.entries(ids).find(([, id]) => id === value)?.[0] ?? value;
}

async function restSurfaces(principal: Principal, ids: HiddenIds) {
  vi.spyOn(principalMod, 'resolvePrincipal').mockResolvedValue(principal as never);
  const request = (url: string) =>
    new Request(`http://127.0.0.1:3000${url}`, { headers: { host: '127.0.0.1:3000' } });
  const read = async (response: Promise<Response>) => {
    const result = await response;
    return `${result.status} ${await result.text()}`;
  };
  const surfaces: Record<string, string> = {};
  try {
    surfaces['GET pages'] = await read(pagesGet(request('/api/v1/pages?space=main')));
    surfaces['GET pages?folder'] = await read(pagesGet(request('/api/v1/pages?space=main&folder=vault')));
    for (const [label, id] of Object.entries(ids)) {
      const context = { params: Promise.resolve({ id }) };
      surfaces[`GET pages/${label}`] = await read(pageGet(request(`/api/v1/pages/${id}?space=main`), context));
      surfaces[`GET pages/${label}/actions`] = await read(
        actionsGet(request(`/api/v1/pages/${id}/actions?space=main`), context),
      );
    }
  } finally {
    vi.restoreAllMocks();
  }
  return surfaces;
}

async function rendered(action: () => Promise<unknown>): Promise<string> {
  try {
    const value = await action();
    return isValidElement(value) ? renderToStaticMarkup(value) : JSON.stringify(value);
  } catch (error) {
    const digest = (error as { digest?: unknown }).digest;
    if (typeof digest === 'string') return `thrown ${digest}`;
    throw error;
  }
}

async function webSurfaces(principal: Principal) {
  vi.spyOn(principalMod, 'resolvePrincipal').mockResolvedValue(principal as never);
  const surfaces: Record<string, string> = {};
  try {
    const slugs = [
      ['main', 'open'],
      ...HIDDEN_PATHS.flatMap((docPath) => {
        const segments = docPath.replace(/\.mdx$/, '').split('/');
        return [['main', ...segments], segments];
      }),
    ];
    for (const slug of slugs) {
      const props = { params: Promise.resolve({ slug }), searchParams: Promise.resolve({}) };
      surfaces[`page /docs/${slug.join('/')}`] = await rendered(() => DocsPage(props));
      surfaces[`metadata /docs/${slug.join('/')}`] = await rendered(() => generateMetadata(props));
    }
  } finally {
    vi.restoreAllMocks();
  }
  return surfaces;
}

/** Space-wide numbers: page counts, versions, signatures, revision and call counters, change times. */
async function totalsSurfaces(principal: Principal) {
  vi.spyOn(principalMod, 'resolvePrincipal').mockResolvedValue(principal as never);
  const request = (url: string) =>
    new Request(`http://127.0.0.1:3000${url}`, { headers: { host: '127.0.0.1:3000' } });
  try {
    const stats = await statsGet(request('/api/stats?space=main'));
    const list = await spacesGet(request('/api/admin/spaces'));
    const single = await spaceGet(request('/api/admin/spaces/main'), { params: Promise.resolve({ slug: 'main' }) });
    const { spaces } = (await list.json()) as { spaces: Array<{ slug: string }> };
    return {
      stats: [stats.status, await stats.json()],
      spaces: [list.status, spaces.find((space) => space.slug === 'main')],
      space: [single.status, await single.json()],
    };
  } finally {
    vi.restoreAllMocks();
  }
}

let hiddenChanges = 0;

/** Edits the hidden subtree: a new hidden page, a revision and an MCP call. */
async function changeHiddenSubtree() {
  hiddenChanges += 1;
  await docs.createDoc(owner, {
    space: 'main',
    path: `vault/extra-${hiddenChanges}.mdx`,
    parentId: ids.vault,
    content: content(`Vault extra ${hiddenChanges}`, 'VAULTBODY'),
  });
  await mcpSurfaces(owner, ids);
}

async function seedUsers(db: AppDb) {
  for (const item of [owner, editor, viewer]) {
    await db
      .insert(schema.user)
      .values({ id: item.userId, name: item.name, email: item.email, emailVerified: true, role: item.role });
  }
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
  ]);
}

async function createHiddenPages(db: AppDb): Promise<HiddenIds> {
  const vault = await docs.createDoc(owner, {
    path: 'vault.mdx',
    content: content('Vault', 'VAULTBODY 机密内容'),
  });
  const inner = await docs.createDoc(owner, {
    space: 'main',
    path: 'vault/inner.mdx',
    parentId: vault.docId,
    content: content('Vault inner', 'VAULTBODY 机密内容'),
  });
  const deep = await docs.createDoc(owner, {
    space: 'main',
    path: 'vault/inner/deep.mdx',
    parentId: inner.docId,
    content: content('Vault deep', 'VAULTBODY 机密内容'),
  });
  await createProposal(
    createApiKeyPrincipal({
      keyId: 'key-propose',
      keyName: 'propose',
      userId: owner.userId,
      userRole: 'owner',
      scopes: ['read', 'write'],
      pathPrefixes: [''],
      spaceIds: [DEFAULT_SPACE_ID],
      writeMode: 'propose',
    }),
    {
      spaceSlug: 'main',
      documentId: vault.docId,
      path: vault.path,
      title: 'Vault',
      action: 'replace',
      baseVersion: vault.version,
      proposedContent: content('Vault', 'VAULTBODY proposed'),
      summary: 'vault proposal',
    },
  );
  await uploadAsset(owner, 'main', { filename: 'vault.png', bytes: PNG, documentId: vault.docId });
  const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, vault.docId));
  await updatePageAccess(db, owner, { id: DEFAULT_SPACE_ID, visibility: 'public', allowMcpWrite: true }, 'owner', row, {
    accessMode: 'restricted',
    grants: [],
  });
  return { vault: vault.docId, inner: inner.docId, deep: deep.docId };
}

const savedEnv = new Map(
  ['NEXTSTIAN_SKIP_STARTER_SEED', 'NEXTSTIAN_ASSETS_DIR'].map((name) => [name, process.env[name]]),
);
const mcpBaseline = new Map<Principal, Record<string, string>>();
const restBaseline = new Map<Principal, Record<string, string>>();
const webBaseline = new Map<Principal, Record<string, string>>();
let ids: HiddenIds;
let assetsDir = '';

beforeAll(async () => {
  assetsDir = await mkdtemp(path.join(os.tmpdir(), 'nextstian-acl-read-'));
  process.env.NEXTSTIAN_ASSETS_DIR = assetsDir;
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  const db = await resetDbForTests({ dataDir: 'memory://' });
  await seedUsers(db);
  await docs.createDoc(owner, { path: 'open.mdx', content: content('Open', 'open body 公开内容') });

  for (const principal of [owner, ...ungranted.map(([, item]) => item)]) {
    mcpBaseline.set(principal, (await mcpSurfaces(principal, ABSENT)).surfaces);
    restBaseline.set(principal, await restSurfaces(principal, ABSENT));
    webBaseline.set(principal, await webSurfaces(principal));
  }
  restBaseline.set(ANONYMOUS_PRINCIPAL, await restSurfaces(ANONYMOUS_PRINCIPAL, ABSENT));
  webBaseline.set(ANONYMOUS_PRINCIPAL, await webSurfaces(ANONYMOUS_PRINCIPAL));
  ids = await createHiddenPages(db);
}, 120_000);

afterAll(async () => {
  await closeDb();
  await rm(assetsDir, { recursive: true, force: true });
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('restricted subtree on every read surface', () => {
  it('calls every MCP read tool in the catalog', async () => {
    const { calledTools } = await mcpSurfaces(owner, ids);
    expect([...calledTools].sort()).toEqual(
      TOOL_CATALOG.filter((tool) => tool.scope === 'read')
        .map((tool) => tool.name)
        .sort(),
    );

    const server = createDocsMcpServer(owner);
    const client = new Client({ name: 'acl-tool-list', version: '1.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const { tools } = await client.listTools();
    await client.close();
    expect(tools.map((tool) => tool.name).sort()).toEqual(TOOL_CATALOG.map((tool) => tool.name).sort());
  });

  it('calls every REST v1 GET route', async () => {
    const root = path.join(process.cwd(), 'app/api/v1');
    const routes: string[] = [];
    for (const entry of await readdir(root, { recursive: true })) {
      if (path.basename(entry) !== 'route.ts') continue;
      const source = await readFile(path.join(root, entry), 'utf8');
      if (/export\s+(async\s+)?(function|const)\s+GET\b/.test(source)) {
        routes.push(path.dirname(entry).split(path.sep).join('/'));
      }
    }
    expect(routes.sort()).toEqual(['meta', 'pages', 'pages/[id]', 'pages/[id]/actions']);

    const meta = await metaGet(new Request('http://127.0.0.1:3000/api/v1/meta', { headers: { host: '127.0.0.1:3000' } }));
    expect(await meta.text()).not.toMatch(/vault/i);
  });

  it('shows the subtree to the owner on each surface, so the comparisons below can fail', async () => {
    const mcp = (await mcpSurfaces(owner, ids)).surfaces;
    const rest = await restSurfaces(owner, ids);
    const web = await webSurfaces(owner);
    for (const [after, before] of [
      [mcp, mcpBaseline.get(owner)!],
      [rest, restBaseline.get(owner)!],
    ]) {
      expect(Object.keys(after)).toEqual(Object.keys(before));
      expect(Object.keys(after).filter((name) => after[name] === before[name])).toEqual([]);
    }
    const before = webBaseline.get(owner)!;
    expect(Object.keys(web)).toEqual(Object.keys(before));
    expect(Object.keys(web).filter((name) => !name.endsWith('/docs/main/open') && web[name] === before[name])).toEqual(
      [],
    );
    expect(web['page /docs/main/vault']).toContain('VAULTBODY');
    expect(web['metadata /docs/main/vault/inner']).toContain('Vault inner');
  });

  it.each(ungranted)('answers %s over MCP as if the subtree did not exist', async (_name, principal) => {
    expect((await mcpSurfaces(principal, ids)).surfaces).toEqual(mcpBaseline.get(principal));
  });

  it.each([...ungranted, ['an anonymous reader', ANONYMOUS_PRINCIPAL] as [string, Principal]])(
    'answers %s over REST v1 as if the subtree did not exist',
    async (_name, principal) => {
      expect(await restSurfaces(principal, ids)).toEqual(restBaseline.get(principal));
    },
  );

  it.each([...ungranted, ['an anonymous reader', ANONYMOUS_PRINCIPAL] as [string, Principal]])(
    'answers %s on the reading page and its title as if the subtree did not exist',
    async (_name, principal) => {
      expect(await webSurfaces(principal)).toEqual(webBaseline.get(principal));
    },
  );

  it('moves the space totals for the owner when the subtree changes, so the comparisons below can fail', async () => {
    const before = await totalsSurfaces(owner);
    await changeHiddenSubtree();
    const after = await totalsSurfaces(owner);
    for (const name of ['stats', 'spaces', 'space'] as const) expect(after[name]).not.toEqual(before[name]);
    expect(JSON.stringify(after.stats)).toContain('vault/inner/deep.mdx');
  });

  it.each([...ungranted, ['an anonymous reader', ANONYMOUS_PRINCIPAL] as [string, Principal]])(
    'keeps the space totals for %s unchanged while the subtree changes',
    async (_name, principal) => {
      const before = await totalsSurfaces(principal);
      expect(before.stats[0]).toBe(200);
      expect((before.stats[1] as { docs: Array<{ path: string }> }).docs.map((doc) => doc.path)).toEqual(['open.mdx']);
      expect(before.spaces[1]).toMatchObject({ docCount: 1 });
      expect(before.space[1]).toMatchObject({ space: { docCount: 1 } });

      await changeHiddenSubtree();

      expect(await totalsSurfaces(principal)).toEqual(before);
    },
  );
});
