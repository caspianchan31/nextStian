import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PUT as savePageRoute } from '@/app/api/admin/doc/route';
import { POST as createInvitationRoute } from '@/app/api/admin/invitations/route';
import { POST as restoreRoute } from '@/app/api/admin/revisions/route';
import { DELETE as signOutRoute } from '@/app/api/admin/session/route';
import { POST as acceptInviteRoute } from '@/app/api/auth/invite/route';
import { POST as setupRoute } from '@/app/api/auth/setup/route';
import { POST as uploadRoute } from '@/app/api/spaces/[slug]/assets/route';
import { setAssetStorageDriverForTests } from '@/lib/assets/storage';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { issueKey, revokeKey } from '@/lib/auth/keys';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { createUserPrincipal, type UserPrincipal } from '@/lib/auth/types';
import { ApiError } from '@/lib/client/api';
import { describeSaveFailure, type SaveFailure } from '@/lib/client/editor-save-error';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import { createDoc, deleteDoc, replaceDoc } from '@/lib/docs/service';
import { removeSpaceMember, updateSpace } from '@/lib/spaces/service';

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
  0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);
const ORIGIN = 'http://127.0.0.1:3000';
const TOKEN = 'editor-acl-test-setup-token-24-chars';
const ENV = {
  BETTER_AUTH_SECRET: 'editor-acl-test-secret-nextstian-v20-block-editor-000',
  NEXTSTIAN_SETUP_TOKEN: TOKEN,
  NEXTSTIAN_SKIP_STARTER_SEED: '1',
};
const saved: Record<string, string | undefined> = {};
let assetsDir = '';

interface Person {
  principal: UserPrincipal;
  cookie: string;
}

function request(url: string, method: string, headers: Record<string, string>, body?: BodyInit) {
  return new Request(`${ORIGIN}${url}`, { method, headers: { host: '127.0.0.1:3000', ...headers }, body });
}

const json = (url: string, method: string, body: unknown, headers: Record<string, string> = {}) =>
  request(url, method, { 'content-type': 'application/json', ...headers }, JSON.stringify(body));

async function signedIn(response: Response, role: 'owner' | 'member'): Promise<Person> {
  expect(response.status).toBe(201);
  const cookie = response.headers
    .getSetCookie()
    .map((item) => item.split(';')[0])
    .join('; ');
  const { user } = await response.json();
  return { cookie, principal: createUserPrincipal({ id: user.id, email: user.email, name: user.name, role }) };
}

let owner: Person;
let writer: Person;

