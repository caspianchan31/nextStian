import { eq } from 'drizzle-orm';
import { strToU8, zipSync } from 'fflate';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiKeyPrincipal, createUserPrincipal, type Principal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { updateDatabaseDefinition } from '@/lib/docs/database';
import { importFromZip } from '@/lib/docs/import-export';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import * as docs from '@/lib/docs/service';
import { approveProposal } from '@/lib/proposals/service';

const user = (id: string, role: 'owner' | 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });
const owner = user('dir-owner', 'owner');
const editor = user('dir-editor', 'member');
const granted = user('dir-granted', 'member');
const viewer = user('dir-viewer', 'member');

const key = (id: string, userId: string, writeMode: 'direct' | 'propose') =>
  createApiKeyPrincipal({
    keyId: id,
    keyName: id,
    userId,
    userRole: userId === owner.userId ? 'owner' : 'member',
    scopes: ['read', 'write'],
    pathPrefixes: [''],
    spaceIds: [DEFAULT_SPACE_ID],
    writeMode,
  });
const grantedKey = key('dir-granted-key', granted.userId, 'direct');

const page = (slug: string, extra = '') => `---\ntitle: ${slug}\n${extra}---\n\n${slug}\n`;

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
let db: AppDb;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

beforeEach(async () => {
  db = await resetDbForTests({ dataDir: 'memory://' });
  for (const item of [owner, editor, granted, viewer]) {
    await db
      .insert(schema.user)
      .values({ id: item.userId, name: item.name, email: item.email, emailVerified: true, role: item.role });
  }
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: granted.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
  ]);
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

async function parentsByPath(): Promise<Record<string, string | null>> {
  const rows = await db
    .select({ id: schema.documents.id, path: schema.documents.path, parentId: schema.documents.parentId })
    .from(schema.documents)
    .where(eq(schema.documents.spaceId, DEFAULT_SPACE_ID));
  const pathById = new Map(rows.map((row) => [row.id, row.path]));
  return Object.fromEntries(rows.map((row) => [row.path, row.parentId ? pathById.get(row.parentId) ?? row.parentId : null]));
}

async function restrictedParent(path = 'secret.mdx') {
  const created = await docs.createDoc(owner, { space: 'main', path, title: 'Secret', content: 'secret' });
  const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, created.docId));
  await updatePageAccess(db, owner, { id: DEFAULT_SPACE_ID, visibility: 'public', allowMcpWrite: true }, 'owner', row, {
    accessMode: 'restricted',
    grants: [
      { subjectType: 'user', subjectId: granted.userId, role: 'editor' },
      { subjectType: grantedKey.pagePermissionSubject.type, subjectId: grantedKey.pagePermissionSubject.id, role: 'editor' },
    ],
  });
  return created;
}

const readable = (principal: Principal, path: string) =>
  docs.readDoc(principal, path, 'main').then(
    () => true,
    (error) => {
      if (error?.code === 'not_found') return false;
      throw error;
    },
  );

async function propose(paths: string[]): Promise<Record<string, string>> {
  const result = await docs.batchWriteDocs(key('dir-propose', owner.userId, 'propose'), {
    space: 'main',
    atomic: true,
    operations: paths.map((path) => ({ action: 'create', path, content: page(path) })),
  });
  if (result.mode !== 'propose') throw new Error('expected proposals');
  return Object.fromEntries(result.results.map((item) => [item.path, item.proposalId]));
}

