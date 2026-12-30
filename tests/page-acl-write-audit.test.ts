import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  createApiKeyPrincipal,
  createUserPrincipal,
  type UserPrincipal,
} from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { DocsError } from '@/lib/errors';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import * as docs from '@/lib/docs/service';

const owner = createUserPrincipal({
  id: 'acl-write-owner',
  email: 'acl-write-owner@example.com',
  name: 'ACL write owner',
  role: 'owner',
});
const editor = createUserPrincipal({
  id: 'acl-write-editor',
  email: 'acl-write-editor@example.com',
  name: 'ACL write editor',
  role: 'member',
});
const manager = createUserPrincipal({
  id: 'acl-write-manager',
  email: 'acl-write-manager@example.com',
  name: 'ACL write manager',
  role: 'member',
});
const admin = createUserPrincipal({
  id: 'acl-write-admin',
  email: 'acl-write-admin@example.com',
  name: 'ACL write admin',
  role: 'member',
});
const viewer = createUserPrincipal({
  id: 'acl-write-viewer',
  email: 'acl-write-viewer@example.com',
  name: 'ACL write viewer',
  role: 'member',
});

function content(title: string, body = 'body') {
  return `---\ntitle: ${title}\n---\n\n## Intro\n\n${body}\n`;
}

async function seedUsers(db: AppDb) {
  await db.insert(schema.user).values([
    { id: owner.userId, name: owner.name, email: owner.email, emailVerified: true, role: 'owner' },
    { id: editor.userId, name: editor.name, email: editor.email, emailVerified: true, role: 'member' },
    { id: manager.userId, name: manager.name, email: manager.email, emailVerified: true, role: 'member' },
    { id: admin.userId, name: admin.name, email: admin.email, emailVerified: true, role: 'member' },
    { id: viewer.userId, name: viewer.name, email: viewer.email, emailVerified: true, role: 'member' },
  ]);
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: manager.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: admin.userId, role: 'admin' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
  ]);
}

async function createPage(principal: UserPrincipal, path: string, title: string, parentId?: string) {
  return docs.createDoc(principal, {
    space: 'main',
    path,
    title,
    content: content(title),
    ...(parentId ? { parentId } : {}),
  });
}

async function setRestricted(
  db: AppDb,
  documentId: string,
  grants: Array<{ subjectType: 'user' | 'api_key'; subjectId: string; role: 'viewer' | 'editor' | 'manager' }> = [],
) {
  const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, documentId));
  if (!row) throw new Error(`missing document ${documentId}`);
  await updatePageAccess(
    db,
    owner,
    { id: DEFAULT_SPACE_ID, visibility: 'private', allowMcpWrite: true },
    'owner',
    row,
    { accessMode: 'restricted', grants },
  );
}

async function expectNotFound(action: Promise<unknown>) {
  await expect(action).rejects.toMatchObject({ code: 'not_found' } satisfies Partial<DocsError>);
}