beforeEach(async () => {
  for (const [key, value] of Object.entries(ENV)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  assetsDir = mkdtempSync(path.join(tmpdir(), 'nextstian-editor-acl-'));
  saved.NEXTSTIAN_ASSETS_DIR = process.env.NEXTSTIAN_ASSETS_DIR;
  process.env.NEXTSTIAN_ASSETS_DIR = assetsDir;
  setAssetStorageDriverForTests(null);
  resetAuthCache();
  resetRateLimitsForTests();
  await resetDbForTests({ dataDir: 'memory://' });

  const password = 'StrongPassword123!';
  owner = await signedIn(
    await setupRoute(
      json('/api/auth/setup', 'POST', { setupToken: TOKEN, email: 'owner@example.com', name: 'Owner', password }),
    ),
    'owner',
  );
  const invited = await createInvitationRoute(
    json('/api/admin/invitations', 'POST', { email: 'writer@example.com', role: 'member' }, { cookie: owner.cookie }),
  );
  const { token } = await invited.json();
  writer = await signedIn(
    await acceptInviteRoute(
      json('/api/auth/invite', 'POST', { token, email: 'writer@example.com', name: 'Writer', password }),
    ),
    'member',
  );
  const db = await ensureDbReady();
  await db
    .insert(schema.spaceMembers)
    .values({ spaceId: DEFAULT_SPACE_ID, userId: writer.principal.userId, role: 'admin' })
    .onConflictDoUpdate({
      target: [schema.spaceMembers.spaceId, schema.spaceMembers.userId],
      set: { role: 'admin' },
    });
  await updateSpace(owner.principal, 'main', { blockEditor: true });
});

afterEach(() => {
  setAssetStorageDriverForTests(null);
  rmSync(assetsDir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterAll(async () => {
  await closeDb();
});

/** A parent page, its child, and two versions of the child, as an editor would find them. */
async function openPage() {
  const parent = await createDoc(owner.principal, { space: 'main', path: 'parent.mdx', title: '父页面', content: '父' });
  const child = await createDoc(owner.principal, {
    space: 'main',
    path: 'child.mdx',
    title: '子页面',
    content: '## 机密大纲一\n\n机密正文一。',
    parentId: parent.docId,
  });
  await replaceDoc(owner.principal, { space: 'main', path: 'child.mdx', content: '---\ntitle: 子页面\n---\n\n## 机密大纲二\n\n机密正文二。\n', expectedVersion: 1 });
  return { parentId: parent.docId, docId: child.docId, version: 2 };
}

type Page = Awaited<ReturnType<typeof openPage>>;

async function failureOf(response: Response): Promise<SaveFailure | null> {
  return response.ok ? null : describeSaveFailure(new ApiError(response.status, await response.json()));
}

const save = (page: Page, headers: Record<string, string>, editor?: 'blocks') =>
  savePageRoute(
    json(
      '/api/admin/doc',
      'PUT',
      {
        space: 'main',
        path: 'child.mdx',
        content: '---\ntitle: 子页面\n---\n\n编辑中的草稿。\n',
        expectedVersion: page.version,
        editor,
      },
      headers,
    ),
  );

function upload(page: Page, headers: Record<string, string>) {
  const form = new FormData();
  form.set('file', new File([PNG], 'a.png', { type: 'image/png' }));
  form.set('documentId', page.docId);
  return uploadRoute(request(`/api/spaces/main/assets?documentId=${page.docId}`, 'POST', headers, form), {
    params: Promise.resolve({ slug: 'main' }),
  });
}

const restore = (page: Page, headers: Record<string, string>) =>
  restoreRoute(
    json(
      '/api/admin/revisions',
      'POST',
      { space: 'main', path: 'child.mdx', version: 1, expectedVersion: page.version },
      headers,
    ),
  );

async function stored(page: Page) {
  const db = await ensureDbReady();
  return {
    page: await db.select().from(schema.documents).where(eq(schema.documents.id, page.docId)),
    revisions: (await db.select().from(schema.revisions).where(eq(schema.revisions.documentId, page.docId))).length,
    assets: (await db.select().from(schema.assets)).length,
  };
}

const restrict = async (documentId: string, parentId: string | null) =>
  updatePageAccess(
    await ensureDbReady(),
    owner.principal,
    { id: DEFAULT_SPACE_ID, visibility: 'public' },
    null,
    { id: documentId, spaceId: DEFAULT_SPACE_ID, parentId, accessMode: 'inherit' },
    { accessMode: 'restricted', grants: [] },
  );

const membership = () =>
  and(eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID), eq(schema.spaceMembers.userId, writer.principal.userId));

const setRole = async (role: 'editor' | 'viewer') =>
  (await ensureDbReady()).update(schema.spaceMembers).set({ role }).where(membership());

/* Space admins are not bound by page restrictions, so those two cases edit as a space editor. */
const revocations: Record<string, (page: Page) => Promise<unknown>> = {
  'the space role drops to viewer': () => setRole('viewer'),
  'the member is removed from the space': () => removeSpaceMember(owner.principal, 'main', writer.principal.userId),
  'the page is restricted': async (page) => {
    await setRole('editor');
    await restrict(page.docId, page.parentId);
  },
  'a parent page is restricted': async (page) => {
    await setRole('editor');
    await restrict(page.parentId, null);
  },
  'the page is deleted': () => deleteDoc(owner.principal, { space: 'main', path: 'child.mdx' }),
  'the session is signed out': () => signOutRoute(request('/api/admin/session', 'DELETE', { cookie: writer.cookie, origin: ORIGIN })),
  'the account is disabled': async () =>
    (await ensureDbReady())
      .update(schema.user)
      .set({ disabledAt: new Date() })
      .where(eq(schema.user.id, writer.principal.userId)),
};

describe('access revoked while the editor is open', () => {
  it.each([
    ['save', save, 200],
    ['upload', upload, 201],
    ['restore', restore, 200],
  ] as const)('allows %s beforehand', async (_name, run, status) => {
    expect((await run(await openPage(), { cookie: writer.cookie })).status).toBe(status);
  });

  it.each(Object.keys(revocations))('refuses every later write once %s', async (name) => {
    const page = await openPage();
    await revocations[name](page);
    const before = await stored(page);

    for (const run of [(p: Page, h: Record<string, string>) => save(p, h, 'blocks'), save, upload, restore]) {
      const response = await run(page, { cookie: writer.cookie });
      expect([401, 403, 404, 409]).toContain(response.status);
      expect(await response.clone().text()).not.toMatch(/机密/);
      const failure = await failureOf(response);
      /* A deleted page has moved on a version, so a restore there reads as a conflict. */
      expect(['blocked', 'conflict']).toContain(failure?.kind);
    }
    expect(await stored(page)).toEqual(before);
  });

  it('refuses every write with a revoked API key', async () => {
    const page = await openPage();
    const key = await issueKey(owner.principal, {
      name: 'editor',
      scopes: ['read', 'write', 'admin'],
      pathPrefixes: ['*'],
      writeMode: 'direct',
      spaceIds: [DEFAULT_SPACE_ID],
    });
    await revokeKey(owner.principal, key.key.id);
    const before = await stored(page);

    for (const run of [save, upload, restore]) {
      const response = await run(page, { authorization: `Bearer ${key.token}` });
      expect(response.status).toBe(401);
      expect(await response.text()).not.toMatch(/机密/);
    }
    expect(await stored(page)).toEqual(before);
  });
});

const grantExpiries: Record<string, (page: Page) => Promise<() => Promise<unknown>>> = {
  'the space grant': async () => {
    const db = await ensureDbReady();
    const grants = schema.spaceMemberGrants;
    const own = and(eq(grants.spaceId, DEFAULT_SPACE_ID), eq(grants.userId, writer.principal.userId));
    const set = (expiresAt: Date) => db.update(grants).set({ expiresAt }).where(own);
    await set(new Date(Date.now() + 60 * 60 * 1000));
    return () => set(new Date(Date.now() - 1000));
  },
  'the page grant': async (page) => {
    await setRole('editor');
    const db = await ensureDbReady();
    await updatePageAccess(
      db,
      owner.principal,
      { id: DEFAULT_SPACE_ID, visibility: 'public' },
      null,
      { id: page.docId, spaceId: DEFAULT_SPACE_ID, parentId: page.parentId, accessMode: 'inherit' },
      {
        accessMode: 'restricted',
        grants: [
          {
            subjectType: 'user',
            subjectId: writer.principal.userId,
            role: 'editor',
            expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
          },
        ],
      },
    );
    const grants = schema.documentPermissionGrants;
    return () =>
      db
        .update(grants)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(and(eq(grants.documentId, page.docId), eq(grants.subjectId, writer.principal.userId)));
  },
};

describe('a grant that expires while the editor is open', () => {
  it.each(Object.keys(grantExpiries))('saves while %s lasts and refuses every write afterwards', async (name) => {
    const page = await openPage();
    const expire = await grantExpiries[name](page);
    expect((await save(page, { cookie: writer.cookie }, 'blocks')).status).toBe(200);
    const current = { ...page, version: page.version + 1 };

    await expire();
    const before = await stored(current);

    for (const run of [(p: Page, h: Record<string, string>) => save(p, h, 'blocks'), save, upload, restore]) {
      const response = await run(current, { cookie: writer.cookie });
      expect([403, 404]).toContain(response.status);
      expect(await response.clone().text()).not.toMatch(/机密/);
      expect((await failureOf(response))?.kind).toBe('blocked');
    }
    expect(await stored(current)).toEqual(before);
  });
});

describe('saving after being offline', () => {
  it('gets a version conflict instead of overwriting the newer page', async () => {
    const page = await openPage();
    await replaceDoc(owner.principal, {
      space: 'main',
      path: 'child.mdx',
      content: '---\ntitle: 子页面\n---\n\n别人在你断网时保存的版本。\n',
      expectedVersion: page.version,
    });
    const before = await stored(page);

    for (const editor of ['blocks', undefined] as const) {
      const response = await save(page, { cookie: writer.cookie }, editor);
      expect(response.status).toBe(409);
      expect(await failureOf(response)).toEqual({ kind: 'conflict', currentVersion: 3 });
    }
    expect(await stored(page)).toEqual(before);
  });

  it('does not promise that nothing was written when no answer came back', async () => {
    const failed = await fetch('http://127.0.0.1:1/').catch((error: unknown) => error);
    expect(describeSaveFailure(failed)).toEqual({ kind: 'blocked', message: '网络中断', uncertain: true });
  });

  it('says the draft is still in the tab when the server fails', () => {
    expect(describeSaveFailure(new ApiError(502, {}))).toEqual({
      kind: 'other',
      message: expect.stringContaining('未保存的内容还在'),
    });
  });
});