describe('proposals', () => {
  it('attaches an approved new page to its existing directory page', async () => {
    await docs.createDoc(owner, { space: 'main', path: 'guides.mdx', title: 'Guides', content: 'g' });
    const proposed = await docs.createDoc(key('dir-propose', owner.userId, 'propose'), {
      space: 'main',
      path: 'guides/setup.mdx',
      title: 'Setup',
      content: 'steps',
    });
    if (!('proposalId' in proposed) || !proposed.proposalId) throw new Error('expected a proposal');
    await approveProposal(owner, proposed.proposalId);
    expect((await parentsByPath())['guides/setup.mdx']).toBe('guides.mdx');
  });

  it.each([
    ['parent first', ['team.mdx', 'team/a.mdx', 'team/b.mdx']],
    ['children first', ['team/a.mdx', 'team/b.mdx', 'team.mdx']],
  ])('links a parent and children proposed together, approved %s', async (_label, order) => {
    const ids = await propose(['team/a.mdx', 'team.mdx', 'team/b.mdx']);
    for (const path of order) await approveProposal(owner, ids[path]);
    expect(await parentsByPath()).toMatchObject({ 'team.mdx': null, 'team/a.mdx': 'team.mdx', 'team/b.mdx': 'team.mdx' });
  });

  it('leaves older unlinked pages alone when a parent is approved', async () => {
    const early = await propose(['later/old.mdx']);
    await approveProposal(owner, early['later/old.mdx']);
    const ids = await propose(['later.mdx']);
    await approveProposal(owner, ids['later.mdx']);
    expect((await parentsByPath())['later/old.mdx']).toBeNull();
  });

  it('only attaches under a restricted parent when the approver may edit it', async () => {
    await restrictedParent();
    const ids = await propose(['secret/by-editor.mdx', 'secret/by-granted.mdx']);
    await approveProposal(editor, ids['secret/by-editor.mdx']);
    await approveProposal(granted, ids['secret/by-granted.mdx']);

    expect(await parentsByPath()).toMatchObject({ 'secret/by-editor.mdx': null, 'secret/by-granted.mdx': 'secret.mdx' });
    expect(await readable(granted, 'secret/by-granted.mdx')).toBe(true);
    expect(await readable(viewer, 'secret/by-granted.mdx')).toBe(false);
    expect(await readable(editor, 'secret/by-granted.mdx')).toBe(false);
  });

  it('links a child approved by another reviewer once its parent is approved', async () => {
    const ids = await propose(['vault/a.mdx', 'vault.mdx']);
    await approveProposal(editor, ids['vault/a.mdx']);
    await approveProposal(owner, ids['vault.mdx']);
    const [vault] = await db.select().from(schema.documents).where(eq(schema.documents.path, 'vault.mdx'));
    expect((await parentsByPath())['vault/a.mdx']).toBe('vault.mdx');
    expect(vault.parentId).toBeNull();
  });
});

describe('batch_write', () => {
  it('links pages created together regardless of their order', async () => {
    await docs.batchWriteDocs(key('dir-direct', owner.userId, 'direct'), {
      space: 'main',
      atomic: true,
      operations: ['a/b/c.mdx', 'a/b.mdx', 'a.mdx', 'a/index.mdx'].map((path) => ({
        action: 'create_doc' as const,
        path,
        content: page(path),
      })),
    });
    expect(await parentsByPath()).toMatchObject({
      'a.mdx': null,
      'a/b.mdx': 'a.mdx',
      'a/b/c.mdx': 'a/b.mdx',
      'a/index.mdx': null,
    });
  });

  it('keeps restricted parents closed to keys that cannot edit them', async () => {
    await restrictedParent();
    const write = (principal: Principal, path: string) =>
      docs.batchWriteDocs(principal, {
        space: 'main',
        atomic: true,
        operations: [{ action: 'create', path, content: page(path) }],
      });
    await write(key('dir-editor-key', editor.userId, 'direct'), 'secret/from-editor.mdx');
    await write(grantedKey, 'secret/from-granted.mdx');

    expect(await parentsByPath()).toMatchObject({
      'secret/from-editor.mdx': null,
      'secret/from-granted.mdx': 'secret.mdx',
    });
    expect(await readable(viewer, 'secret/from-granted.mdx')).toBe(false);
  });

  it('checks database row properties for pages that land under a database', async () => {
    const tasks = await docs.createDoc(owner, { space: 'main', path: 'tasks.mdx', title: 'Tasks', content: 'rows' });
    await updateDatabaseDefinition(owner, 'main', tasks.docId, {
      properties: [{ key: 'points', name: 'Points', type: 'number' }],
      expectedVersion: tasks.version,
    });
    const direct = key('dir-direct', owner.userId, 'direct');
    await expect(
      docs.batchWriteDocs(direct, {
        space: 'main',
        atomic: true,
        operations: [{ action: 'create', path: 'tasks/bad.mdx', content: page('bad', 'properties:\n  points: many\n') }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_content' });
    await docs.batchWriteDocs(direct, {
      space: 'main',
      atomic: true,
      operations: [{ action: 'create', path: 'tasks/ok.mdx', content: page('ok', 'properties:\n  points: 3\n') }],
    });
    expect(await parentsByPath()).toMatchObject({ 'tasks/ok.mdx': 'tasks.mdx' });
    expect((await parentsByPath())['tasks/bad.mdx']).toBeUndefined();
  });
});

describe('import', () => {
  it('links imported pages to directory pages in the same archive or already in the space', async () => {
    await restrictedParent();
    const imported = await importFromZip(
      zipSync({
        'x/y.mdx': strToU8(page('y')),
        'x.mdx': strToU8(page('x')),
        'secret/inner.mdx': strToU8(page('inner')),
      }),
      { mode: 'merge', principal: owner },
    );
    expect(imported.errors).toEqual([]);
    const parents = await parentsByPath();
    expect(parents['x/y.mdx']).toBe('x.mdx');
    expect(parents['secret/inner.mdx']).toBe('secret.mdx');
    expect(await readable(viewer, 'secret/inner.mdx')).toBe(false);
  });
});
