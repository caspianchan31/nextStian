import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DELETE as docDelete, PATCH as docPatch } from '@/app/api/admin/doc/route';
import { POST as revisionPost } from '@/app/api/admin/revisions/route';
import { DELETE as v1Delete, GET as v1Get } from '@/app/api/v1/pages/[id]/route';
import { GET as v1List } from '@/app/api/v1/pages/route';
import DocsPage from '@/app/(shell)/docs/[[...slug]]/page';
import EditPage from '@/app/(shell)/edit/[[...slug]]/page';
import ShellLayout from '@/app/(shell)/layout';
import { AppShell } from '@/components/app-shell';
import { Editor } from '@/components/editor';
import { requireAuthenticated, resolvePrincipal } from '@/lib/auth/principal';
import { createUserPrincipal, type Principal, type UserPrincipal } from '@/lib/auth/types';
import { findPageBreadcrumbs } from '@/lib/client/page-tree';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import * as docs from '@/lib/docs/service';
import { searchReadableSpaces } from '@/lib/docs/source';
import { createDocsMcpServer } from '@/lib/mcp/server';

const nav = vi.hoisted(() => ({ pathname: '/docs/main' }));

vi.mock('server-only', () => ({}));
vi.mock('next/headers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/headers')>()),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: () => undefined, replace: () => undefined, refresh: () => undefined }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/providers', () => ({
  useShell: () => ({ openSearch: () => undefined }),
}));
vi.mock('@/lib/auth/principal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/principal')>()),
  resolvePrincipal: vi.fn(),
  requireAuthenticated: vi.fn(),
}));

const user = (id: string) => createUserPrincipal({ id, email: `${id}@example.com`, name: id, role: 'member' });
const owner = createUserPrincipal({ id: 'ws-owner', email: 'ws-owner@example.com', name: 'o', role: 'owner' });
const member = user('ws-member');

const TEAM_ID = 'space_ws_team';
const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

beforeAll(async () => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  await resetDbForTests({ dataDir: 'memory://' });
  const db = await ensureDbReady();
  for (const item of [owner, member]) {
    await db
      .insert(schema.user)
      .values({ id: item.userId, name: item.name, email: item.email, emailVerified: true, role: item.role });
  }
  await db.insert(schema.spaces).values({ id: TEAM_ID, slug: 'team', name: 'Team', visibility: 'internal' });
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
    { spaceId: TEAM_ID, userId: owner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: member.userId, role: 'viewer' },
    { spaceId: TEAM_ID, userId: member.userId, role: 'editor' },
  ]);
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

function signIn(principal: Principal) {
  vi.mocked(resolvePrincipal).mockResolvedValue(principal);
  vi.mocked(requireAuthenticated).mockResolvedValue(principal as UserPrincipal);
}

function findElement<P>(node: ReactNode, type: unknown): ReactElement<P> | undefined {
  if (Array.isArray(node)) return node.map((child) => findElement<P>(child, type)).find(Boolean);
  if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
  return node.type === type ? (node as ReactElement<P>) : findElement<P>(node.props.children, type);
}

async function shellProps(principal: Principal) {
  signIn(principal);
  const element = await ShellLayout({ children: null });
  return element.props as Parameters<typeof AppShell>[0];
}

async function sidebar(principal: Principal, pathname: string) {
  const props = await shellProps(principal);
  nav.pathname = pathname;
  return renderToStaticMarkup(createElement(AppShell, props));
}

async function readingPage(principal: Principal, ...slug: string[]) {
  signIn(principal);
  const element = await DocsPage({ params: Promise.resolve({ slug }), searchParams: Promise.resolve({}) });
  return renderToStaticMarkup(element as ReactElement);
}

