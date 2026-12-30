import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiKeyPrincipal, createUserPrincipal, type Principal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import * as docs from '@/lib/docs/service';

const user = (id: string, role: 'owner' | 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });
const owner = user('folder-owner', 'owner');
const viewer = user('folder-viewer', 'member');
const readers: Principal[] = [
  viewer,
  createApiKeyPrincipal({
    keyId: 'folder-key',
    keyName: 'folder-key',
    userId: viewer.userId,
    userRole: 'member',
    scopes: ['read'],
    pathPrefixes: [''],
    spaceIds: [DEFAULT_SPACE_ID],
  }),
];

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
let db: AppDb;

beforeAll(async () => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  db = await resetDbForTests({ dataDir: 'memory://' });
  for (const item of [owner, viewer]) {
    await db
      .insert(schema.user)
      .values({ id: item.userId, name: item.name, email: item.email, emailVerified: true, role: item.role });
  }
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
  ]);
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

const tree = (principal: Principal, folder: string) =>
  docs.getTree(principal, folder, 'main').then(
    (nodes) => ({ nodes }),
    (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message }),
  );

describe('tree of a folder with saved ordering', () => {
  it('answers like a missing folder while its pages are hidden, and after they are deleted', async () => {
    const parent = await docs.createDoc(owner, { space: 'main', path: 'closed.mdx', title: 'Parent', content: 'parent' });
    const child = await docs.createDoc(owner, {
      space: 'main',
      path: 'closed/child.mdx',
      parentId: parent.docId,
      title: 'Child',
      content: 'child',
    });
    await docs.reorderTree(owner, { space: 'main', folder: 'closed', pages: ['child', '...'] });
    const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, parent.docId));
    await updatePageAccess(db, owner, { id: DEFAULT_SPACE_ID, visibility: 'public', allowMcpWrite: true }, 'owner', row, {
      accessMode: 'restricted',
      grants: [],
    });

    expect(await tree(owner, 'closed')).toMatchObject({ nodes: [{ path: 'closed/child.mdx' }] });
    for (const reader of readers) {
      expect(await tree(reader, 'closed')).toEqual(await tree(reader, 'missing'));
    }

    await docs.deleteDoc(owner, { space: 'main', path: child.path, expectedVersion: child.version });
    for (const reader of readers) {
      expect(await tree(reader, 'closed')).toEqual(await tree(reader, 'missing'));
    }
  });
});
