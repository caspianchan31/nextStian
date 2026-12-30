import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { GET as permissionsGet, PUT as permissionsPut } from '@/app/api/admin/doc/permissions/route';
import * as principalMod from '@/lib/auth/principal';
import {
  canEditPage,
  canManagePage,
  canReadPage,
  canReadPageChain,
  type PagePermissionDocument,
  type PagePermissionGrant,
} from '@/lib/docs/page-permissions';
import {
  createApiKeyPrincipal,
  createUserPrincipal,
  type Principal,
  type UserPrincipal,
} from '@/lib/auth/types';
import {
  closeDb,
  DEFAULT_SPACE_ID,
  resetDbForTests,
  schema,
  type AppDb,
} from '@/lib/db';

const publicSpace = { id: DEFAULT_SPACE_ID, visibility: 'public' as const, allowMcpWrite: true };
const page: PagePermissionDocument = { id: 'doc_acl', spaceId: DEFAULT_SPACE_ID, accessMode: 'restricted' };

function user(id: string): UserPrincipal {
  return createUserPrincipal({ id, email: `${id}@example.com`, name: id, role: 'member' });
}

function trustedRequest(
  url: string,
  options?: { method?: string; body?: unknown },
): Request {
  return new Request(url, {
    method: options?.method ?? 'GET',
    headers: {
      origin: 'http://127.0.0.1:3000',
      host: '127.0.0.1:3000',
      ...(options?.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(options?.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

async function seedAclUsers(db: AppDb): Promise<void> {
  await db.insert(schema.user).values([
    { id: 'acl-owner', name: 'ACL Owner', email: 'acl-owner@example.com', emailVerified: true, role: 'owner' },
    { id: 'acl-editor', name: 'ACL Editor', email: 'acl-editor@example.com', emailVerified: true, role: 'member' },
    { id: 'acl-viewer', name: 'ACL Viewer', email: 'acl-viewer@example.com', emailVerified: true, role: 'member' },
    { id: 'acl-outsider', name: 'ACL Outsider', email: 'acl-outsider@example.com', emailVerified: true, role: 'member' },
  ]);
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: 'acl-owner', role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: 'acl-editor', role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: 'acl-viewer', role: 'viewer' },
  ]);
}

async function insertAclDoc(db: AppDb, path = 'acl.mdx'): Promise<void> {
  await db.insert(schema.documents).values({
    id: 'doc_acl',
    spaceId: DEFAULT_SPACE_ID,
    path,
    title: 'ACL',
    description: '',
    content: '---\ntitle: ACL\n---\n\nACL',
    frontmatter: { title: 'ACL' },
    contentHash: 'acl-hash',
    version: 1,
  });
}

async function withPrincipal<T>(principal: Principal, fn: () => Promise<T>): Promise<T> {
  const spy = vi.spyOn(principalMod, 'requireAuthenticated').mockResolvedValue(principal as never);
  try {
    return await fn();
  } finally {
    spy.mockRestore();
  }
}

describe('page ACL evaluation', () => {
  it('keeps restricted pages hidden until a matching viewer grant exists', () => {
    const member = user('u_member');
    const grants: PagePermissionGrant[] = [{ subjectType: 'user', subjectId: member.userId, role: 'viewer' }];
    expect(canReadPage(member, publicSpace, null, page, grants, 'private/page')).toBe(true);
    expect(canEditPage(member, publicSpace, null, page, grants, 'private/page')).toBe(false);
    expect(canManagePage(member, publicSpace, null, page, grants, 'private/page')).toBe(false);
    expect(canReadPage(user('u_other'), publicSpace, null, page, grants, 'private/page')).toBe(false);
  });

  it('hides a child when a restricted ancestor is unreadable', () => {
    const member = user('u_member');
    const parent: PagePermissionDocument = { id: 'doc_parent', spaceId: DEFAULT_SPACE_ID, accessMode: 'restricted', parentId: null, path: 'parent.mdx' };
    const child: PagePermissionDocument = { id: 'doc_child', spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit', parentId: parent.id, path: 'parent/child.mdx' };
    const documents = new Map([[parent.id, parent], [child.id, child]]);
    const childGrant: PagePermissionGrant[] = [{ subjectType: 'user', subjectId: member.userId, role: 'viewer' }];
    expect(canReadPageChain(member, publicSpace, null, child, new Map([[child.id, childGrant]]), documents, child.path)).toBe(false);
    const parentGrant: PagePermissionGrant[] = [{ subjectType: 'user', subjectId: member.userId, role: 'viewer' }];
    expect(canReadPageChain(member, publicSpace, null, child, new Map([[parent.id, parentGrant], [child.id, childGrant]]), documents, child.path)).toBe(true);
  });

  it('maps editor and manager grants to the expected capabilities', () => {
    const editor = user('u_editor');
    const manager = user('u_manager');
    const editorGrant: PagePermissionGrant[] = [{ subjectType: 'user', subjectId: editor.userId, role: 'editor' }];
    const managerGrant: PagePermissionGrant[] = [{ subjectType: 'user', subjectId: manager.userId, role: 'manager' }];
    expect(canEditPage(editor, publicSpace, 'editor', page, editorGrant)).toBe(true);
    expect(canManagePage(editor, publicSpace, 'editor', page, editorGrant)).toBe(false);
    expect(canManagePage(manager, publicSpace, 'editor', page, managerGrant)).toBe(true);
  });

  it('keeps API key path scope as an upper bound for page grants', () => {
    const key = createApiKeyPrincipal({
      keyId: 'key_acl',
      keyName: 'ACL bot',
      userId: 'u_bot',
      userRole: 'member',
      scopes: ['read', 'write', 'delete'],
      pathPrefixes: ['allowed'],
    });
    const grant: PagePermissionGrant[] = [{ subjectType: 'api_key', subjectId: key.keyId, role: 'manager' }];
    expect(canReadPage(key, publicSpace, 'editor', page, grant, 'allowed/page')).toBe(true);
    expect(canEditPage(key, publicSpace, 'editor', page, grant, 'blocked/page')).toBe(false);
  });

  it('lets an OAuth principal inherit the logged-in user page grant while keeping key bounds', () => {
    const oauth = createApiKeyPrincipal({
      keyId: 'oauth_access_acl',
      keyName: 'OAuth · MCP',
      userId: 'u_oauth',
      userRole: 'member',
      pagePermissionSubject: { type: 'user', id: 'u_oauth' },
      scopes: ['read', 'write'],
      pathPrefixes: ['allowed'],
      spaceIds: [DEFAULT_SPACE_ID],
    });
    const grant: PagePermissionGrant[] = [{ subjectType: 'user', subjectId: 'u_oauth', role: 'editor' }];
    expect(canReadPage(oauth, publicSpace, 'editor', page, grant, 'allowed/page')).toBe(true);
    expect(canEditPage(oauth, publicSpace, 'editor', page, grant, 'allowed/page')).toBe(true);
    expect(canEditPage(oauth, publicSpace, 'editor', page, grant, 'blocked/page')).toBe(false);
  });

  it('allows inherited pages through the existing space permission model', () => {
    const inherited = { ...page, accessMode: 'inherit' as const };
    const member = user('u_member');
    expect(canReadPage(member, publicSpace, null, inherited, [])).toBe(true);
    expect(canEditPage(member, publicSpace, 'editor', inherited, [])).toBe(true);
  });
});

describe('page ACL migration contract', () => {
  beforeEach(async () => {
    await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
  });

  afterAll(async () => {
    await closeDb();
  });

  it('adds inherit access mode and composite page grants table', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    expect(space?.id).toBe(DEFAULT_SPACE_ID);
    await db.insert(schema.documents).values({
      id: 'doc_acl',
      spaceId: DEFAULT_SPACE_ID,
      path: 'acl.mdx',
      title: 'ACL',
      description: '',
      content: '---\ntitle: ACL\n---\n\nACL',
      frontmatter: { title: 'ACL' },
      contentHash: 'acl-hash',
      version: 1,
    });
    const [doc] = await db.select().from(schema.documents).where(eq(schema.documents.id, 'doc_acl'));
    expect(doc?.accessMode).toBe('inherit');
    await db.insert(schema.documentPermissions).values({
      spaceId: DEFAULT_SPACE_ID,
      documentId: 'doc_acl',
      subjectType: 'user',
      subjectId: 'u_member',
      role: 'viewer',
    });
    const grants = await db.select().from(schema.documentPermissions);
    expect(grants).toHaveLength(1);
    expect(grants[0].role).toBe('viewer');
  });
});

describe('page ACL permissions HTTP contract', () => {
  beforeEach(async () => {
    await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
  });

  afterAll(async () => {
    await closeDb();
  });

  it('returns grants and hides a soft-deleted page with the same 404 contract', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    await seedAclUsers(db);
    await insertAclDoc(db);
    const owner = createUserPrincipal({
      id: 'acl-owner',
      email: 'acl-owner@example.com',
      name: 'ACL Owner',
      role: 'owner',
    });

    const first = await withPrincipal(owner, () =>
      permissionsGet(trustedRequest('http://127.0.0.1:3000/api/admin/doc/permissions?space=main&documentId=doc_acl')),
    );
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ documentId: 'doc_acl', accessMode: 'inherit', grants: [] });

    await db.update(schema.documents).set({ deletedAt: new Date() }).where(eq(schema.documents.id, 'doc_acl'));
    const deleted = await withPrincipal(owner, () =>
      permissionsGet(trustedRequest('http://127.0.0.1:3000/api/admin/doc/permissions?space=main&documentId=doc_acl')),
    );
    expect(deleted.status).toBe(404);
  });

  it('persists restricted grants, lets an editor read, and blocks an ungranted viewer from reading or managing', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    await seedAclUsers(db);
    await insertAclDoc(db);
    const owner = createUserPrincipal({ id: 'acl-owner', email: 'acl-owner@example.com', name: 'ACL Owner', role: 'owner' });
    const editor = createUserPrincipal({ id: 'acl-editor', email: 'acl-editor@example.com', name: 'ACL Editor', role: 'member' });
    const outsider = createUserPrincipal({ id: 'acl-outsider', email: 'acl-outsider@example.com', name: 'ACL Outsider', role: 'member' });

    const update = await withPrincipal(owner, () =>
      permissionsPut(
        trustedRequest('http://127.0.0.1:3000/api/admin/doc/permissions?space=main&documentId=doc_acl', {
          method: 'PUT',
          body: {
            accessMode: 'restricted',
            grants: [{ subjectType: 'user', subjectId: editor.userId, role: 'editor' }],
          },
        }),
      ),
    );
    expect(update.status).toBe(200);
    expect(await update.json()).toMatchObject({ accessMode: 'restricted', grants: [{ subjectId: editor.userId, role: 'editor' }] });

    const editorRead = await withPrincipal(editor, () =>
      permissionsGet(trustedRequest('http://127.0.0.1:3000/api/admin/doc/permissions?space=main&documentId=doc_acl')),
    );
    expect(editorRead.status).toBe(200);

    const outsiderRead = await withPrincipal(outsider, () =>
      permissionsGet(trustedRequest('http://127.0.0.1:3000/api/admin/doc/permissions?space=main&documentId=doc_acl')),
    );
    expect(outsiderRead.status).toBe(404);

    const editorUpdate = await withPrincipal(editor, () =>
      permissionsPut(
        trustedRequest('http://127.0.0.1:3000/api/admin/doc/permissions?space=main&documentId=doc_acl', {
          method: 'PUT',
          body: { accessMode: 'inherit', grants: [] },
        }),
      ),
    );
    expect(editorUpdate.status).toBe(404);
  });

  it.each(['restricted', 'inherit'] as const)('applies the key write mode to page management (%s page)', async (accessMode) => {
    const db = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    await seedAclUsers(db);
    await insertAclDoc(db);
    await db.update(schema.documents).set({ accessMode }).where(eq(schema.documents.id, 'doc_acl'));
    const key = (writeMode: 'direct' | 'propose', scope: 'tree' | 'delete') =>
      createApiKeyPrincipal({
        keyId: `key_${writeMode}_${scope}`,
        keyName: `${writeMode} ${scope}`,
        userId: 'acl-editor',
        userRole: 'member',
        scopes: ['read', 'write', scope],
        pathPrefixes: [''],
        spaceIds: [DEFAULT_SPACE_ID],
        writeMode,
      });
    const keys = [key('propose', 'tree'), key('propose', 'delete'), key('direct', 'tree')];
    await db.insert(schema.documentPermissions).values(
      keys.map((principal) => ({
        spaceId: DEFAULT_SPACE_ID,
        documentId: 'doc_acl',
        subjectType: 'api_key' as const,
        subjectId: principal.keyId,
        role: 'manager' as const,
      })),
    );
    const update = (principal: Principal) =>
      withPrincipal(principal, () =>
        permissionsPut(
          trustedRequest('http://127.0.0.1:3000/api/admin/doc/permissions?space=main&documentId=doc_acl', {
            method: 'PUT',
            body: { accessMode: 'inherit', grants: [] },
          }),
        ),
      );

    const [proposeTree, proposeDelete, directTree] = keys;
    expect((await update(proposeTree)).status).toBe(404);
    expect((await update(proposeDelete)).status).toBe(404);
    const [unchanged] = await db.select().from(schema.documents).where(eq(schema.documents.id, 'doc_acl'));
    expect(unchanged.accessMode).toBe(accessMode);
    expect(await db.select().from(schema.documentPermissions)).toHaveLength(keys.length);

    expect((await update(directTree)).status).toBe(200);
  });

  it('keeps API-key path prefixes as an upper bound for permission reads', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    await insertAclDoc(db, 'allowed/acl.mdx');
    const key = createApiKeyPrincipal({
      keyId: 'key_acl_http',
      keyName: 'ACL HTTP',
      userId: 'acl-bot',
      userRole: 'member',
      scopes: ['read'],
      pathPrefixes: ['allowed'],
      spaceIds: [DEFAULT_SPACE_ID],
    });
    await db.insert(schema.documentPermissions).values({
      spaceId: DEFAULT_SPACE_ID,
      documentId: 'doc_acl',
      subjectType: 'api_key',
      subjectId: key.keyId,
      role: 'viewer',
    });

    const allowed = await withPrincipal(key, () =>
      permissionsGet(trustedRequest('http://127.0.0.1:3000/api/admin/doc/permissions?space=main&documentId=doc_acl')),
    );
    expect(allowed.status).toBe(200);

    await db.update(schema.documents).set({ path: 'blocked/acl.mdx' }).where(eq(schema.documents.id, 'doc_acl'));
    const blocked = await withPrincipal(key, () =>
      permissionsGet(trustedRequest('http://127.0.0.1:3000/api/admin/doc/permissions?space=main&documentId=doc_acl')),
    );
    expect(blocked.status).toBe(404);
  });
});

