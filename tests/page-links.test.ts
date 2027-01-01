import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PATCH as adminDocPatch, POST as adminDocPost } from '@/app/api/admin/doc/route';
import { POST as v1PagesPost } from '@/app/api/v1/pages/route';
import { issueKey } from '@/lib/auth/keys';
import { createPrivateAnonymousPrincipal } from '@/lib/auth/principal';
import {
  createApiKeyPrincipal,
  createUserPrincipal,
  type Principal,
} from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import { redirectSlug, slugifyTitle, toSegments } from '@/lib/docs/paths';
import {
  createDoc,
  deleteDoc,
  moveDoc,
  previewMove,
  readDoc,
  resolvePageRedirect,
  updateFrontmatter,
} from '@/lib/docs/service';
import { serveLlmsMarkdown } from '@/lib/docs/source';
import { createDocsMcpServer } from '@/lib/mcp/server';

const owner = createUserPrincipal({ id: 'links-owner', email: 'links-owner@example.com', name: 'Owner', role: 'owner' });
const editor = createUserPrincipal({ id: 'links-editor', email: 'links-editor@example.com', name: 'Editor', role: 'member' });

const mainSpace = { id: DEFAULT_SPACE_ID, visibility: 'public' as const };

const page = (path: string, content = `Body of ${path}`, parentId?: string) =>
  createDoc(owner, { space: 'main', path, title: path, content, parentId });

const titled = (title: string, parentId?: string) =>
  createDoc(owner, { title, content: `Body of ${title}`, parentId });

const redirect = (principal: Principal, ...slug: string[]) => resolvePageRedirect(principal, 'main', slug);

async function restrict(documentId: string) {
  await updatePageAccess(
    await ensureDbReady(),
    owner,
    mainSpace,
    null,
    { id: documentId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit' },
    { accessMode: 'restricted', grants: [] },
  );
}

async function apiKey(prefixes: string[] = ['*']) {
  const issued = await issueKey(owner, {
    name: `links-${prefixes.join('-')}`,
    scopes: ['read', 'write', 'tree', 'delete'],
    pathPrefixes: prefixes,
    writeMode: 'direct',
    spaceIds: [DEFAULT_SPACE_ID],
  });
  const db = await ensureDbReady();
  const [stored] = await db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, issued.key.id));
  const principal = createApiKeyPrincipal({
    keyId: stored.id,
    keyName: stored.name,
    userId: owner.userId,
    userRole: 'owner',
    scopes: stored.scopes,
    pathPrefixes: stored.pathPrefixes,
    spaceIds: stored.spaceIds,
  });
  return { token: issued.token, principal };
}

