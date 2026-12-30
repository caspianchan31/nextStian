import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PUT as permissionsPut } from '@/app/api/admin/doc/permissions/route';
import { DocActions } from '@/components/doc-actions';
import * as principalMod from '@/lib/auth/principal';
import { createUserPrincipal, type Principal } from '@/lib/auth/types';
import { pageMenuAccess, pathAfterLinkChange, visibleRecentPages } from '@/lib/client/page-tree';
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