describe('page ACL grant subjects', () => {
  const url = 'http://127.0.0.1:3000/api/admin/doc/permissions?space=main&documentId=doc_acl';
  const owner = createUserPrincipal({ id: 'acl-owner', email: 'acl-owner@example.com', name: 'ACL Owner', role: 'owner' });
  const editor = createUserPrincipal({ id: 'acl-editor', email: 'acl-editor@example.com', name: 'ACL Editor', role: 'member' });
  const viewer = createUserPrincipal({ id: 'acl-viewer', email: 'acl-viewer@example.com', name: 'ACL Viewer', role: 'member' });
  const save = (principal: Principal, grants: unknown[]) =>
    withPrincipal(principal, () =>
      permissionsPut(trustedRequest(url, { method: 'PUT', body: { accessMode: 'restricted', grants } })),
    );
  const load = async (principal: Principal) =>
    (await withPrincipal(principal, () => permissionsGet(trustedRequest(url)))).json();
  const grant = (subjectType: string, subjectId: string, role = 'viewer') => ({ subjectType, subjectId, role });

  async function seed(): Promise<AppDb> {
    const db = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    await seedAclUsers(db);
    await insertAclDoc(db);
    const key = (id: string, userId: string, extra: { spaceIds?: string[]; revokedAt?: Date } = {}) => ({
      id,
      userId,
      name: id,
      keyPrefix: id,
      keyHash: id,
      scopes: ['read' as const],
      pathPrefixes: [''],
      spaceIds: [DEFAULT_SPACE_ID],
      ...extra,
    });
    await db.insert(schema.apiKeys).values([
      key('key_owner', 'acl-owner'),
      key('key_editor', 'acl-editor'),
      key('key_revoked', 'acl-owner', { revokedAt: new Date() }),
      key('key_elsewhere', 'acl-owner', { spaceIds: ['space_other'] }),
    ]);
    return db;
  }

  beforeEach(async () => {
    await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
  });

  afterAll(async () => {
    await closeDb();
  });

  it('saves only members and active API keys of the space', async () => {
    const db = await seed();
    const rejected = [
      grant('user', 'acl-editor@example.com'),
      grant('user', 'acl-outsider'),
      grant('user', 'key_owner'),
      grant('api_key', 'key_missing'),
      grant('api_key', 'key_revoked'),
      grant('api_key', 'key_elsewhere'),
    ];
    for (const entry of rejected) {
      expect((await save(owner, [entry])).status, entry.subjectId).toBe(400);
    }
    expect((await save(owner, [grant('user', 'acl-editor'), grant('user', 'acl-editor', 'editor')])).status).toBe(400);
    expect(await db.select().from(schema.documentPermissions)).toHaveLength(0);
    const [untouched] = await db.select().from(schema.documents).where(eq(schema.documents.id, 'doc_acl'));
    expect(untouched.accessMode).toBe('inherit');

    expect((await save(owner, [grant('user', 'acl-editor'), grant('api_key', 'key_editor')])).status).toBe(200);
    expect(await db.select().from(schema.documentPermissions)).toHaveLength(2);
  });

  it('keeps a stored grant as it is but does not let it be changed', async () => {
    const db = await seed();
    await db.insert(schema.documentPermissions).values({
      spaceId: DEFAULT_SPACE_ID,
      documentId: 'doc_acl',
      subjectType: 'user',
      subjectId: 'someone@example.com',
      role: 'viewer',
    });
    const stored = grant('user', 'someone@example.com');
    expect((await save(owner, [stored, grant('user', 'acl-viewer')])).status).toBe(200);
    expect((await save(owner, [{ ...stored, role: 'editor' }])).status).toBe(400);
    expect((await save(owner, [])).status).toBe(200);
    expect((await save(owner, [stored])).status).toBe(400);
  });

  it('does not reveal membership to someone who cannot manage the page', async () => {
    await seed();
    expect((await save(owner, [grant('user', 'acl-viewer')])).status).toBe(200);
    expect((await save(viewer, [grant('user', 'nobody')])).status).toBe(404);
    expect((await load(viewer)).candidates).toBeNull();
  });

  it('lists emails and other people keys to space admins only', async () => {
    await seed();
    const forOwner = (await load(owner)).candidates;
    expect(forOwner.map((item: { subjectId: string }) => item.subjectId).sort()).toEqual(
      ['acl-editor', 'acl-owner', 'acl-viewer', 'key_editor', 'key_owner'],
    );
    expect(forOwner).toContainEqual({
      subjectType: 'user',
      subjectId: 'acl-editor',
      label: 'ACL Editor · acl-editor@example.com',
    });

    const forEditor = (await load(editor)).candidates;
    expect(JSON.stringify(forEditor)).not.toContain('@example.com');
    expect(forEditor.map((item: { subjectId: string }) => item.subjectId).sort()).toEqual(
      ['acl-editor', 'acl-owner', 'acl-viewer', 'key_editor'],
    );
  });
});
