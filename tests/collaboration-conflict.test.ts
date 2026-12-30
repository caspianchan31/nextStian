import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as conflictGet } from '@/app/api/collab/conflict/route';
import * as principalMod from '@/lib/auth/principal';
import {
  ANONYMOUS_PRINCIPAL,
  createApiKeyPrincipal,
  createUserPrincipal,
  type Principal,
} from '@/lib/auth/types';
import { describeConflict } from '@/lib/collab/conflicts';
import { writeBlocker } from '@/lib/collab/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import { createDoc, deleteDoc, moveDoc, replaceDoc } from '@/lib/docs/service';

const person = (id: string, role: 'owner' | 'member' = 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });

const owner = person('conflict-owner', 'owner');
const viewer = person('conflict-viewer');
const outsider = person('conflict-outsider');

const key = (pathPrefixes: string[], spaceIds = [DEFAULT_SPACE_ID]) =>
  createApiKeyPrincipal({
    keyId: 'conflict-key',
    keyName: 'Conflict bot',
    userId: owner.userId,
    userRole: 'owner',
    scopes: ['read', 'write'],
    pathPrefixes,
    spaceIds,
  });

const source = (body: string) => `---\ntitle: Page\n---\n\n${body}`;

let db: AppDb;

const page = (path: string, parentId?: string, space = 'main') =>
  createDoc(owner, { space, path, title: 'Page', content: 'first', parentId });

const save = (path: string, expectedVersion: number, body: string) =>
  replaceDoc(owner, { space: 'main', path, content: source(body), expectedVersion, summary: body });

const report = (principal: Principal, documentId: string, baseVersion: number) =>
  describeConflict(principal, { documentId, baseVersion });

const notFound = { code: 'not_found' };

