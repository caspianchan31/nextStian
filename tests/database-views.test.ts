import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { POST as postSetupRoute } from '@/app/api/auth/setup/route';
import { GET as databaseRoute, POST as queryRoute, PUT as defineRoute } from '@/app/api/spaces/[slug]/databases/[id]/route';
import { DELETE as deleteViewRoute, PATCH as patchViewRoute } from '@/app/api/spaces/[slug]/databases/[id]/views/[viewId]/route';
import { POST as createViewRoute } from '@/app/api/spaces/[slug]/databases/[id]/views/route';
import { PUT as orderRoute } from '@/app/api/spaces/[slug]/databases/[id]/views/[viewId]/order/route';
import { PATCH as propertiesRoute } from '@/app/api/spaces/[slug]/pages/[id]/properties/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { issueKey } from '@/lib/auth/keys';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { ANONYMOUS_PRINCIPAL, createApiKeyPrincipal, createUserPrincipal, type Principal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import {
  createDatabaseView,
  deleteDatabaseView,
  getDatabase,
  moveDatabaseRow,
  updateDatabaseDefinition,
  updateDatabaseView,
  updatePageProperties,
} from '@/lib/docs/database';
import {
  applyView,
  boardGroupProperty,
  calendarDateProperty,
  rowPropertiesError,
  type DatabaseDefinition,
} from '@/lib/docs/database-schema';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import * as docs from '@/lib/docs/service';
import { createSpace } from '@/lib/spaces/service';

const user = (id: string, role: 'owner' | 'member') => createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });
const owner = user('db-owner', 'owner');
const editor = user('db-editor', 'member');
const viewer = user('db-viewer', 'member');

const key = (
  id: string,
  scopes: Array<'read' | 'write'>,
  options: { writeMode?: 'direct' | 'propose'; pathPrefixes?: string[]; spaceIds?: string[] } = {},
) =>
  createApiKeyPrincipal({
    keyId: id,
    keyName: id,
    userId: owner.userId,
    userRole: 'owner',
    scopes,
    pathPrefixes: options.pathPrefixes ?? [''],
    spaceIds: options.spaceIds ?? [DEFAULT_SPACE_ID],
    writeMode: options.writeMode ?? 'direct',
  });

const PROPERTIES = [
  { key: 'status', name: '状态', type: 'select', options: ['未开始', '进行中', '完成'] },
  { key: 'tags', name: '标签', type: 'multi_select', options: ['前端', '后端'] },
  { key: 'due', name: '截止', type: 'date' },
  { key: 'points', name: '点数', type: 'number' },
  { key: 'done', name: '完成', type: 'checkbox' },
  { key: 'link', name: '链接', type: 'url' },
  { key: 'note', name: '备注', type: 'text' },
];

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
let db: AppDb;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

beforeEach(async () => {
  db = await resetDbForTests({ dataDir: 'memory://' });
  for (const item of [owner, editor, viewer]) {
    await db.insert(schema.user).values({ id: item.userId, name: item.name, email: item.email, emailVerified: true, role: item.role });
  }
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
  ]);
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

async function makeDatabase(space = 'main') {
  const page = await docs.createDoc(owner, { space, path: 'tasks.mdx', title: '任务', content: '任务列表\n' });
  const defined = await updateDatabaseDefinition(owner, space, page.docId, { properties: PROPERTIES, expectedVersion: page.version });
  return { ...page, version: defined.version };
}

const row = (parentId: string, slug: string, properties: Record<string, unknown> = {}, space = 'main') =>
  docs.createDoc(owner, {
    space,
    path: `tasks/${slug}.mdx`,
    parentId,
    content: `---\ntitle: ${slug}\n${Object.keys(properties).length ? `properties: ${JSON.stringify(properties)}\n` : ''}---\n\n${slug}\n`,
  });

async function restrict(documentId: string, grants: Array<{ subjectType: 'user'; subjectId: string; role: 'viewer' | 'editor' }> = []) {
  const [page] = await db.select().from(schema.documents).where(eq(schema.documents.id, documentId));
  await updatePageAccess(db, owner, { id: DEFAULT_SPACE_ID, visibility: 'public', allowMcpWrite: true }, 'owner', page, {
    accessMode: 'restricted',
    grants,
  });
}

