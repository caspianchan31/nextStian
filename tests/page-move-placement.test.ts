import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type * as PageTree from 'fumadocs-core/page-tree';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import {
  createApiKeyPrincipal,
  createUserPrincipal,
  type Principal,
  type UserPrincipal,
} from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { strFromU8, unzipSync } from 'fflate';
import { exportToZip } from '@/lib/docs/import-export';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import { buildSource } from '@/lib/docs/source';
import * as docs from '@/lib/docs/service';
import { createDocsMcpServer } from '@/lib/mcp/server';

const owner = createUserPrincipal({
  id: 'placement-owner',
  email: 'placement-owner@example.com',
  name: 'Placement owner',
  role: 'owner',
});
const editor = createUserPrincipal({
  id: 'placement-editor',
  email: 'placement-editor@example.com',
  name: 'Placement editor',
  role: 'member',
});
const viewer = createUserPrincipal({
  id: 'placement-viewer',
  email: 'placement-viewer@example.com',
  name: 'Placement viewer',
  role: 'member',
});

let db: AppDb;

async function seedUsers() {
  await db.insert(schema.user).values(
    [owner, editor, viewer].map((user) => ({
      id: user.userId,
      name: user.name,
      email: user.email,
      emailVerified: true,
      role: user.role,
    })),
  );
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
  ]);
}

async function page(path: string, parentId?: string, space = 'main') {
  const title = path.replace(/\.mdx$/, '');
  return docs.createDoc(owner, {
    space,
    path,
    title,
    content: `---\ntitle: ${title}\n---\n\nBody of ${title}.\n`,
    ...(parentId ? { parentId } : {}),
  });
}

async function restrict(
  documentId: string,
  grants: Array<{ subjectType: 'user' | 'api_key'; subjectId: string; role: 'viewer' | 'editor' | 'manager' }>,
) {
  const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, documentId));
  await updatePageAccess(
    db,
    owner,
    { id: DEFAULT_SPACE_ID, visibility: 'private', allowMcpWrite: true },
    'owner',
    row!,
    { accessMode: 'restricted', grants },
  );
}

async function folderPages(folder: string) {
  const [row] = await db
    .select()
    .from(schema.folderMeta)
    .where(and(eq(schema.folderMeta.spaceId, DEFAULT_SPACE_ID), eq(schema.folderMeta.folder, folder)));
  return (row?.meta as { pages?: string[] } | undefined)?.pages;
}

async function setFolderPages(folder: string, pages: string[]) {
  await db
    .insert(schema.folderMeta)
    .values({ spaceId: DEFAULT_SPACE_ID, folder, meta: { pages }, version: 1, updatedAt: new Date() })
    .onConflictDoUpdate({
      target: [schema.folderMeta.spaceId, schema.folderMeta.folder],
      set: { meta: { pages }, version: 2 },
    });
}

/** Page and folder entries Fumadocs shows directly inside `folder`, by last path segment. */
async function shownOrder(folder: string): Promise<string[]> {
  const source = await buildSource(owner, 'main');
  const prefix = `/docs/main/${folder}/`;
  const lastSegment = (url: string) => decodeURIComponent(url.slice(prefix.length).split('/')[0]!);
  const urlOf = (node: PageTree.Node): string | undefined =>
    node.type === 'page' ? node.url : node.type === 'folder' ? (node.index?.url ?? firstUrl(node.children)) : undefined;
  const firstUrl = (nodes: PageTree.Node[]): string | undefined => {
    for (const node of nodes) {
      const url = urlOf(node);
      if (url) return url;
    }
    return undefined;
  };
  const find = (nodes: PageTree.Node[]): PageTree.Node[] | undefined => {
    for (const node of nodes) {
      if (node.type !== 'folder') continue;
      const children = node.children.map(urlOf).filter((url): url is string => Boolean(url));
      if (children.length > 0 && children.every((url) => url.startsWith(prefix))) return node.children;
      const nested = find(node.children);
      if (nested) return nested;
    }
    return undefined;
  };
  return (find(source.getPageTree().children) ?? [])
    .map(urlOf)
    .filter((url): url is string => Boolean(url))
    .map(lastSegment);
}

