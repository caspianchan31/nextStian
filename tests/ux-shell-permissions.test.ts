import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { GET as permissionsGet, PUT as permissionsPut } from '@/app/api/admin/doc/permissions/route';
import { DocActions } from '@/components/doc-actions';
import * as principalMod from '@/lib/auth/principal';
import { createUserPrincipal, type Principal } from '@/lib/auth/types';
import { locksSelfOut, pageMenuAccess, pathAfterLinkChange, visibleRecentPages } from '@/lib/client/page-tree';
import { signOut } from '@/lib/client/session';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { listPagePermissions, updatePageAccess } from '@/lib/docs/page-permissions';
import { createDoc } from '@/lib/docs/service';
import { buildSource } from '@/lib/docs/source';

vi.mock('server-only', () => ({}));

const user = (id: string, role: 'owner' | 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });
const owner = user('shell-owner', 'owner');
const editor = user('shell-editor', 'member');
const viewer = user('shell-viewer', 'member');
const space = { id: DEFAULT_SPACE_ID, visibility: 'public' as const, allowMcpWrite: true };
const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
let docId = '';

beforeAll(async () => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
  const db = await ensureDbReady();
  for (const item of [owner, editor, viewer]) {
    await db
      .insert(schema.user)
      .values({ id: item.userId, name: item.name, email: item.email, emailVerified: true, role: item.role });
  }
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
  ]);
  await createDoc(owner, { path: 'guide.mdx', title: 'Guide', content: 'Hello' });
  [{ id: docId }] = await db
    .select({ id: schema.documents.id })
    .from(schema.documents)
    .where(eq(schema.documents.path, 'guide.mdx'));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

const grant = { subjectType: 'user' as const, subjectId: editor.userId, role: 'editor' as const };