describe('database definitions and row values', () => {
  it('stores definitions in the page frontmatter with a revision', async () => {
    const database = await makeDatabase();
    const read = await docs.readDoc(owner, 'tasks.mdx', 'main');
    expect(read.content).toContain('database:');
    expect(read.content).toContain('key: status');
    const revisions = await db.select().from(schema.revisions).where(eq(schema.revisions.documentId, database.docId));
    expect(revisions.map((item) => item.summary)).toContain('更新数据库属性');
    const result = await getDatabase(viewer, 'main', database.docId);
    expect(result.database.properties.map((property) => property.key)).toEqual(PROPERTIES.map((property) => property.key));
    expect(result.database.canEdit).toBe(false);
    expect(result.rows).toEqual([]);

    // The table's "new row" sends only a title and the parent.
    const blank = await docs.createDoc(editor, { space: 'main', parentId: database.docId, title: '空白行', content: '' });
    expect((await getDatabase(viewer, 'main', database.docId)).rows).toMatchObject([{ docId: blank.docId, title: '空白行', properties: {} }]);
  });

  it('rejects broken definitions', async () => {
    const page = await docs.createDoc(owner, { space: 'main', path: 'bad.mdx', title: 'Bad', content: 'x\n' });
    for (const properties of [
      [{ key: 'Status', name: 'S', type: 'text' }],
      [{ key: 'title', name: 'T', type: 'text' }],
      [{ key: 'a', name: 'A', type: 'text', options: ['x'] }],
      [{ key: 'a', name: 'A', type: 'text' }, { key: 'a', name: 'B', type: 'number' }],
      [{ key: 'a', name: 'A', type: 'relation' }],
      [{ key: 'a', name: 'A', type: 'select', options: ['x', 'x'] }],
    ]) {
      await expect(updateDatabaseDefinition(owner, 'main', page.docId, { properties, expectedVersion: page.version })).rejects.toMatchObject({
        code: 'bad_request',
      });
    }
    await expect(
      docs.replaceDoc(owner, {
        space: 'main',
        path: 'bad.mdx',
        expectedVersion: page.version,
        content: '---\ntitle: Bad\ndatabase:\n  properties:\n    - key: 1x\n      name: x\n      type: text\n---\n\nx\n',
      }),
    ).rejects.toMatchObject({ code: 'invalid_content' });
    await expect(
      docs.replaceDoc(owner, {
        space: 'main',
        path: 'bad.mdx',
        expectedVersion: page.version,
        content: '---\ntitle: Bad\nproperties:\n  nested:\n    a: 1\n---\n\nx\n',
      }),
    ).rejects.toMatchObject({ code: 'invalid_content' });
  });

  it('checks values on every write path and only checks what changed', async () => {
    const database = await makeDatabase();
    const first = await row(database.docId, 'a', { status: '进行中' });

    await expect(row(database.docId, 'bad-create', { status: '不存在' })).rejects.toMatchObject({ code: 'invalid_content' });
    await expect(
      updatePageProperties(editor, 'main', first.docId, { set: { points: 'three' }, expectedVersion: first.version }),
    ).rejects.toMatchObject({ code: 'invalid_content' });
    await expect(
      updatePageProperties(editor, 'main', first.docId, { set: { unknown: 'x' }, expectedVersion: first.version }),
    ).rejects.toMatchObject({ code: 'invalid_content' });
    for (const set of [{ due: '2027-02-30' }, { link: 'javascript:alert(1)' }, { tags: ['前端', '其他'] }, { done: 'yes' }]) {
      await expect(updatePageProperties(editor, 'main', first.docId, { set, expectedVersion: first.version })).rejects.toMatchObject({
        code: 'invalid_content',
      });
    }
    await expect(
      docs.replaceDoc(key('db-mcp-writer', ['read', 'write']), {
        space: 'main',
        path: first.path,
        expectedVersion: first.version,
        content: '---\ntitle: a\nproperties:\n  points: many\n---\n\na\n',
        viaMcp: true,
      }),
    ).rejects.toMatchObject({ code: 'invalid_content' });
    await expect(
      docs.batchWriteDocs(key('db-batch', ['read', 'write']), {
        operations: [
          {
            action: 'replace_doc',
            space: 'main',
            path: first.path,
            expectedVersion: first.version,
            content: '---\ntitle: a\nproperties:\n  status: 不存在\n---\n\na\n',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'invalid_content' });

    const written = await updatePageProperties(editor, 'main', first.docId, {
      set: { points: 3, tags: ['前端'], due: '2027-01-15', done: true, link: 'https://example.com/a', note: '第一行\n第二行' },
      expectedVersion: first.version,
    });
    const source = (await docs.readDoc(owner, first.path, 'main')).content;
    expect(source).toContain('status: 进行中');
    expect(source).toContain('points: 3');

    // Removing an option leaves old values readable and does not block unrelated edits.
    const current = await docs.readDoc(owner, 'tasks.mdx', 'main');
    await updateDatabaseDefinition(owner, 'main', database.docId, {
      properties: PROPERTIES.map((property) => (property.key === 'status' ? { ...property, options: ['未开始', '完成'] } : property)),
      expectedVersion: current.version,
    });
    const listed = await getDatabase(viewer, 'main', database.docId);
    expect(listed.rows[0]).toMatchObject({ invalid: { status: '进行中' }, properties: { points: 3, done: true } });
    const again = await updatePageProperties(editor, 'main', first.docId, { set: { points: 5 }, expectedVersion: written.version });
    expect(again.version).toBe(written.version + 1);
    await expect(
      updatePageProperties(editor, 'main', first.docId, { set: { note: 'stale' }, expectedVersion: written.version }),
    ).rejects.toMatchObject({ code: 'version_conflict' });
    const cleared = await updatePageProperties(editor, 'main', first.docId, { set: { status: null, tags: [] }, expectedVersion: again.version });
    expect((await docs.readDoc(owner, first.path, 'main')).content).not.toContain('status:');
    expect(cleared.version).toBe(again.version + 1);
  });

  it('folds consecutive property edits by one person into one revision', async () => {
    const database = await makeDatabase();
    const first = await row(database.docId, 'a');
    const one = await updatePageProperties(editor, 'main', first.docId, { set: { points: 1 }, expectedVersion: first.version });
    const two = await updatePageProperties(editor, 'main', first.docId, { set: { points: 2 }, expectedVersion: one.version });
    await updatePageProperties(editor, 'main', first.docId, { title: 'a 改名', expectedVersion: two.version });
    const revisions = await db
      .select({ version: schema.revisions.version, summary: schema.revisions.summary })
      .from(schema.revisions)
      .where(eq(schema.revisions.documentId, first.docId));
    expect(revisions.map((item) => item.summary).sort()).toEqual(['新建页面', '更新属性'].sort());
    expect(revisions.find((item) => item.summary === '更新属性')?.version).toBe(two.version + 1);
    const other = await updatePageProperties(owner, 'main', first.docId, { set: { points: 9 }, expectedVersion: two.version + 1 });
    const after = await db.select().from(schema.revisions).where(eq(schema.revisions.documentId, first.docId));
    expect(after).toHaveLength(3);
    expect(other.version).toBe(two.version + 2);
  });

  it('is not available on pages outside a database or to readers', async () => {
    const database = await makeDatabase();
    const first = await row(database.docId, 'a');
    const plain = await docs.createDoc(owner, { space: 'main', path: 'plain.mdx', title: 'Plain', content: 'x\n' });
    await expect(getDatabase(owner, 'main', plain.docId)).rejects.toMatchObject({ code: 'bad_request' });
    await expect(updatePageProperties(owner, 'main', plain.docId, { set: { points: 1 }, expectedVersion: plain.version })).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(updatePageProperties(viewer, 'main', first.docId, { set: { points: 1 }, expectedVersion: first.version })).rejects.toMatchObject({
      code: expect.stringMatching(/forbidden|not_found/),
    });
    await expect(updateDatabaseDefinition(viewer, 'main', database.docId, { properties: [], expectedVersion: database.version })).rejects.toMatchObject({
      code: expect.stringMatching(/forbidden|not_found/),
    });
    const proposed = await updatePageProperties(key('db-propose', ['read', 'write'], { writeMode: 'propose' }), 'main', first.docId, {
      set: { points: 4 },
      expectedVersion: first.version,
    });
    expect(proposed).toMatchObject({ proposed: true, status: 'pending' });
    expect((await docs.readDoc(owner, first.path, 'main')).version).toBe(first.version);
  });
});

describe('database queries', () => {
  it('filters and sorts readable rows', async () => {
    const database = await makeDatabase();
    await row(database.docId, 'a', { status: '完成', points: 3, tags: ['前端'], due: '2027-01-20' });
    await row(database.docId, 'b', { status: '进行中', points: 8, tags: ['后端', '前端'], done: true });
    await row(database.docId, 'c', { points: 1 });
    const titles = async (config: unknown) => (await getDatabase(viewer, 'main', database.docId, { config })).rows.map((item) => item.title);

    expect(await titles({ sort: [{ property: 'points', direction: 'desc' }] })).toEqual(['b', 'a', 'c']);
    expect(await titles({ sort: [{ property: 'due', direction: 'asc' }] })).toEqual(['a', 'b', 'c']);
    expect(await titles({ filters: [{ property: 'tags', op: 'contains', value: '前端' }] })).toEqual(['a', 'b']);
    expect(await titles({ filters: [{ property: 'status', op: 'empty' }] })).toEqual(['c']);
    expect(await titles({ filters: [{ property: 'points', op: 'gt', value: 2 }] })).toEqual(['a', 'b']);
    expect(await titles({ filters: [{ property: 'done', op: 'eq', value: false }] })).toEqual(['a', 'c']);
    expect(await titles({ filters: [{ property: 'title', op: 'contains', value: 'B' }] })).toEqual(['b']);
    await expect(getDatabase(viewer, 'main', database.docId, { config: { filters: [{ property: 'x', op: 'like' }] } })).rejects.toMatchObject({
      code: 'bad_request',
    });
  });

  it('keeps unreadable rows out of rows, filters and counts', async () => {
    const database = await makeDatabase();
    await row(database.docId, 'open', { status: '完成' });
    await row(database.docId, 'other', { status: '未开始' });
    const secret = await row(database.docId, 'secret', { status: '完成' });
    const shared = await row(database.docId, 'shared', { status: '完成' });
    await restrict(secret.docId);
    await restrict(shared.docId, [{ subjectType: 'user', subjectId: viewer.userId, role: 'viewer' }]);
    await docs.deleteDoc(owner, { space: 'main', path: (await row(database.docId, 'trashed')).path });

    const config = { filters: [{ property: 'status', op: 'eq', value: '完成' }] };
    const forOwner = await getDatabase(owner, 'main', database.docId, { config });
    expect(forOwner.rows.map((item) => item.title).sort()).toEqual(['open', 'secret', 'shared']);
    const forEditor = await getDatabase(editor, 'main', database.docId, { config });
    expect(forEditor.rows.map((item) => item.title)).toEqual(['open']);
    expect(forEditor.total).toBe(1);
    const forViewer = await getDatabase(viewer, 'main', database.docId, { config });
    expect(forViewer.rows.map((item) => item.title).sort()).toEqual(['open', 'shared']);
    expect(forViewer.total).toBe(2);
    expect(forViewer.rows.every((item) => item.canEdit === false)).toBe(true);
    expect(JSON.stringify(forViewer)).not.toContain(secret.docId);

    const anonymous = await getDatabase(ANONYMOUS_PRINCIPAL, 'main', database.docId);
    expect(anonymous.rows.map((item) => item.title)).toEqual(['open', 'other']);

    const narrowKey = key('db-narrow', ['read'], { pathPrefixes: [`space:${DEFAULT_SPACE_ID}:tasks.mdx`, `space:${DEFAULT_SPACE_ID}:tasks/other.mdx`] });
    const forKey = await getDatabase(narrowKey, 'main', database.docId);
    expect(forKey.rows.map((item) => item.title)).toEqual(['other']);
    expect(forKey.total).toBe(1);
    expect((await getDatabase(narrowKey, 'main', database.docId, { config })).total).toBe(0);
    const wideKey = key('db-wide', ['read'], { pathPrefixes: [`space:${DEFAULT_SPACE_ID}:tasks`] });
    expect((await getDatabase(wideKey, 'main', database.docId)).rows.map((item) => item.title)).toEqual(['open', 'other']);
    const otherSpaceKey = key('db-prefix-outside', ['read'], { pathPrefixes: [`space:${DEFAULT_SPACE_ID}:guides`] });
    await expect(getDatabase(otherSpaceKey, 'main', database.docId)).rejects.toMatchObject({ code: 'not_found' });

    await restrict(database.docId, [{ subjectType: 'user', subjectId: editor.userId, role: 'editor' }]);
    await expect(getDatabase(viewer, 'main', database.docId)).rejects.toMatchObject({ code: 'not_found' });
    expect((await getDatabase(editor, 'main', database.docId)).rows.map((item) => item.title)).toEqual(['open', 'other']);
  });

  it('keeps spaces apart', async () => {
    const database = await makeDatabase();
    await row(database.docId, 'a');
    await createSpace(owner, { slug: 'team', name: 'Team', visibility: 'private' });
    const teamDatabase = await makeDatabase('team');
    const view = await createDatabaseView(owner, 'team', teamDatabase.docId, { name: 'Team view' });

    await expect(getDatabase(owner, 'team', database.docId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(getDatabase(owner, 'main', teamDatabase.docId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(getDatabase(owner, 'main', database.docId, { viewId: view.id })).rejects.toMatchObject({ code: 'not_found' });
    await expect(updateDatabaseView(owner, 'main', database.docId, view.id, { name: 'x', expectedVersion: 1 })).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(deleteDatabaseView(owner, 'main', database.docId, view.id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(getDatabase(viewer, 'team', teamDatabase.docId)).rejects.toMatchObject({ code: expect.stringMatching(/not_found|forbidden/) });
    await expect(getDatabase(key('db-main-only', ['read']), 'team', teamDatabase.docId)).rejects.toMatchObject({
      code: expect.stringMatching(/not_found|forbidden/),
    });
  });
});

describe('database views', () => {
  it('saves views for editors only', async () => {
    const database = await makeDatabase();
    await row(database.docId, 'a', { points: 2 });
    await row(database.docId, 'b', { points: 5 });

    await expect(createDatabaseView(viewer, 'main', database.docId, { name: '只读' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      createDatabaseView(key('db-view-propose', ['read', 'write'], { writeMode: 'propose' }), 'main', database.docId, { name: 'x' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(createDatabaseView(editor, 'main', database.docId, { name: '' })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(createDatabaseView(editor, 'main', database.docId, { name: 'x', type: 'gantt' })).rejects.toMatchObject({ code: 'bad_request' });

    const view = await createDatabaseView(editor, 'main', database.docId, {
      name: '点数高到低',
      config: { columns: ['title', 'points'], sort: [{ property: 'points', direction: 'desc' }] },
    });
    expect(view).toMatchObject({ type: 'table', position: 0, version: 1 });
    const second = await createDatabaseView(editor, 'main', database.docId, { name: '全部' });
    expect(second.position).toBe(1);

    const shown = await getDatabase(viewer, 'main', database.docId);
    expect(shown.viewId).toBe(view.id);
    expect(shown.rows.map((item) => item.title)).toEqual(['b', 'a']);
    expect(shown.views.map((item) => item.name)).toEqual(['点数高到低', '全部']);

    await expect(updateDatabaseView(viewer, 'main', database.docId, view.id, { name: 'x', expectedVersion: 1 })).rejects.toMatchObject({
      code: 'forbidden',
    });
    const renamed = await updateDatabaseView(editor, 'main', database.docId, view.id, { name: '改名', expectedVersion: 1 });
    expect(renamed).toMatchObject({ name: '改名', version: 2, config: { columns: ['title', 'points'] } });
    await expect(updateDatabaseView(owner, 'main', database.docId, view.id, { name: '旧', expectedVersion: 1 })).rejects.toMatchObject({
      code: 'version_conflict',
    });
    await expect(deleteDatabaseView(viewer, 'main', database.docId, view.id)).rejects.toMatchObject({ code: 'forbidden' });
    await deleteDatabaseView(editor, 'main', database.docId, view.id);
    expect((await getDatabase(viewer, 'main', database.docId)).views.map((item) => item.id)).toEqual([second.id]);
  });

  it('hides views with their page and drops them with it', async () => {
    const database = await makeDatabase();
    await createDatabaseView(owner, 'main', database.docId, { name: 'v' });
    const current = await docs.readDoc(owner, 'tasks.mdx', 'main');
    await docs.deleteDoc(owner, { space: 'main', path: 'tasks.mdx', expectedVersion: current.version });
    await expect(getDatabase(owner, 'main', database.docId)).rejects.toMatchObject({ code: 'not_found' });
    await db.delete(schema.documents).where(eq(schema.documents.id, database.docId));
    const left = await db.select().from(schema.databaseViews).where(and(eq(schema.databaseViews.documentId, database.docId)));
    expect(left).toEqual([]);
  });
});

describe('database boards', () => {
  async function makeBoard() {
    const database = await makeDatabase();
    const a = await row(database.docId, 'a', { status: '未开始' });
    const b = await row(database.docId, 'b', { status: '未开始' });
    const c = await row(database.docId, 'c', { status: '未开始' });
    const secret = await row(database.docId, 'secret', { status: '未开始' });
    await restrict(secret.docId);
    const board = await createDatabaseView(editor, 'main', database.docId, { name: '看板', type: 'board', config: { groupBy: 'status' } });
    return { database, a, b, c, secret, board };
  }
  const titles = async (principal: Principal, databaseId: string, viewId: string, config?: unknown) =>
    (await getDatabase(principal, 'main', databaseId, { viewId, config })).rows.map((item) => item.title);

  it('saves board views and picks the column property', async () => {
    const { database, board } = await makeBoard();
    expect(board).toMatchObject({ type: 'board', config: { groupBy: 'status' } });
    await expect(
      createDatabaseView(editor, 'main', database.docId, { name: 'x', type: 'board', config: { groupBy: 3 } }),
    ).rejects.toMatchObject({ code: 'bad_request' });
    const definition = { properties: PROPERTIES } as DatabaseDefinition;
    expect(boardGroupProperty(definition, {})?.key).toBe('status');
    expect(boardGroupProperty(definition, { groupBy: 'note' })?.key).toBe('status');
    expect(boardGroupProperty({ properties: [] }, {})).toBeNull();
  });

  it('keeps a manual card order per view for editors, over readable rows only', async () => {
    const { database, a, b, c, secret, board } = await makeBoard();
    expect(await titles(viewer, database.docId, board.id)).toEqual(['a', 'b', 'c']);

    expect(await moveDatabaseRow(editor, 'main', database.docId, board.id, { docId: c.docId, order: [c.docId, a.docId, b.docId] })).toEqual({
      moved: c.docId,
      updated: 3,
    });
    expect(await titles(viewer, database.docId, board.id)).toEqual(['c', 'a', 'b']);
    expect(await titles(owner, database.docId, board.id)).toEqual(['c', 'a', 'b', 'secret']);
    expect(await moveDatabaseRow(editor, 'main', database.docId, board.id, { docId: a.docId, order: [c.docId, b.docId, a.docId] })).toMatchObject({
      updated: 1,
    });
    expect(await titles(viewer, database.docId, board.id)).toEqual(['c', 'b', 'a']);
    expect(await titles(viewer, database.docId, board.id, { sort: [{ property: 'title', direction: 'asc' }] })).toEqual(['a', 'b', 'c']);

    const move = (principal: Principal, input: { docId: unknown; order: unknown }, viewId = board.id) =>
      moveDatabaseRow(principal, 'main', database.docId, viewId, input);
    await expect(move(editor, { docId: a.docId, order: [secret.docId, a.docId] })).rejects.toMatchObject({ code: 'not_found' });
    await expect(move(editor, { docId: a.docId, order: ['doc_missing', a.docId] })).rejects.toMatchObject({ code: 'not_found' });
    await expect(move(editor, { docId: a.docId, order: [b.docId] })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(move(editor, { docId: a.docId, order: [a.docId, a.docId] })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(move(editor, { docId: a.docId, order: 'a' })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(move(viewer, { docId: a.docId, order: [a.docId] })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      move(key('db-board-propose', ['read', 'write'], { writeMode: 'propose' }), { docId: a.docId, order: [a.docId] }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    const table = await createDatabaseView(editor, 'main', database.docId, { name: '表格' });
    await expect(move(editor, { docId: a.docId, order: [a.docId] }, table.id)).rejects.toMatchObject({ code: 'bad_request' });

    await deleteDatabaseView(editor, 'main', database.docId, board.id);
    expect(await db.select().from(schema.databaseViewPositions).where(eq(schema.databaseViewPositions.viewId, board.id))).toEqual([]);
  });

  it('does not reorder boards across spaces', async () => {
    const { a, board } = await makeBoard();
    await createSpace(owner, { slug: 'team', name: 'Team', visibility: 'private' });
    const teamDatabase = await makeDatabase('team');
    await expect(
      moveDatabaseRow(owner, 'team', teamDatabase.docId, board.id, { docId: a.docId, order: [a.docId] }),
    ).rejects.toMatchObject({ code: 'not_found' });
    const teamBoard = await createDatabaseView(owner, 'team', teamDatabase.docId, { name: '看板', type: 'board' });
    await expect(
      moveDatabaseRow(owner, 'team', teamDatabase.docId, teamBoard.id, { docId: a.docId, order: [a.docId] }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('database shared rules', () => {
  it('saves calendar views and picks the date property', async () => {
    const database = await makeDatabase();
    await row(database.docId, 'open', { due: '2027-01-15' });
    const secret = await row(database.docId, 'secret', { due: '2027-01-15' });
    await restrict(secret.docId);
    const calendar = await createDatabaseView(editor, 'main', database.docId, { name: '日历', type: 'calendar', config: { dateProperty: 'due' } });
    expect(calendar).toMatchObject({ type: 'calendar', config: { dateProperty: 'due' } });
    const shown = await getDatabase(viewer, 'main', database.docId, { viewId: calendar.id });
    expect(shown.rows.map((item) => [item.title, item.properties.due])).toEqual([['open', '2027-01-15']]);
    expect(shown.total).toBe(1);
    await expect(
      createDatabaseView(editor, 'main', database.docId, { name: 'x', type: 'calendar', config: { dateProperty: ['due'] } }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    const definition = { properties: PROPERTIES } as DatabaseDefinition;
    expect(calendarDateProperty(definition, {})?.key).toBe('due');
    expect(calendarDateProperty(definition, { dateProperty: 'status' })?.key).toBe('due');
    expect(calendarDateProperty({ properties: [] }, {})).toBeNull();
  });

  const definition = { properties: PROPERTIES } as DatabaseDefinition;

  it('checks only changed values', () => {
    expect(rowPropertiesError(definition, { status: '旧值' }, { status: '旧值', points: 2 })).toBeNull();
    expect(rowPropertiesError(definition, {}, { status: '旧值' })).toMatch(/status/);
    expect(rowPropertiesError(definition, { gone: 1 }, {})).toBeNull();
  });

  it('puts empty values last in both directions', () => {
    const rows = [
      { id: '1', title: 'x', updatedAt: '', properties: {} },
      { id: '2', title: 'y', updatedAt: '', properties: { points: 1 } },
      { id: '3', title: 'z', updatedAt: '', properties: { points: 2 } },
    ];
    expect(applyView(definition, [...rows], { sort: [{ property: 'points', direction: 'asc' }] }).map((item) => item.id)).toEqual(['2', '3', '1']);
    expect(applyView(definition, [...rows], { sort: [{ property: 'points', direction: 'desc' }] }).map((item) => item.id)).toEqual(['3', '2', '1']);
  });
});

describe('database routes', () => {
  const ORIGIN = 'http://127.0.0.1:3000';
  const SETUP_TOKEN = 'database-views-routes-setup-token-25';
  const ENV_KEYS = ['BETTER_AUTH_SECRET', 'NEXTSTIAN_SETUP_TOKEN'] as const;
  const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

  const request = (urlPath: string, options: { method?: string; body?: unknown; cookie?: string; bearer?: string } = {}) => {
    const headers = new Headers({ host: new URL(ORIGIN).host });
    if (options.cookie) headers.set('cookie', options.cookie);
    if (options.bearer) headers.set('authorization', `Bearer ${options.bearer}`);
    if (options.body !== undefined) headers.set('content-type', 'application/json');
    return new Request(`${ORIGIN}${urlPath}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  };
  const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });

  beforeEach(async () => {
    for (const name of ENV_KEYS) savedEnv[name] = process.env[name];
    process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-nextstian-database-views-123';
    process.env.NEXTSTIAN_SETUP_TOKEN = SETUP_TOKEN;
    resetAuthCache();
    resetRateLimitsForTests();
    db = await resetDbForTests({ dataDir: 'memory://' });
  });

  afterEach(() => {
    for (const name of ENV_KEYS) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
  });

  it('serves reads, definitions, values and views with the caller principal', async () => {
    const setup = await postSetupRoute(
      request('/api/auth/setup', {
        method: 'POST',
        body: { setupToken: SETUP_TOKEN, email: 'route-owner@example.com', name: 'Owner', password: 'OwnerPassword123!' },
      }),
    );
    expect(setup.status).toBe(201);
    const { user: created } = await setup.json();
    const cookie = setup.headers.getSetCookie().map((item) => item.split(';')[0]).join('; ');
    const principal = createUserPrincipal({ ...created, role: 'owner' });
    const page = await docs.createDoc(principal, { space: 'main', path: 'tasks.mdx', title: 'Tasks', content: 'x\n' });
    const id = page.docId;

    expect((await defineRoute(request(`/api/spaces/main/databases/${id}`, { method: 'PUT', body: { properties: [], expectedVersion: page.version } }), params({ slug: 'main', id }))).status).toBe(401);
    const defined = await defineRoute(
      request(`/api/spaces/main/databases/${id}`, { method: 'PUT', cookie, body: { properties: PROPERTIES, expectedVersion: page.version } }),
      params({ slug: 'main', id }),
    );
    expect(defined.status).toBe(200);
    const rowPage = await row(id, 'a');

    const changed = await propertiesRoute(
      request(`/api/spaces/main/pages/${rowPage.docId}/properties`, { method: 'PATCH', cookie, body: { set: { points: 7 }, expectedVersion: rowPage.version } }),
      params({ slug: 'main', id: rowPage.docId }),
    );
    expect(changed.status).toBe(200);
    const invalid = await propertiesRoute(
      request(`/api/spaces/main/pages/${rowPage.docId}/properties`, { method: 'PATCH', cookie, body: { set: { points: 'x' }, expectedVersion: (await changed.json()).version } }),
      params({ slug: 'main', id: rowPage.docId }),
    );
    expect(invalid.status).toBe(422);

    const createdView = await createViewRoute(
      request(`/api/spaces/main/databases/${id}/views`, { method: 'POST', cookie, body: { name: '表格' } }),
      params({ slug: 'main', id }),
    );
    expect(createdView.status).toBe(201);
    const view = await createdView.json();

    const readKey = await issueKey(principal, { name: 'Reader', scopes: ['read'], pathPrefixes: ['*'], spaceSlugs: ['main'] });
    const read = await databaseRoute(request(`/api/spaces/main/databases/${id}?view=${view.id}`, { bearer: readKey.token }), params({ slug: 'main', id }));
    expect(read.status).toBe(200);
    expect(read.headers.get('cache-control')).toBe('private, no-store');
    expect(await read.json()).toMatchObject({ viewId: view.id, total: 1, rows: [{ title: 'a', properties: { points: 7 } }] });
    const queried = await queryRoute(
      request(`/api/spaces/main/databases/${id}`, { method: 'POST', bearer: readKey.token, body: { config: { filters: [{ property: 'points', op: 'lt', value: 5 }] } } }),
      params({ slug: 'main', id }),
    );
    expect((await queried.json()).total).toBe(0);
    const byReader = await patchViewRoute(
      request(`/api/spaces/main/databases/${id}/views/${view.id}`, { method: 'PATCH', bearer: readKey.token, body: { name: 'x', expectedVersion: 1 } }),
      params({ slug: 'main', id, viewId: view.id }),
    );
    expect(byReader.status).toBe(403);
    const boardView = await (
      await createViewRoute(
        request(`/api/spaces/main/databases/${id}/views`, { method: 'POST', cookie, body: { name: '看板', type: 'board' } }),
        params({ slug: 'main', id }),
      )
    ).json();
    expect(boardView.type).toBe('board');
    const orderPath = `/api/spaces/main/databases/${id}/views/${boardView.id}/order`;
    const orderBody = { docId: rowPage.docId, order: [rowPage.docId] };
    const ordered = await orderRoute(request(orderPath, { method: 'PUT', cookie, body: orderBody }), params({ slug: 'main', id, viewId: boardView.id }));
    expect(ordered.status).toBe(200);
    const orderedByReader = await orderRoute(
      request(orderPath, { method: 'PUT', bearer: readKey.token, body: orderBody }),
      params({ slug: 'main', id, viewId: boardView.id }),
    );
    expect(orderedByReader.status).toBe(403);
    const renamed = await patchViewRoute(
      request(`/api/spaces/main/databases/${id}/views/${view.id}`, { method: 'PATCH', cookie, body: { name: '改名', expectedVersion: 1 } }),
      params({ slug: 'main', id, viewId: view.id }),
    );
    expect((await renamed.json()).name).toBe('改名');
    const removed = await deleteViewRoute(
      request(`/api/spaces/main/databases/${id}/views/${view.id}`, { method: 'DELETE', cookie }),
      params({ slug: 'main', id, viewId: view.id }),
    );
    expect(removed.status).toBe(200);
    const missing = await databaseRoute(request(`/api/spaces/main/databases/${id}?view=${view.id}`, { cookie }), params({ slug: 'main', id }));
    expect(missing.status).toBe(404);
  });
});