const request = (url: string, method = 'GET', body?: unknown) =>
  new Request(`http://127.0.0.1:3000${url}`, {
    method,
    headers: { origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000', 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

async function withMcp<T>(principal: Principal, run: (client: Client) => Promise<T>): Promise<T> {
  const server = createDocsMcpServer(principal);
  const client = new Client({ name: 'workspace-exit', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

async function toolText(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  return (result.content as Array<{ text: string }>)[0].text;
}

describe('three-level page breadcrumbs', () => {
  it('opens a directory without a home page, with a menu for writers only', async () => {
    await docs.createDoc(owner, { space: 'team', path: 'loose/one.mdx', title: 'Loose one', content: 'a' });
    await docs.createDoc(owner, { space: 'main', path: 'shelf/two.mdx', title: 'Shelf two', content: 'b' });

    const writer = await sidebar(member, '/docs/team/loose');
    expect(writer).toMatch(/<a[^>]*data-folder-title[^>]*href="\/docs\/team\/loose"/);
    expect(writer.match(/<a[^>]*data-folder-title[^>]*>/)?.[0]).toContain('draggable="false"');
    expect(writer).toMatch(/aria-label="目录操作：[^"]+"/);
    const overview = await readingPage(member, 'team', 'loose');
    expect(overview).toContain('data-folder-overview');
    expect(overview).toContain('href="/docs/team/loose/one"');
    expect(overview).toContain('创建目录首页');

    const reader = await sidebar(member, '/docs/main/shelf');
    expect(reader).toMatch(/<a[^>]*href="\/docs\/main\/shelf"/);
    expect(reader).not.toContain('目录操作：');
    const readOnly = await readingPage(member, 'main', 'shelf');
    expect(readOnly).toContain('href="/docs/main/shelf/two"');
    expect(readOnly).not.toContain('创建目录首页');

    await expect(readingPage(member, 'team', 'no-such-folder')).rejects.toMatchObject({
      digest: expect.stringContaining('404'),
    });
  });

  it('keeps old links redirecting when a directory takes over their address', async () => {
    await docs.createDoc(owner, { space: 'team', path: 'renamed-old.mdx', title: 'Renamed', content: 'a' });
    await docs.moveDoc(owner, { space: 'team', from: 'renamed-old.mdx', slug: 'renamed-new' });
    await docs.createDoc(owner, { space: 'team', path: 'renamed-old/child.mdx', title: 'Child', content: 'b' });

    await expect(readingPage(member, 'team', 'renamed-old')).rejects.toMatchObject({
      digest: expect.stringContaining('/docs/team/renamed-new'),
    });
  });

  it('opens a directory home page from its sidebar title, with the page menu', async () => {
    await docs.createDoc(owner, { space: 'team', path: 'manual/index.mdx', title: 'Manual home', content: 'a' });
    await docs.createDoc(owner, { space: 'team', path: 'manual/intro.mdx', title: 'Manual intro', content: 'b' });
    await docs.createDoc(owner, { space: 'team', path: 'solo/index.mdx', title: 'Solo home', content: 'c' });

    const html = await sidebar(member, '/docs/team/manual');
    for (const [url, title] of [
      ['/docs/team/manual', 'Manual home'],
      ['/docs/team/solo', 'Solo home'],
    ]) {
      expect(html).toMatch(new RegExp(`<a[^>]*href="${url}"`));
      expect(html).toContain(`aria-label="页面操作：${title}"`);
    }
    expect(html).toContain('Manual intro');

    const tree = (await shellProps(member)).treesBySpace!.team;
    expect(findPageBreadcrumbs(tree, '/docs/team/manual')).toEqual(['Manual home']);
    expect(findPageBreadcrumbs(tree, '/docs/team/manual/intro')).toEqual(['Manual home', 'Manual intro']);
  });

  it('lists every ancestor in order, in the service, the sidebar and the page header', async () => {
    const top = await docs.createDoc(owner, { space: 'main', path: 'handbook.mdx', title: 'Handbook top', content: 'a' });
    const middle = await docs.createDoc(owner, {
      space: 'main',
      path: 'handbook/release.mdx',
      parentId: top.docId,
      title: 'Release middle',
      content: 'b',
    });
    const leaf = await docs.createDoc(owner, {
      space: 'main',
      path: 'handbook/release/rollback.mdx',
      parentId: middle.docId,
      title: 'Rollback leaf',
      content: 'c',
    });
    const titles = ['Handbook top', 'Release middle', 'Rollback leaf'];
    const url = '/docs/main/handbook/release/rollback';

    expect((await docs.getPageBreadcrumbs(owner, leaf.docId, 'main')).map((item) => item.title)).toEqual(titles);
    const props = await shellProps(owner);
    expect(findPageBreadcrumbs(props.treesBySpace!.main, url)).toEqual(titles);

    const html = await sidebar(owner, url);
    expect(html).not.toContain('aria-label="面包屑"');
    expect(html).toMatch(/data-page-drop-root[^>]*>.*?title="Main"[^>]*>页面</);

    const header = /data-sky="article-crumbs"[^>]*>(.*?)<\/div>/.exec(
      await readingPage(owner, 'main', 'handbook', 'release', 'rollback'),
    )![1];
    expect(header.replace(/<[^>]+>/g, '|').split('|').filter(Boolean)).toEqual(['Main', ...titles, 'v1']);
    expect(header).toContain('href="/docs/main/handbook"');
    expect(header).toContain('href="/docs/main/handbook/release"');
    expect(header).not.toContain('href="/docs/main/handbook/release/rollback"');
  });
});

describe('page icons', () => {
  const iconRequest = (body: unknown) =>
    new Request('http://127.0.0.1:3000/api/admin/doc', {
      method: 'PATCH',
      headers: { origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('shows the frontmatter and meta.json icons in the tree, sidebar and page header', async () => {
    await docs.createDoc(owner, {
      space: 'main',
      path: 'iconed/index.mdx',
      content: '---\ntitle: Iconed home\nicon: 🚀\n---\n\nhome',
    });
    await docs.createDoc(owner, { space: 'main', path: 'iconed/plain.mdx', title: 'Iconed plain', content: 'p' });
    await docs.createDoc(owner, { space: 'main', path: 'meta-iconed/a.mdx', title: 'Meta child', content: 'm' });
    await (await ensureDbReady())
      .insert(schema.folderMeta)
      .values({ spaceId: DEFAULT_SPACE_ID, folder: 'meta-iconed', meta: { title: 'Meta folder', icon: 'BookOpen' } });

    const tree = (await shellProps(owner)).treesBySpace!.main;
    expect(tree).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'folder', icon: '🚀', index: expect.objectContaining({ icon: '🚀' }) }),
        expect.objectContaining({ type: 'folder', name: 'Meta folder', icon: 'BookOpen' }),
      ]),
    );

    const html = await sidebar(owner, '/docs/main/iconed/plain');
    expect(html).toMatch(/data-folder-home[^>]*>.*?data-page-icon="emoji"[^>]*>🚀</);
    expect(html).toMatch(/data-page-icon="line"/);

    const header = /data-sky="article-crumbs"[^>]*>(.*?)<\/div>/.exec(await readingPage(owner, 'main', 'iconed', 'plain'))![1];
    expect(header).toMatch(/data-page-icon="emoji"[^>]*>🚀<.*Iconed home.*Iconed plain/);
  });

  it('sets, keeps and removes a page icon through the page API, and refuses invalid values', async () => {
    const created = await docs.createDoc(owner, { space: 'main', path: 'icon-api.mdx', title: 'Icon API', content: 'body' });
    signIn(owner);

    const set = await docPatch(iconRequest({ space: 'main', path: 'icon-api.mdx', icon: 'Rocket', expectedVersion: created.version }));
    expect(set.status).toBe(200);
    const afterSet = await docs.readDoc(owner, 'icon-api.mdx', 'main');
    expect(afterSet.content).toMatch(/^---\n[\s\S]*icon: Rocket[\s\S]*---\n/);
    expect(afterSet.content).toContain('body');
    expect(afterSet.title).toBe('Icon API');

    for (const icon of ['a\u0007b', 'x'.repeat(101)]) {
      const refused = await docPatch(iconRequest({ space: 'main', path: 'icon-api.mdx', icon }));
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(refused.status).toBeLessThan(500);
    }
    await expect(
      docs.replaceDoc(owner, {
        space: 'main',
        path: 'icon-api.mdx',
        expectedVersion: afterSet.version,
        content: `---\ntitle: Icon API\nicon: "${'x'.repeat(101)}"\n---\nbody`,
      }),
    ).rejects.toMatchObject({ code: 'invalid_content' });

    const removed = await docPatch(iconRequest({ space: 'main', path: 'icon-api.mdx', icon: null }));
    expect(removed.status).toBe(200);
    expect((await docs.readDoc(owner, 'icon-api.mdx', 'main')).content).not.toContain('icon:');

    const restored = await revisionPost(
      new Request('http://127.0.0.1:3000/api/admin/revisions', {
        method: 'POST',
        headers: { origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000', 'content-type': 'application/json' },
        body: JSON.stringify({ space: 'main', path: 'icon-api.mdx', version: afterSet.version }),
      }),
    );
    expect(restored.status, await restored.clone().text()).toBe(200);
    const tree = (await shellProps(owner)).treesBySpace!.main;
    expect(tree).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Icon API', icon: 'Rocket' })]));
  });
});

describe('delete and restore with a stale version', () => {
  async function snapshot(docId: string) {
    const db = await ensureDbReady();
    const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, docId));
    const revisions = await db.select().from(schema.revisions).where(eq(schema.revisions.documentId, docId));
    return { version: row.version, content: row.content, deletedAt: row.deletedAt, revisions: revisions.length };
  }

  async function staleWrites(docId: string, path: string, targetVersion: number, expectedVersion: number) {
    const input = { space: 'main', path, version: targetVersion, expectedVersion };
    await expect(docs.restoreRevision(owner, input)).rejects.toMatchObject({ code: 'version_conflict' });
    const response = await revisionPost(request('/api/admin/revisions', 'POST', input));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: 'version_conflict' });
    await withMcp(owner, async (client) => {
      expect(await toolText(client, 'restore_revision', input)).toContain('version_conflict');
    });
  }

  it('answers version_conflict on every entry point and changes nothing', async () => {
    signIn(owner);
    const page = await docs.createDoc(owner, { space: 'main', path: 'stale.mdx', title: 'Stale', content: 'one' });
    const updated = await docs.replaceDoc(owner, {
      space: 'main',
      path: page.path,
      content: '---\ntitle: Stale\n---\n\ntwo\n',
      expectedVersion: page.version,
    });
    const live = await snapshot(page.docId);

    const stale = { space: 'main', path: page.path, expectedVersion: page.version };
    await expect(docs.deleteDoc(owner, stale)).rejects.toMatchObject({ code: 'version_conflict' });
    const query = `space=main&path=${page.path}&expectedVersion=${page.version}`;
    expect((await docDelete(request('/api/admin/doc', 'DELETE', stale))).status).toBe(409);
    const context = { params: Promise.resolve({ id: page.docId }) };
    expect((await v1Delete(request(`/api/v1/pages/${page.docId}?${query}`, 'DELETE'), context)).status).toBe(409);
    await withMcp(owner, async (client) => {
      expect(await toolText(client, 'delete_doc', stale)).toContain('version_conflict');
    });
    await staleWrites(page.docId, page.path, page.version, page.version);
    expect(await snapshot(page.docId)).toEqual(live);

    const deleted = await docs.deleteDoc(owner, { ...stale, expectedVersion: updated.version });
    const gone = await snapshot(page.docId);
    await staleWrites(page.docId, page.path, deleted.version, updated.version);
    expect(await snapshot(page.docId)).toEqual(gone);
  });
});

describe('one display title everywhere', () => {
  it('shows the current title in the tree, sidebar, search, page header, MCP and REST', async () => {
    const page = await docs.createDoc(owner, {
      space: 'main',
      path: 'q3-file-name.mdx',
      title: 'Zanzibar draft',
      content: '## Other heading\n\nbody',
    });
    await docs.updateFrontmatter(owner, {
      space: 'main',
      path: page.path,
      set: { title: 'Zanzibar quarterly plan' },
      expectedVersion: page.version,
    });
    const title = 'Zanzibar quarterly plan';
    signIn(owner);

    const tree = await docs.getTree(owner, '', 'main');
    expect(tree.find((node) => node.path === page.path)?.title).toBe(title);
    const hits = await searchReadableSpaces(owner, 'Zanzibar', 'main');
    expect(hits.find((hit) => hit.type === 'page')?.content.replace(/<\/?mark>/g, '')).toBe(title);
    expect(await sidebar(owner, '/docs/main/q3-file-name')).toContain(`>${title}<`);
    expect(await readingPage(owner, 'main', 'q3-file-name')).toMatch(new RegExp(`<h1[^>]*>${title}</h1>`));

    const list = await (await v1List(request('/api/v1/pages?space=main'))).json();
    expect(list.pages.find((item: { docId: string }) => item.docId === page.docId).title).toBe(title);
    const single = await v1Get(request(`/api/v1/pages/${page.docId}?space=main`), {
      params: Promise.resolve({ id: page.docId }),
    });
    expect((await single.json()).page.title).toBe(title);

    await withMcp(owner, async (client) => {
      const mcpTree = JSON.parse(await toolText(client, 'get_tree', { space: 'main' })).tree;
      expect(mcpTree.find((node: { path: string }) => node.path === page.path).title).toBe(title);
      expect(JSON.parse(await toolText(client, 'read_doc', { space: 'main', path: page.path })).title).toBe(title);
      expect(await toolText(client, 'list_pages', { space: 'main' })).toContain(`[${title}]`);
      expect(await toolText(client, 'get_page', { url: '/docs/main/q3-file-name' })).toContain(`# ${title} (`);
      const search = JSON.parse(await toolText(client, 'search_docs', { query: 'Zanzibar', space: 'main' }));
      const hit = search.hits.find((item: { type: string }) => item.type === 'page');
      expect(hit.text.replace(/<\/?mark>/g, '')).toBe(title);
      const { resources } = await client.listResources();
      expect(resources.find((item) => item.name === `main/${page.path}`)?.title).toBe(title);
    });
  });
});

describe('sidebar and editor across spaces', () => {
  beforeAll(async () => {
    await docs.createDoc(owner, { space: 'main', path: 'main-only.mdx', title: 'Main only page', content: 'x' });
    await docs.createDoc(owner, { space: 'team', path: 'team-only.mdx', title: 'Team only page', content: 'y' });
  });

  const controls = (html: string) => ({
    create: html.includes('aria-label="新建页面"'),
    drag: html.includes('draggable="true"'),
    pageMenu: html.includes('aria-label="页面操作：'),
  });

  it('gives a viewer no create button, drag handle or page menu', async () => {
    const readOnly = await sidebar(member, '/docs/main/main-only');
    expect(readOnly).toContain('Main only page');
    expect(controls(readOnly)).toEqual({ create: false, drag: false, pageMenu: false });
  });

  it('follows the space in the address when the reader switches', async () => {
    const team = await sidebar(member, '/docs/team/team-only');
    expect(team).toContain('Team only page');
    expect(team).not.toContain('Main only page');
    expect(controls(team)).toEqual({ create: true, drag: true, pageMenu: true });

    const back = await sidebar(member, '/docs/main/main-only');
    expect(back).not.toContain('Team only page');
    expect(controls(back).create).toBe(false);
  });

  it('opens the create form in the space that was switched to, and saves there', async () => {
    signIn(member);
    const element = await EditPage({
      params: Promise.resolve({ slug: ['team'] }),
      searchParams: Promise.resolve({ new: '1' }),
    });
    expect(findElement<{ initialUrl: string; startCreate: boolean }>(element, Editor)?.props).toMatchObject({
      initialUrl: '/docs/team',
      startCreate: true,
    });

    const created = await docs.createDoc(member, { space: 'team', title: 'Made after switching', content: 'z' });
    expect(created.url.startsWith('/docs/team/')).toBe(true);
    expect(await sidebar(member, created.url)).toContain('Made after switching');
    expect(await docs.summaries(owner, '', 'main')).not.toContainEqual(
      expect.objectContaining({ title: 'Made after switching' }),
    );
  });
});
