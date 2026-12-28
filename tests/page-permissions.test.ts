import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import {
  canEditPage,
  canManagePage,
  canReadPage,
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
} from '@/lib/db';

const publicSpace = { id: DEFAULT_SPACE_ID, visibility: 'public' as const, allowMcpWrite: true };
const page: PagePermissionDocument = { id: 'doc_acl', spaceId: DEFAULT_SPACE_ID, accessMode: 'restricted' };

function user(id: string): UserPrincipal {
  return createUserPrincipal({ id, email: `${id}@example.com`, name: id, role: 'member' });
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