async function setAccess(accessMode: 'inherit' | 'restricted', grants: Array<typeof grant>) {
  const db = await ensureDbReady();
  const document = { id: docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit' as const, path: 'guide.mdx' };
  return updatePageAccess(db, owner, space, null, document, { accessMode, grants });
}

const stored = async () => listPagePermissions(await ensureDbReady(), DEFAULT_SPACE_ID, docId);

async function pageFlags(principal: Principal) {
  const source = await buildSource(principal);
  const summary = source.getPages().find((page) => page.data.summary.docId === docId)!.data.summary;
  return { canEdit: summary.canEdit, canManage: summary.canManage };
}

describe('page grants and access mode', () => {
  it('stores no grants in inherit mode and clears earlier ones', async () => {
    await setAccess('restricted', [grant]);
    expect(await stored()).toHaveLength(1);

    expect(await setAccess('inherit', [grant])).toEqual({ accessMode: 'inherit', grants: [] });
    expect(await stored()).toEqual([]);
  });

  it('accepts an inherit save from a client that still sends grants', async () => {
    vi.spyOn(principalMod, 'requireAuthenticated').mockResolvedValue(owner as never);
    const response = await permissionsPut(
      new Request(`http://127.0.0.1:3000/api/admin/doc/permissions?space=main&documentId=${docId}`, {
        method: 'PUT',
        headers: { origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000', 'content-type': 'application/json' },
        body: JSON.stringify({ accessMode: 'inherit', grants: [{ ...grant, subjectId: 'gone' }] }),
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ accessMode: 'inherit', grants: [] });
  });

  it('tells the shell what each reader may do on a page', async () => {
    await setAccess('inherit', []);
    expect(await pageFlags(viewer)).toEqual({ canEdit: false, canManage: false });

    await setAccess('restricted', [grant, { ...grant, subjectId: viewer.userId }]);
    expect(await pageFlags(editor)).toEqual({ canEdit: true, canManage: false });
    expect(await pageFlags(viewer)).toEqual({ canEdit: false, canManage: false });
    expect(await pageFlags(owner)).toEqual({ canEdit: true, canManage: true });
  });
});

describe('page controls', () => {
  const request = (principal: Principal, body?: unknown) => {
    vi.spyOn(principalMod, 'requireAuthenticated').mockResolvedValue(principal as never);
    return new Request(`http://127.0.0.1:3000/api/admin/doc/permissions?space=main&documentId=${docId}`, {
      method: body ? 'PUT' : 'GET',
      headers: { origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  };

  it('refuses a save that would take away the writer’s own access', async () => {
    await setAccess('inherit', []);
    const other = { ...grant, subjectId: viewer.userId };
    for (const grants of [[], [other]]) {
      const response = await permissionsPut(request(editor, { accessMode: 'restricted', grants }));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'bad_request', reasons: ['self_lockout'] });
      expect(await stored()).toEqual([]);
      expect(await pageFlags(editor)).toEqual({ canEdit: true, canManage: true });
    }

    const grants = [other, { ...grant, role: 'manager' }];
    expect((await permissionsPut(request(editor, { accessMode: 'restricted', grants }))).status).toBe(200);
    expect(await pageFlags(editor)).toEqual({ canEdit: true, canManage: true });
  });

  it('does not count a grant of their own that has already expired', async () => {
    await setAccess('inherit', []);
    const db = await ensureDbReady();
    await db
      .insert(schema.documentPermissionGrants)
      .values({ ...grant, spaceId: DEFAULT_SPACE_ID, documentId: docId, expiresAt: new Date('2000-01-01') });

    const response = await permissionsPut(request(editor, { accessMode: 'restricted', grants: [grant] }));
    expect(await response.json()).toMatchObject({ reasons: ['self_lockout'] });
    expect(await pageFlags(editor)).toEqual({ canEdit: true, canManage: true });

    await db.delete(schema.documentPermissionGrants).where(eq(schema.documentPermissionGrants.documentId, docId));
  });

  it('lets a space admin restrict a page without naming themselves', async () => {
    await setAccess('inherit', []);
    expect((await permissionsPut(request(owner, { accessMode: 'restricted', grants: [] }))).status).toBe(200);
    await setAccess('inherit', []);
  });

  it('tells the permission dialog whether the reader needs a grant of their own', async () => {
    await setAccess('inherit', []);
    const self = async (principal: Principal) => (await (await permissionsGet(request(principal))).json()).self;
    expect(await self(editor)).toEqual({ subjectType: 'user', subjectId: editor.userId, needsGrant: true });
    expect(await self(owner)).toEqual({ subjectType: 'user', subjectId: owner.userId, needsGrant: false });
  });

  it('warns before a save that leaves the reader out', () => {
    const self = { subjectType: 'user', subjectId: editor.userId, needsGrant: true };
    const other = { ...grant, subjectId: viewer.userId };
    expect(locksSelfOut(self, 'restricted', [])).toBe(true);
    expect(locksSelfOut(self, 'restricted', [other, { ...grant, subjectType: 'api_key' }])).toBe(true);
    expect(locksSelfOut(self, 'restricted', [other, grant])).toBe(false);
    expect(locksSelfOut(self, 'inherit', [])).toBe(false);
    expect(locksSelfOut({ ...self, needsGrant: false }, 'restricted', [])).toBe(false);
  });

  it('offers only the menu entries the reader can carry out', () => {
    expect(pageMenuAccess({ path: 'guide.mdx', canEdit: false, canManage: false }).actions).toEqual(['permissions']);
    expect(pageMenuAccess({ path: 'guide.mdx', canEdit: true, canManage: false }).actions).toEqual([
      'permissions',
      'child',
      'rename',
    ]);
    const full = pageMenuAccess({ path: 'guide.mdx', canEdit: true, canManage: true });
    expect(full.actions).toEqual(['permissions', 'child', 'rename', 'link', 'move', 'delete']);
    expect(full.note).toBeNull();
    expect(pageMenuAccess({ path: 'index.mdx' }).actions).not.toContain('link');
  });

  it('replaces the edit button with a note when the reader may not edit', () => {
    const html = renderToStaticMarkup(createElement(DocActions, { markdownUrl: '/docs/main/guide.md', editUrl: null }));
    expect(html).toContain('你没有编辑本页的权限');
    expect(html).not.toContain('编辑本页</span>');
  });
});

describe('after a page moves', () => {
  const page = { url: '/docs/team/plan' };

  it('leaves readers of other pages where they are', () => {
    expect(pathAfterLinkChange('/docs/team/rollback', page, 'team', 'archive/plan.mdx')).toBeNull();
  });

  it('keeps reading or editing mode on the moved page', () => {
    expect(pathAfterLinkChange('/docs/team/plan', page, 'team', 'archive/plan.mdx')).toBe('/docs/team/archive/plan');
    expect(pathAfterLinkChange('/edit/team/plan', page, 'team', 'archive/plan.mdx')).toBe('/edit/team/archive/plan');
  });

  it('matches an encoded address bar', () => {
    const chinese = { url: '/docs/team/计划' };
    expect(pathAfterLinkChange(encodeURI('/docs/team/计划'), chinese, 'team', 'a.mdx')).toBe('/docs/team/a');
  });
});

describe('recent pages', () => {
  it('lists only pages in the visible tree, with their current names', () => {
    const recent = [
      { space: 'main', path: 'hidden.mdx', name: 'Hidden', url: '/docs/main/hidden' },
      { space: 'main', path: 'guide.mdx', name: 'Old name', url: '/docs/main/guide' },
      { space: 'team', path: 'guide.mdx', name: 'Team guide', url: '/docs/team/guide' },
    ];
    expect(visibleRecentPages(recent, 'main', [{ path: 'guide.mdx', name: 'Guide', url: '/docs/main/guide' }])).toEqual([
      { space: 'main', path: 'guide.mdx', name: 'Guide', url: '/docs/main/guide' },
    ]);
  });

  it('follows a moved page by ID and leaves out pages shown elsewhere', () => {
    const recent = [
      { space: 'main', id: 'p1', path: 'plan.mdx', name: 'Plan', url: '/docs/main/plan' },
      { space: 'main', id: 'p2', path: 'open.mdx', name: 'Open', url: '/docs/main/open' },
      { space: 'main', id: 'gone', path: 'reused.mdx', name: 'Gone', url: '/docs/main/reused' },
    ];
    const pages = [
      { id: 'p1', path: 'archive/plan.mdx', name: 'Plan', url: '/docs/main/archive/plan' },
      { id: 'p2', path: 'open.mdx', name: 'Open', url: '/docs/main/open' },
      { id: 'new', path: 'reused.mdx', name: 'New page', url: '/docs/main/reused' },
    ];
    expect(visibleRecentPages(recent, 'main', pages, (page) => page.id === 'p2')).toEqual([
      { space: 'main', id: 'p1', path: 'archive/plan.mdx', name: 'Plan', url: '/docs/main/archive/plan' },
    ]);
  });
});

describe('sign out', () => {
  const stubBrowser = (status: number) => {
    const assign = vi.fn();
    vi.stubGlobal('window', { location: { assign } });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status })));
    return assign;
  };

  it('reloads into the sign-in page once the session has ended', async () => {
    const assign = stubBrowser(200);
    await signOut();
    expect(assign).toHaveBeenCalledWith('/login');
  });

  it('fails and stays on the page when the server did not end the session', async () => {
    const assign = stubBrowser(500);
    await expect(signOut()).rejects.toThrow();
    expect(assign).not.toHaveBeenCalled();
  });
});