beforeEach(async () => {
  db = await resetDbForTests();
  await db.insert(schema.user).values(
    [owner, viewer, outsider].map((user) => ({
      id: user.userId,
      name: user.name,
      email: user.email,
      emailVerified: true,
      role: user.role,
    })),
  );
  await db.insert(schema.spaceMembers).values({ spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' });
});

afterAll(async () => {
  await closeDb();
});

describe('conflict explanation', () => {
  it('names a missing permission, which a write answers like a missing page', async () => {
    const created = await page('guides/page.mdx');
    await db.update(schema.spaceMembers).set({ role: 'editor' }).where(eq(schema.spaceMembers.userId, viewer.userId));
    await updatePageAccess(
      db,
      owner,
      { id: DEFAULT_SPACE_ID, visibility: 'public', allowMcpWrite: true },
      null,
      { id: created.docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit' },
      { accessMode: 'restricted', grants: [{ subjectType: 'user', subjectId: viewer.userId, role: 'viewer' }] },
    );

    await expect(
      replaceDoc(viewer, { space: 'main', path: created.path, content: source('mine'), expectedVersion: created.version }),
    ).rejects.toMatchObject(notFound);

    const result = await report(viewer, created.docId, created.version);
    expect(writeBlocker(result, true)).toBe('permission');
    expect(writeBlocker(result, false)).toBeNull();
    expect(writeBlocker({ state: 'unchanged', moved: true }, true)).toBe('path');
    expect(writeBlocker({ state: 'changed', moved: false }, true)).toBeNull();
  });

  it('tells an unchanged page from a changed one, newest revision first', async () => {
    const created = await page('guides/page.mdx');
    await expect(report(viewer, created.docId, created.version)).resolves.toMatchObject({
      state: 'unchanged',
      moved: false,
      revisions: [],
    });

    const second = await save(created.path, created.version, 'second');
    const third = await save(created.path, second.version, 'third');
    const result = await report(viewer, created.docId, created.version);

    expect(result).toMatchObject({
      state: 'changed',
      baseVersion: created.version,
      currentVersion: third.version,
      currentContent: source('third'),
      path: 'guides/page.mdx',
      moved: false,
    });
    expect(result.revisions.map((revision) => [revision.version, revision.actorName, revision.action])).toEqual([
      [third.version, owner.name, 'replace'],
      [second.version, owner.name, 'replace'],
    ]);
  });

  it('reports a move and then a deletion without returning deleted content', async () => {
    const created = await page('guides/page.mdx');
    await moveDoc(owner, { space: 'main', from: created.path, to: 'guides/renamed.mdx' });
    await expect(report(viewer, created.docId, created.version)).resolves.toMatchObject({
      state: 'changed',
      moved: true,
      path: 'guides/renamed.mdx',
    });

    await deleteDoc(owner, { space: 'main', path: 'guides/renamed.mdx' });
    const deleted = await report(viewer, created.docId, created.version);
    expect(deleted).toMatchObject({ state: 'deleted', currentContent: '' });
    expect(deleted.revisions[0]).toMatchObject({ action: 'delete', actorName: owner.name });
  });

  it('answers 404 under a restricted ancestor, for live and deleted pages', async () => {
    const parent = await page('guides/parent.mdx');
    const child = await page('guides/parent/child.mdx', parent.docId);
    await updatePageAccess(
      db,
      owner,
      { id: DEFAULT_SPACE_ID, visibility: 'public', allowMcpWrite: true },
      null,
      { id: parent.docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit' },
      { accessMode: 'restricted', grants: [] },
    );

    await expect(report(viewer, child.docId, child.version)).rejects.toMatchObject(notFound);
    await expect(report(owner, child.docId, child.version)).resolves.toMatchObject({ state: 'unchanged' });

    await deleteDoc(owner, { space: 'main', path: child.path });
    await expect(report(viewer, child.docId, child.version)).rejects.toMatchObject(notFound);
  });

  it('answers 404 across spaces and to people outside the space', async () => {
    await db.insert(schema.spaces).values({
      id: 'space_conflict_other',
      slug: 'other',
      name: 'Other',
      visibility: 'private',
    });
    const elsewhere = await page('secret.mdx', undefined, 'other');
    const here = await page('guides/page.mdx');

    await expect(report(viewer, elsewhere.docId, elsewhere.version)).rejects.toMatchObject(notFound);
    await expect(report(key([]), elsewhere.docId, elsewhere.version)).rejects.toMatchObject(notFound);
    await expect(report(outsider, here.docId, here.version)).rejects.toMatchObject(notFound);
    await expect(report(viewer, 'doc_missing', 1)).rejects.toMatchObject(notFound);
    await expect(report(ANONYMOUS_PRINCIPAL, here.docId, 1)).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('keeps API keys inside their path prefix, revision history included', async () => {
    const created = await page('drafts/page.mdx');
    const second = await save(created.path, created.version, 'outside the prefix');
    await expect(report(key(['guides']), created.docId, created.version)).rejects.toMatchObject(notFound);

    await moveDoc(owner, { space: 'main', from: created.path, to: 'guides/page.mdx' });
    const result = await report(key(['guides']), created.docId, created.version);

    expect(result).toMatchObject({ state: 'changed', moved: true });
    expect(result.revisions.map((revision) => revision.version)).toEqual([second.version + 1]);
    expect(JSON.stringify(result.revisions)).not.toContain('outside the prefix');
  });

  it('serves the report over HTTP and rejects a bad base version', async () => {
    const created = await page('guides/page.mdx');
    const spy = vi.spyOn(principalMod, 'requireAuthenticated').mockResolvedValue(viewer);
    const get = (query: string) =>
      conflictGet(
        new Request(`http://127.0.0.1:3000/api/collab/conflict?${query}`, {
          headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' },
        }),
      );
    try {
      const response = await get(`documentId=${created.docId}&baseVersion=${created.version}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(await response.json()).toMatchObject({ state: 'unchanged', documentId: created.docId });
      expect((await get(`documentId=${created.docId}&baseVersion=abc`)).status).toBe(400);
      expect((await get('baseVersion=1')).status).toBe(400);
    } finally {
      spy.mockRestore();
    }
  });
});