async function row(id: string) {
  const [found] = await db.select().from(schema.documents).where(eq(schema.documents.id, id));
  return found!;
}

async function revisionCount(id: string) {
  return (await db.select().from(schema.revisions).where(eq(schema.revisions.documentId, id))).length;
}

function move(principal: Principal, input: Partial<docs.MoveInput> & { from: string }) {
  return docs.moveDoc(principal, { space: 'main', ...input });
}

describe('moveDoc position', () => {
  beforeEach(async () => {
    db = await resetDbForTests({ dataDir: 'memory://' });
    await seedUsers();
  });

  afterAll(async () => {
    await closeDb();
  });

  async function family() {
    const parent = await page('p.mdx');
    const a = await page('p/a.mdx', parent.docId);
    const b = await page('p/b.mdx', parent.docId);
    const c = await page('p/c.mdx', parent.docId);
    return { parent, a, b, c };
  }

  it('reorders among siblings without a new version, revision or redirect', async () => {
    const { parent, a, b, c } = await family();
    expect(await shownOrder('p')).toEqual(['a', 'b', 'c']);
    const revisionsBefore = await revisionCount(c.docId);

    const result = await move(owner, { from: c.path, to: c.path, beforeId: a.docId, expectedVersion: c.version });
    expect(result).toMatchObject({ path: c.path, version: c.version, docId: c.docId });
    expect(await folderPages('p')).toEqual(['c', 'a', 'b', '...']);
    expect(await shownOrder('p')).toEqual(['c', 'a', 'b']);
    expect((await row(c.docId)).version).toBe(c.version);
    expect(await revisionCount(c.docId)).toBe(revisionsBefore);
    expect(await db.select().from(schema.documentRedirects)).toEqual([]);

    await move(owner, { from: a.path, to: 'ignored.mdx', parentId: parent.docId, afterId: b.docId });
    expect(await shownOrder('p')).toEqual(['c', 'b', 'a']);
    expect((await row(a.docId)).version).toBe(a.version);
  });

  it('checks expectedVersion on a reorder', async () => {
    const { a, c } = await family();
    await expect(
      move(owner, { from: c.path, to: c.path, beforeId: a.docId, expectedVersion: c.version + 5 }),
    ).rejects.toMatchObject({ code: 'version_conflict' });
    expect(await folderPages('p')).toBeUndefined();
  });

  it('moves to another parent and sets the position in one write', async () => {
    const first = await page('first.mdx');
    const x = await page('first/x.mdx', first.docId);
    const y = await page('first/y.mdx', first.docId);
    const second = await page('second.mdx');
    const z = await page('second/z.mdx', second.docId);
    const w = await page('second/w.mdx', second.docId);

    const moved = await move(owner, { from: x.path, to: 'ignored.mdx', parentId: second.docId, afterId: w.docId });
    expect(moved).toMatchObject({ path: 'second/x.mdx', version: x.version + 1 });
    expect(await shownOrder('second')).toEqual(['w', 'x', 'z']);
    expect((await row(x.docId)).parentId).toBe(second.docId);

    await expect(
      move(owner, { from: y.path, to: 'ignored.mdx', parentId: second.docId, beforeId: first.docId }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    await expect(
      move(owner, { from: y.path, to: 'ignored.mdx', parentId: second.docId, beforeId: 'missing-page' }),
    ).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      move(owner, { from: y.path, to: 'ignored.mdx', parentId: second.docId, beforeId: y.docId }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    const unchanged = await row(y.docId);
    expect(unchanged).toMatchObject({ path: 'first/y.mdx', parentId: first.docId, version: y.version });
    expect(await shownOrder('second')).toEqual(['w', 'x', 'z']);
  });

  it('places a moved folder home by its folder name', async () => {
    const target = await page('target.mdx');
    const anchor = await page('target/anchor.mdx', target.docId);
    const home = await page('guide/index.mdx');
    await page('guide/intro.mdx');

    const moved = await move(owner, { from: home.path, to: 'ignored.mdx', parentId: target.docId, beforeId: anchor.docId });
    expect(moved.path).toBe('target/guide/index.mdx');
    expect(await folderPages('target')).toEqual(['guide', 'anchor', '...']);
  });

  it('leaves calls without a position unchanged', async () => {
    const { a, b } = await family();
    await expect(move(owner, { from: a.path, to: a.path })).rejects.toMatchObject({ code: 'already_exists' });
    await move(owner, { from: b.path, to: 'p/bee.mdx' });
    expect(await folderPages('p')).toBeUndefined();
    expect((await row(b.docId)).path).toBe('p/bee.mdx');
  });

  it('rejects invalid position arguments', async () => {
    const { a, b } = await family();
    await expect(move(owner, { from: a.path, to: a.path, beforeId: b.docId, afterId: b.docId })).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(move(owner, { from: a.path, slug: 'renamed', beforeId: b.docId })).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(move(owner, { from: a.path, to: a.path, beforeId: '  ' })).rejects.toMatchObject({
      code: 'bad_request',
    });
    const [existingHome] = await db
      .select()
      .from(schema.documents)
      .where(and(eq(schema.documents.spaceId, DEFAULT_SPACE_ID), eq(schema.documents.path, 'index.mdx')));
    const homeId = existingHome?.id ?? (await page('index.mdx')).docId;
    const top = await page('top.mdx');
    await expect(move(owner, { from: top.path, to: top.path, beforeId: homeId })).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('keeps the shown order of the other pages and does not reveal hidden ones', async () => {
    const parent = await page('h.mdx');
    const files = await Promise.all(['b', 'a', 'c'].map((name) => page(`h/${name}.mdx`, parent.docId)));
    await page('h/dir/index.mdx');
    await page('h/dir/inner.mdx');
    await page('h/solo/index.mdx');
    expect(await shownOrder('h')).toEqual(['a', 'b', 'c', 'solo', 'dir']);

    const [b, a, c] = files;
    await move(owner, { from: c!.path, to: c!.path, beforeId: b!.docId });
    expect(await shownOrder('h')).toEqual(['a', 'c', 'b', 'solo', 'dir']);

    await setFolderPages('h', ['b', 'a']);
    expect(await shownOrder('h')).toEqual(['b', 'a']);
    await move(owner, { from: a!.path, to: a!.path, beforeId: b!.docId });
    expect(await folderPages('h')).toEqual(['a', 'b']);
    expect(await shownOrder('h')).toEqual(['a', 'b']);

    await setFolderPages('h', ['---Top---', 'b', '...', '!dir']);
    await move(owner, { from: c!.path, to: c!.path, afterId: b!.docId });
    expect(await folderPages('h')).toEqual(['---Top---', 'b', 'c', 'a', 'solo', '...', '!dir']);
  });

  it('refuses users and keys that may not move the page', async () => {
    const { parent, a, b, c } = await family();
    const blocked = (principal: Principal, input: Partial<docs.MoveInput> & { from: string }) =>
      expect(move(principal, input)).rejects.toMatchObject({ code: expect.stringMatching(/^(forbidden|not_found)$/) });

    await blocked(viewer, { from: c.path, to: c.path, beforeId: a.docId });

    await restrict(c.docId, [{ subjectType: 'user', subjectId: editor.userId, role: 'editor' }]);
    await blocked(editor, { from: c.path, to: c.path, beforeId: a.docId });

    const proposeKey = createApiKeyPrincipal({
      keyId: 'placement-propose',
      keyName: 'placement-propose',
      userId: owner.userId,
      userRole: 'owner',
      scopes: ['read', 'write', 'tree'],
      pathPrefixes: [''],
      spaceIds: [DEFAULT_SPACE_ID],
      writeMode: 'propose',
    });
    await blocked(proposeKey, { from: b.path, to: b.path, beforeId: a.docId });

    const prefixKey = createApiKeyPrincipal({
      keyId: 'placement-prefix',
      keyName: 'placement-prefix',
      userId: owner.userId,
      userRole: 'owner',
      scopes: ['read', 'write', 'tree'],
      pathPrefixes: ['space:space_main:p/b'],
      spaceIds: [DEFAULT_SPACE_ID],
    });
    await blocked(prefixKey, { from: a.path, to: a.path, beforeId: b.docId });
    await expect(move(prefixKey, { from: b.path, to: b.path, beforeId: a.docId })).rejects.toMatchObject({
      code: 'not_found',
    });

    await restrict(parent.docId, [{ subjectType: 'user', subjectId: editor.userId, role: 'viewer' }]);
    await expect(move(editor, { from: b.path, to: b.path, beforeId: a.docId })).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(await folderPages('p')).toBeUndefined();
  });

  it('answers 404 for a position page the caller cannot read or from another space', async () => {
    const { a, b, c } = await family();
    await restrict(c.docId, []);
    await expect(move(editor, { from: a.path, to: a.path, afterId: c.docId })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(move(editor, { from: a.path, to: a.path, afterId: 'missing-page' })).rejects.toMatchObject({
      code: 'not_found',
    });

    await db.insert(schema.spaces).values({ id: 'space_other', slug: 'other', name: 'Other', visibility: 'private' });
    await db.insert(schema.spaceMembers).values({ spaceId: 'space_other', userId: owner.userId, role: 'owner' });
    const foreign = await page('p/foreign.mdx', undefined, 'other');
    await expect(move(owner, { from: a.path, to: a.path, beforeId: foreign.docId })).rejects.toMatchObject({
      code: 'not_found',
    });

    await expect(move(editor, { from: a.path, to: a.path, afterId: b.docId })).resolves.toMatchObject({ path: a.path });
    expect(await folderPages('p')).toEqual(['b', 'a', 'c', '...']);
  });

  it('accepts beforeId over MCP move_doc', async () => {
    const { a, c } = await family();
    const server = createDocsMcpServer(owner as UserPrincipal);
    const client = new Client({ name: 'placement', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({
        name: 'move_doc',
        arguments: { space: 'main', from: c.path, to: c.path, beforeId: a.docId },
      });
      expect(result.isError).toBeFalsy();
      expect(await shownOrder('p')).toEqual(['c', 'a', 'b']);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('exports folder order with only the pages the reader can see', async () => {
    const { b } = await family();
    const secret = await page('p/secret.mdx');
    await restrict(secret.docId, [{ subjectType: 'user', subjectId: editor.userId, role: 'viewer' }]);
    await setFolderPages('p', ['---Team---', 'c', 'secret', 'a', '...', '[Home](/docs/main)']);
    await move(owner, { from: b.path, to: b.path, afterId: secret.docId });
    const stored = ['---Team---', 'c', 'secret', 'b', 'a', '...', '[Home](/docs/main)'];
    expect(await folderPages('p')).toEqual(stored);

    const exportedPages = async (principal: Principal) => {
      const files = unzipSync(await exportToZip(principal, 'main'));
      return (JSON.parse(strFromU8(files['p/meta.json']!)) as { pages: string[] }).pages;
    };
    expect(await exportedPages(viewer)).toEqual(['---Team---', 'c', 'b', 'a', '...', '[Home](/docs/main)']);
    expect(await exportedPages(editor)).toEqual(stored);
    expect(await exportedPages(owner)).toEqual(stored);
    expect(await folderPages('p')).toEqual(stored);
  });
});