function request(method: string, url: string, token: string, body: unknown) {
  return new Request(`http://127.0.0.1:3000${url}`, {
    method,
    headers: { host: '127.0.0.1:3000', authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

beforeEach(async () => {
  await resetDbForTests({ dataDir: 'memory://' });
  const db = await ensureDbReady();
  for (const user of [owner, editor]) {
    await db
      .insert(schema.user)
      .values({ id: user.userId, name: user.name, email: user.email, emailVerified: true, role: user.role })
      .onConflictDoNothing();
  }
  await db.insert(schema.spaceMembers).values({ spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' });
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

describe('slugs', () => {
  it.each([
    ['Getting Started', 'Getting-Started'],
    ['接入指南：OAuth 2.1', '接入指南-OAuth-2-1'],
    ['  a/b\\c  ', 'a-b-c'],
    ['notes.mdx', 'notes'],
    ['!!!', 'page'],
    ['index', 'index-page'],
    ['CON', 'CON-page'],
  ])('builds a legal file stem from %j', (title, stem) => {
    expect(slugifyTitle(title)).toBe(stem);
    expect(toSegments(slugifyTitle(title))).toEqual([stem]);
  });

  it('keys redirects by the lowercased URL', () => {
    expect(redirectSlug('Guides/Intro.MDX')).toBe('guides/intro');
    expect(redirectSlug('guides/index.mdx')).toBe('guides');
    expect(redirectSlug('index.mdx')).toBe('');
  });
});

describe('creating a page without a path', () => {
  it('makes the first page of an empty space its home page', async () => {
    await expect(titled('Welcome')).resolves.toMatchObject({
      path: 'index.mdx',
      url: '/docs/main',
      title: 'Welcome',
      generatedPath: true,
    });
    await expect(titled('Welcome')).resolves.toMatchObject({ path: 'Welcome.mdx' });
  });

  it('places a child in the parent directory and suffixes duplicates', async () => {
    await page('index.mdx');
    const parent = await titled('Guides');
    const first = await titled('Intro', parent.docId);
    const second = await titled('intro', parent.docId);
    expect(first).toMatchObject({ path: 'Guides/Intro.mdx', url: '/docs/main/Guides/Intro' });
    expect(second.path).toBe('Guides/intro-2.mdx');
    await expect(readDoc(owner, second.path, 'main')).resolves.toMatchObject({ parentId: parent.docId });
  });

  it('avoids folders, deleted pages and old links', async () => {
    await page('index.mdx');
    await page('folder/inner.mdx');
    const gone = await page('gone.mdx');
    await deleteDoc(owner, { space: 'main', path: gone.path });
    await page('before.mdx');
    await moveDoc(owner, { space: 'main', from: 'before.mdx', slug: 'after' });

    await expect(titled('folder')).resolves.toMatchObject({ path: 'folder-2.mdx' });
    await expect(titled('gone')).resolves.toMatchObject({ path: 'gone-2.mdx' });
    await expect(titled('before')).resolves.toMatchObject({ path: 'before-2.mdx' });
    await expect(redirect(owner, 'before')).resolves.toMatchObject({ path: 'after.mdx' });
  });

  it('keeps explicit paths as before and reports them as not generated', async () => {
    await expect(page('chosen.md')).resolves.toMatchObject({ path: 'chosen.md', generatedPath: false });
    await expect(page('chosen.md')).rejects.toMatchObject({ code: 'already_exists' });
  });

  it('requires one consistent title', async () => {
    await expect(createDoc(owner, { content: 'Body' })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      createDoc(owner, { title: 'One', content: '---\ntitle: Two\n---\n\nBody' }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(createDoc(owner, { content: '---\ntitle: From file\n---\n\nBody' })).resolves.toMatchObject({
      title: 'From file',
    });
  });

  it('takes the space from the parent page', async () => {
    const db = await ensureDbReady();
    await db
      .insert(schema.spaces)
      .values({ id: 'space_team', slug: 'team', name: 'Team', visibility: 'private', createdBy: owner.userId });
    const parent = await createDoc(owner, { space: 'team', title: 'Root', content: 'Body' });
    await expect(titled('Child', parent.docId)).resolves.toMatchObject({ url: '/docs/team/Child' });
    await expect(
      createDoc(editor, { title: 'Sneaky', content: 'Body', parentId: parent.docId }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('does not let a parent be used without edit access or a key leave its prefix', async () => {
    await page('index.mdx');
    const secret = await page('secret.mdx');
    await restrict(secret.docId);
    await expect(
      createDoc(editor, { title: 'Child', content: 'Body', parentId: secret.docId }),
    ).rejects.toMatchObject({ code: 'not_found' });

    const guides = await page('guides.mdx');
    const key = await apiKey(['guides']);
    await expect(
      createDoc(key.principal, { title: 'Ok', content: 'Body', parentId: guides.docId }),
    ).resolves.toMatchObject({ path: 'guides/Ok.mdx' });
    await expect(createDoc(key.principal, { title: 'Out', content: 'Body' })).rejects.toMatchObject({
      code: 'forbidden',
    });
  });

  it('accepts title, parentId and content over both REST routes and MCP', async () => {
    await page('index.mdx');
    const parent = await page('api.mdx');
    const key = await apiKey();
    const body = { title: 'From REST', parentId: parent.docId, content: 'Body' };

    const admin = await adminDocPost(request('POST', '/api/admin/doc', key.token, body));
    expect(admin.status).toBe(201);
    await expect(admin.json()).resolves.toMatchObject({
      path: 'api/From-REST.mdx',
      url: '/docs/main/api/From-REST',
      title: 'From REST',
      generatedPath: true,
    });
    const v1 = await v1PagesPost(request('POST', '/api/v1/pages', key.token, { ...body, title: 'From v1' }));
    expect(v1.status).toBe(201);
    await expect(v1.json()).resolves.toMatchObject({ path: 'api/From-v1.mdx', generatedPath: true });

    const server = createDocsMcpServer(key.principal);
    const client = new Client({ name: 'links', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({
      name: 'create_doc',
      arguments: { title: 'From MCP', parentId: parent.docId, content: 'Body' },
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain('api/From-MCP.mdx');
    await expect(readDoc(owner, 'api/From-MCP.mdx', 'main')).resolves.toMatchObject({ parentId: parent.docId });
    await client.close();
    await server.close();
  });
});

describe('parent page from the path directory', () => {
  it('makes the page named after the directory the parent when none is given', async () => {
    await page('index.mdx');
    const guides = await page('guides.mdx');
    const child = await page('guides/child.mdx');
    const grandchild = await page('guides/child/leaf.mdx');
    const other = await page('other.mdx');
    const explicit = await page('guides/explicit.mdx', 'Body', other.docId);
    const plain = await page('loose/page.mdx');

    const parentOf = async (path: string) => (await readDoc(owner, path, 'main')).parentId;
    await expect(parentOf(child.path)).resolves.toBe(guides.docId);
    await expect(parentOf(grandchild.path)).resolves.toBe(child.docId);
    await expect(parentOf(explicit.path)).resolves.toBe(other.docId);
    await expect(parentOf(plain.path)).resolves.toBeNull();
  });

  it('creates the page without a parent when the directory page is not editable', async () => {
    await page('index.mdx');
    const guides = await page('guides.mdx');
    await restrict(guides.docId);
    const created = await createDoc(editor, { space: 'main', path: 'guides/open.mdx', title: 'Open', content: 'Body' });
    await expect(readDoc(editor, created.path, 'main')).resolves.toMatchObject({ parentId: null });
  });

  it('never attaches a page where a prefixed key could not read it back', async () => {
    await page('index.mdx');
    const top = await page('area.mdx');
    const middle = await page('area/team.mdx');
    const create = async (principal: Principal, path: string) => {
      await createDoc(principal, { space: 'main', path, title: path, content: 'Body' });
      return readDoc(principal, path, 'main');
    };

    const whole = await apiKey(['area']);
    await expect(create(whole.principal, 'area/direct.mdx')).resolves.toMatchObject({ parentId: top.docId });

    const narrow = await apiKey(['area/team']);
    await expect(create(narrow.principal, 'area/team/note.mdx')).resolves.toMatchObject({ parentId: null });
    await expect(readDoc(owner, middle.path, 'main')).resolves.toMatchObject({ parentId: top.docId });
  });
});

describe('renaming a page', () => {
  it('changes the title and leaves the link alone', async () => {
    const created = await page('guide.mdx');
    const key = await apiKey();
    const response = await adminDocPatch(
      request('PATCH', '/api/admin/doc', key.token, {
        space: 'main',
        path: created.path,
        title: '  New title ',
        expectedVersion: created.version,
      }),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ path: 'guide.mdx', url: '/docs/main/guide' });
    await expect(readDoc(owner, 'guide.mdx', 'main')).resolves.toMatchObject({
      title: 'New title',
      path: 'guide.mdx',
    });
    await expect(redirect(owner, 'guide')).resolves.toBeNull();
  });

  it('rejects a stale version', async () => {
    const created = await page('guide.mdx');
    await updateFrontmatter(owner, { space: 'main', path: created.path, set: { title: 'Newer' } });
    const key = await apiKey();
    const response = await adminDocPatch(
      request('PATCH', '/api/admin/doc', key.token, {
        path: created.path,
        title: 'Stale',
        expectedVersion: created.version,
      }),
    );
    expect(response.status).toBe(409);
  });
});

describe('changing a link', () => {
  async function family() {
    await page('index.mdx');
    const parent = await page('docs/old.mdx');
    const child = await page('docs/old/child.mdx', 'Child', parent.docId);
    await page('reader.mdx', 'See [old](/docs/main/docs/old) and [kid](/docs/docs/old/child#top).');
    await page('unrelated.mdx', 'See [other](/docs/main/docs/older).');
    return { parent, child };
  }

  it('previews the old link, new link and impact without writing', async () => {
    const { parent } = await family();
    await expect(previewMove(owner, { space: 'main', from: parent.path, slug: 'new' })).resolves.toEqual({
      from: 'docs/old.mdx',
      to: 'docs/new.mdx',
      oldUrl: '/docs/main/docs/old',
      newUrl: '/docs/main/docs/new',
      pages: [
        { title: 'docs/old.mdx', oldUrl: '/docs/main/docs/old', newUrl: '/docs/main/docs/new' },
        { title: 'docs/old/child.mdx', oldUrl: '/docs/main/docs/old/child', newUrl: '/docs/main/docs/new/child' },
      ],
      referencedBy: [{ title: 'reader.mdx', url: '/docs/main/reader' }],
    });
    await expect(readDoc(owner, parent.path, 'main')).resolves.toMatchObject({ version: 1 });
    await expect(redirect(owner, 'docs', 'old')).resolves.toBeNull();
  });

  it('redirects old links, including after a second change', async () => {
    const { parent, child } = await family();
    await moveDoc(owner, { space: 'main', from: parent.path, slug: 'new' });
    await expect(redirect(owner, 'docs', 'old')).resolves.toEqual({ path: 'docs/new.mdx', url: '/docs/main/docs/new' });
    await expect(redirect(owner, 'Docs', 'OLD', 'child')).resolves.toMatchObject({ path: 'docs/new/child.mdx' });

    await moveDoc(owner, { space: 'main', from: 'docs/new.mdx', slug: 'newest' });
    await expect(redirect(owner, 'docs', 'old')).resolves.toMatchObject({ path: 'docs/newest.mdx' });
    await expect(redirect(owner, 'docs', 'new')).resolves.toMatchObject({ path: 'docs/newest.mdx' });
    await expect(readDoc(owner, 'docs/newest/child.mdx', 'main')).resolves.toMatchObject({ docId: child.docId });

    await moveDoc(owner, { space: 'main', from: 'docs/newest.mdx', slug: 'old' });
    await expect(redirect(owner, 'docs', 'old')).resolves.toBeNull();
    await expect(redirect(owner, 'docs', 'newest')).resolves.toMatchObject({ path: 'docs/old.mdx' });
  });

  it('records redirects for parent moves and legacy path moves', async () => {
    await page('index.mdx');
    const first = await page('first.mdx');
    const target = await page('target.mdx');
    await moveDoc(owner, { space: 'main', from: first.path, to: 'ignored.mdx', parentId: target.docId });
    await expect(redirect(owner, 'first')).resolves.toMatchObject({ path: 'target/first.mdx' });
    await moveDoc(owner, { space: 'main', from: 'target/first.mdx', to: 'renamed.mdx' });
    await expect(redirect(owner, 'target', 'first')).resolves.toMatchObject({ path: 'renamed.mdx' });
    await expect(redirect(owner, 'first')).resolves.toMatchObject({ path: 'renamed.mdx' });
  });

  it('lets a new page take over an old link for good', async () => {
    await page('index.mdx');
    await page('a.mdx');
    await moveDoc(owner, { space: 'main', from: 'a.mdx', slug: 'b' });
    await page('a.mdx');
    await deleteDoc(owner, { space: 'main', path: 'a.mdx' });
    await expect(redirect(owner, 'a')).resolves.toBeNull();
  });

  it('renames the whole directory of a folder index page', async () => {
    await page('guides/index.mdx');
    await page('guides/a.mdx');
    await moveDoc(owner, { space: 'main', from: 'guides/index.mdx', slug: 'manual' });
    await expect(readDoc(owner, 'manual/a.mdx', 'main')).resolves.toMatchObject({ path: 'manual/a.mdx' });
    await expect(redirect(owner, 'guides')).resolves.toMatchObject({ url: '/docs/main/manual' });
    await expect(redirect(owner, 'guides', 'a')).resolves.toMatchObject({ url: '/docs/main/manual/a' });
  });

  it.each(['a/b', 'name.mdx', 'index', '..', ''])('rejects the new link %j', async (slug) => {
    await page('index.mdx');
    await page('guide.mdx');
    await expect(moveDoc(owner, { space: 'main', from: 'guide.mdx', slug })).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('rejects the home page and an occupied link', async () => {
    await page('index.mdx');
    await page('a.mdx');
    await page('b.mdx');
    await expect(moveDoc(owner, { space: 'main', from: 'index.mdx', slug: 'home' })).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(previewMove(owner, { space: 'main', from: 'a.mdx', slug: 'b' })).rejects.toMatchObject({
      code: 'already_exists',
    });
  });

  it('previews and applies over REST', async () => {
    await page('index.mdx');
    await page('a.mdx');
    const key = await apiKey();
    const patch = (extra: Record<string, unknown>) =>
      adminDocPatch(request('PATCH', '/api/admin/doc', key.token, { space: 'main', from: 'a.mdx', slug: 'b', ...extra }));
    const preview = await patch({ preview: true });
    expect(preview.status).toBe(200);
    await expect(preview.json()).resolves.toMatchObject({ oldUrl: '/docs/main/a', newUrl: '/docs/main/b' });
    await expect(readDoc(owner, 'a.mdx', 'main')).resolves.toMatchObject({ version: 1 });
    expect((await patch({})).status).toBe(200);
    await expect(redirect(owner, 'a')).resolves.toMatchObject({ path: 'b.mdx' });
  });
});

describe('redirects follow page permissions', () => {
  async function movedSecret() {
    await page('index.mdx');
    await page('public/secret.mdx');
    await moveDoc(owner, { space: 'main', from: 'public/secret.mdx', slug: 'vault' });
    const db = await ensureDbReady();
    const [row] = await db.select().from(schema.documents).where(eq(schema.documents.path, 'public/vault.mdx'));
    return row;
  }

  it('answers nothing for readers who cannot open the target', async () => {
    const row = await movedSecret();
    const anonymous = createPrivateAnonymousPrincipal();
    await expect(redirect(anonymous, 'public', 'secret')).resolves.toMatchObject({ path: 'public/vault.mdx' });

    await restrict(row.id);
    await expect(redirect(anonymous, 'public', 'secret')).resolves.toBeNull();
    await expect(redirect(editor, 'public', 'secret')).resolves.toBeNull();
    await expect(redirect(owner, 'public', 'secret')).resolves.toMatchObject({ path: 'public/vault.mdx' });
    await expect(serveLlmsMarkdown(editor, ['docs', 'main', 'public', 'secret.md'])).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it('hides targets outside a key prefix, deleted targets and private spaces', async () => {
    await movedSecret();
    const key = await apiKey(['public/secret']);
    await expect(redirect(key.principal, 'public', 'secret')).resolves.toBeNull();

    const db = await ensureDbReady();
    await db.update(schema.spaces).set({ visibility: 'private' }).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    await expect(redirect(createPrivateAnonymousPrincipal(), 'public', 'secret')).resolves.toBeNull();

    await deleteDoc(owner, { space: 'main', path: 'public/vault.mdx' });
    await expect(redirect(owner, 'public', 'secret')).resolves.toBeNull();
  });

  it('redirects old Markdown links', async () => {
    await movedSecret();
    const response = await serveLlmsMarkdown(owner, ['docs', 'main', 'public', 'secret.md']);
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('/docs/main/public/vault.md');
  });
});