describe('page ACL write audit', () => {
  let activeDb: AppDb;

  beforeEach(async () => {
    activeDb = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    await seedUsers(activeDb);
  });

  afterAll(async () => {
    await closeDb();
  });

  it('blocks direct patch and frontmatter writes on a restricted page', async () => {
    const page = await createPage(owner, 'acl-write.mdx', 'ACL write');
    await setRestricted(activeDb, page.docId, [{ subjectType: 'user', subjectId: manager.userId, role: 'manager' }]);

    await expectNotFound(docs.patchSection(editor, {
      space: 'main', path: page.path, heading: 'Intro', content: 'blocked', expectedVersion: page.version,
    }));
    await expectNotFound(docs.updateFrontmatter(editor, {
      space: 'main', path: page.path, set: { description: 'blocked' }, expectedVersion: page.version,
    }));
    await expect(docs.patchSection(manager, {
      space: 'main', path: page.path, heading: 'Intro', content: 'blocked', expectedVersion: page.version,
    })).resolves.toMatchObject({ path: page.path, version: page.version + 1 });
  });

  it('blocks propose-mode frontmatter and batch writes without a page grant', async () => {
    const page = await createPage(owner, 'acl-propose.mdx', 'ACL propose');
    await setRestricted(activeDb, page.docId);
    const key = createApiKeyPrincipal({
      keyId: 'key-acl-propose', keyName: 'ACL propose key', userId: editor.userId, userRole: 'member',
      scopes: ['read', 'write'], pathPrefixes: [''], spaceIds: [DEFAULT_SPACE_ID], writeMode: 'propose',
    });

    await expectNotFound(docs.updateFrontmatter(key, {
      space: 'main', path: page.path, set: { description: 'blocked' }, expectedVersion: page.version, viaMcp: true,
    }));
    await expectNotFound(docs.batchWriteDocs(key, {
      space: 'main', atomic: true, viaMcp: true,
      operations: [{ action: 'update_frontmatter', path: page.path, expectedVersion: page.version, set: { description: 'blocked' } }],
    }));
  });

  it('blocks an ungranted editor batch write on a restricted page but lets a space admin restore it', async () => {
    const page = await createPage(owner, 'acl-direct-batch.mdx', 'ACL direct batch');
    await setRestricted(activeDb, page.docId);

    await expectNotFound(docs.batchWriteDocs(editor, {
      space: 'main', atomic: true,
      operations: [{ action: 'replace_doc', path: page.path, expectedVersion: page.version, content: content('blocked', 'blocked') }],
    }));
    await expect(docs.restoreRevision(admin, {
      space: 'main', path: page.path, version: 1, expectedVersion: page.version,
    })).resolves.toMatchObject({ path: page.path, version: page.version + 1 });
  });


  it('lets an editor undo a deletion but not roll content back', async () => {
    const page = await createPage(owner, 'acl-undelete.mdx', 'ACL undelete');
    const updated = await docs.patchSection(owner, {
      space: 'main', path: page.path, heading: 'Intro', content: 'second', expectedVersion: page.version,
    });
    const forbidden = { code: 'forbidden' } satisfies Partial<DocsError>;
    await expect(docs.restoreRevision(editor, { space: 'main', path: page.path, version: 1 })).rejects.toMatchObject(forbidden);
    await expect(
      docs.restoreRevision(editor, { space: 'main', path: page.path, version: updated.version }),
    ).rejects.toMatchObject(forbidden);

    const deleted = await docs.deleteDoc(editor, { space: 'main', path: page.path, expectedVersion: updated.version });
    await expect(docs.restoreRevision(editor, { space: 'main', path: page.path, version: 1 })).rejects.toMatchObject(forbidden);
    await expect(
      docs.restoreRevision(viewer, { space: 'main', path: page.path, version: deleted.version }),
    ).rejects.toMatchObject(forbidden);
    await expect(
      docs.restoreRevision(editor, { space: 'main', path: page.path, version: deleted.version, viaMcp: true }),
    ).rejects.toMatchObject(forbidden);
    await expect(
      docs.restoreRevision(editor, { space: 'main', path: page.path, version: deleted.version }),
    ).resolves.toMatchObject({ version: deleted.version + 1 });
  });

  it('keeps a restricted deleted page hidden from an editor without a grant', async () => {
    const page = await createPage(owner, 'acl-undelete-restricted.mdx', 'ACL undelete restricted');
    await setRestricted(activeDb, page.docId);
    const deleted = await docs.deleteDoc(owner, { space: 'main', path: page.path, expectedVersion: page.version });
    await expectNotFound(docs.restoreRevision(editor, { space: 'main', path: page.path, version: deleted.version }));
  });

  async function createDeletedPage(
    path: string,
    grants?: Parameters<typeof setRestricted>[2],
  ) {
    const page = await createPage(owner, path, path);
    if (grants) await setRestricted(activeDb, page.docId, grants);
    return docs.deleteDoc(owner, { space: 'main', path: page.path, expectedVersion: page.version });
  }

  async function deletedPaths(principal: Parameters<typeof docs.listDeleted>[0]) {
    return (await docs.listDeleted(principal, 'main')).map((item) => item.path).sort();
  }

  it('lists only the deleted pages a principal can restore', async () => {
    const open = await createDeletedPage('list-open.mdx');
    const hidden = await createDeletedPage('list-hidden.mdx', []);
    const readOnly = await createDeletedPage('list-read-only.mdx', [
      { subjectType: 'user', subjectId: editor.userId, role: 'viewer' },
    ]);
    const managed = await createDeletedPage('list-managed.mdx', [
      { subjectType: 'user', subjectId: manager.userId, role: 'manager' },
    ]);
    const all = [open.path, hidden.path, readOnly.path, managed.path].sort();
    const editorKey = createApiKeyPrincipal({
      keyId: 'key-acl-list', keyName: 'ACL list key', userId: editor.userId, userRole: 'member',
      scopes: ['read', 'write', 'delete'], pathPrefixes: [''], spaceIds: [DEFAULT_SPACE_ID],
    });

    expect(await deletedPaths(editor)).toEqual([open.path]);
    expect(await deletedPaths(manager)).toEqual([managed.path, open.path].sort());
    expect(await deletedPaths(admin)).toEqual(all);
    expect(await deletedPaths(owner)).toEqual(all);
    expect(await deletedPaths(viewer)).toEqual([]);
    expect(await deletedPaths(editorKey)).toEqual([]);
  });

  it('does not fall back to an older deletion when the latest one is restricted', async () => {
    await createDeletedPage('list-reused.mdx');
    await createDeletedPage('list-reused.mdx', []);

    expect(await deletedPaths(editor)).toEqual([]);
  });

  it('lists a deleted child only once its parent is live again', async () => {
    const parent = await createPage(owner, 'list-parent.mdx', 'List parent');
    const child = await createPage(owner, 'list-parent/child.mdx', 'List child', parent.docId);
    await docs.deleteDoc(owner, { space: 'main', path: child.path, expectedVersion: child.version });
    const deletedParent = await docs.deleteDoc(owner, {
      space: 'main', path: parent.path, expectedVersion: parent.version,
    });

    expect(await deletedPaths(owner)).toEqual([parent.path]);
    await docs.restoreRevision(owner, { space: 'main', path: parent.path, version: deletedParent.version });
    expect(await deletedPaths(owner)).toEqual([child.path]);
  });
  it('blocks edits to a child when its restricted ancestor is hidden', async () => {
    const parent = await createPage(owner, 'acl-parent.mdx', 'ACL parent');
    const child = await createPage(owner, 'acl-parent/child.mdx', 'ACL child', parent.docId);
    await setRestricted(activeDb, parent.docId);

    await expectNotFound(docs.patchSection(editor, {
      space: 'main', path: child.path, heading: 'Intro', content: 'blocked by parent', expectedVersion: child.version,
    }));
  });

  it('blocks reorder and revision reads when a page is restricted', async () => {
    const page = await createPage(owner, 'acl-reorder.mdx', 'ACL reorder');
    await setRestricted(activeDb, page.docId);

    await expectNotFound(docs.reorderTree(editor, { space: 'main', folder: '', pages: ['acl-reorder'] }));
    await expectNotFound(docs.listRevisions(editor, page.path, 'main'));
    await expectNotFound(docs.getRevision(viewer, page.path, 1, 'main'));
  });

  it('allows a tree-scoped API key to move an inherited page', async () => {
    const page = await createPage(owner, 'acl-tree-key.mdx', 'ACL tree key');
    const key = createApiKeyPrincipal({
      keyId: 'key-acl-tree',
      keyName: 'ACL tree key',
      userId: editor.userId,
      userRole: 'member',
      scopes: ['read', 'tree'],
      pathPrefixes: [''],
      spaceIds: [DEFAULT_SPACE_ID],
    });

    await expect(docs.moveDoc(key, {
      space: 'main',
      from: page.path,
      to: 'acl-tree-key-moved.mdx',
      expectedVersion: page.version,
      viaMcp: true,
    })).resolves.toMatchObject({ path: 'acl-tree-key-moved.mdx' });
  });

  it('keeps inherited ACL visibility when moving a page under a restricted parent', async () => {
    const source = await createPage(owner, 'acl-inherited-source.mdx', 'ACL inherited source');
    const target = await createPage(owner, 'acl-inherited-target.mdx', 'ACL inherited target');
    await setRestricted(activeDb, target.docId, [
      { subjectType: 'user', subjectId: viewer.userId, role: 'viewer' },
    ]);

    const moved = await docs.moveDoc(owner, {
      space: 'main',
      from: source.path,
      to: 'unused.mdx',
      parentId: target.docId,
      expectedVersion: source.version,
    });
    expect(moved.path).toBe('acl-inherited-target/acl-inherited-source.mdx');
    await expect(docs.readDoc(viewer, moved.path, 'main')).resolves.toMatchObject({
      path: moved.path,
      docId: source.docId,
    });
  });
});
