import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as permissionsGet } from '@/app/api/admin/doc/permissions/route';
import * as principalMod from '@/lib/auth/principal';
import { createApiKeyPrincipal, createUserPrincipal, type PageRole, type Principal, type UserRole } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import type { AccessSubject, EffectiveAccess } from '@/lib/docs/effective-access';

const user = (id: string, role: UserRole = 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });

const owner = user('eff-owner', 'owner');
const spaceAdmin = user('eff-space-admin');
const siteAdmin = user('eff-site-admin', 'admin');
const editor = user('eff-editor');
const reader = user('eff-reader');
const outsider = user('eff-outsider');
const disabled = user('eff-disabled');

type Grant = { subjectType: 'user' | 'api_key'; subjectId: string; role: PageRole };
const grant = (subject: ReturnType<typeof user>, role: PageRole): Grant => ({
  subjectType: 'user',
  subjectId: subject.userId,
  role,
});

async function page(id: string, parentId: string | null = null) {
  const db = await ensureDbReady();
  await db.insert(schema.documents).values({
    id,
    spaceId: DEFAULT_SPACE_ID,
    parentId,
    path: `${id}.mdx`,
    title: `Title of ${id}`,
    content: id,
    contentHash: id,
  });
}

async function restrict(documentId: string, grants: Grant[] = []) {
  const db = await ensureDbReady();
  await db.update(schema.documents).set({ accessMode: 'restricted' }).where(eq(schema.documents.id, documentId));
  if (grants.length > 0) {
    await db
      .insert(schema.documentPermissions)
      .values(grants.map((entry) => ({ ...entry, spaceId: DEFAULT_SPACE_ID, documentId })));
  }
}

async function apiKey(
  id: string,
  creator: ReturnType<typeof user>,
  input: { scopes: ('read' | 'write' | 'tree' | 'delete')[]; pathPrefixes?: string[]; revoked?: boolean },
) {
  const db = await ensureDbReady();
  await db.insert(schema.apiKeys).values({
    id,
    userId: creator.userId,
    name: `Name of ${id}`,
    keyPrefix: `prefix-${id}`,
    keyHash: `hash-${id}`,
    scopes: input.scopes,
    pathPrefixes: input.pathPrefixes ?? [],
    spaceIds: [DEFAULT_SPACE_ID],
    revokedAt: input.revoked ? new Date() : null,
  });
  return { subjectType: 'api_key' as const, subjectId: id };
}

async function request(principal: Principal, documentId: string) {
  const spy = vi.spyOn(principalMod, 'requireAuthenticated').mockResolvedValue(principal as never);
  try {
    return await permissionsGet(
      new Request(`http://127.0.0.1:3000/api/admin/doc/permissions?space=main&documentId=${documentId}`, {
        headers: { origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000' },
      }),
    );
  } finally {
    spy.mockRestore();
  }
}

async function effective(principal: Principal, documentId: string): Promise<EffectiveAccess> {
  const response = await request(principal, documentId);
  expect(response.status).toBe(200);
  return (await response.json()).effective;
}

function subject(access: EffectiveAccess, id: string): AccessSubject | undefined {
  return access.subjects?.find((entry) => entry.subjectId === id);
}

beforeEach(async () => {
  await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
  const db = await ensureDbReady();
  for (const person of [owner, spaceAdmin, siteAdmin, editor, reader, outsider, disabled]) {
    await db.insert(schema.user).values({
      id: person.userId,
      name: person.name,
      email: person.email,
      emailVerified: true,
      role: person.role,
      disabledAt: person === disabled ? new Date() : null,
    });
  }
  await db.insert(schema.spaceMembers).values(
    (
      [
        [spaceAdmin, 'admin'],
        [editor, 'editor'],
        [reader, 'viewer'],
        [disabled, 'editor'],
      ] as const
    ).map(([person, role]) => ({ spaceId: DEFAULT_SPACE_ID, userId: person.userId, role })),
  );
  await page('parent');
  await page('child', 'parent');
});

afterAll(async () => {
  await closeDb();
});

describe('effective page access', () => {
  it('follows space roles when nothing on the chain is restricted', async () => {
    const access = await effective(owner, 'child');

    expect(access.viewer).toEqual({ level: 'manager' });
    expect(access.restrictions).toEqual([]);
    expect(access.subjects?.map((entry) => entry.subjectId)).toEqual([
      editor.userId,
      owner.userId,
      reader.userId,
      spaceAdmin.userId,
    ]);
    expect(subject(access, editor.userId)).toEqual({
      subjectType: 'user',
      subjectId: editor.userId,
      name: editor.name,
      spaceRole: 'editor',
      level: 'manager',
      reason: 'space_role',
      blockedBy: null,
    });
    expect(subject(access, reader.userId)).toMatchObject({ level: 'viewer', reason: 'space_role' });
    expect(subject(access, spaceAdmin.userId)).toMatchObject({ level: 'manager', reason: 'space_admin' });
    expect(subject(access, owner.userId)).toMatchObject({ spaceRole: 'owner', reason: 'space_admin' });
  });

  it('inherits visibility from a restricted parent without inheriting the parent role', async () => {
    await restrict('parent', [grant(editor, 'viewer')]);
    const access = await effective(owner, 'child');
    const blockedBy = { documentId: 'parent', title: 'Title of parent', self: false };

    expect(access.restrictions).toEqual([blockedBy]);
    expect(subject(access, editor.userId)).toMatchObject({ level: 'manager', reason: 'space_role', blockedBy: null });
    expect(subject(access, reader.userId)).toMatchObject({ level: 'none', reason: 'blocked', blockedBy });
    expect((await effective(editor, 'child')).viewer).toEqual({ level: 'manager' });
    expect((await effective(editor, 'parent')).viewer).toEqual({ level: 'viewer' });
  });

  it('applies page grants within the space role and lets space admins through', async () => {
    await restrict('child', [grant(editor, 'editor'), grant(reader, 'manager'), grant(outsider, 'editor')]);
    const access = await effective(owner, 'child');
    const self = { documentId: 'child', title: 'Title of child', self: true };

    expect(access.restrictions).toEqual([self]);
    expect(subject(access, editor.userId)).toMatchObject({ level: 'editor', reason: 'page_grant' });
    expect(subject(access, reader.userId)).toMatchObject({ level: 'viewer', reason: 'page_grant' });
    expect(subject(access, outsider.userId)).toMatchObject({ level: 'viewer', spaceRole: null, reason: 'page_grant' });
    expect(subject(access, spaceAdmin.userId)).toMatchObject({ level: 'manager', reason: 'space_admin' });
    expect(subject(access, siteAdmin.userId)).toMatchObject({ level: 'viewer', spaceRole: null, reason: 'space_admin' });
  });

  it('lists restricted chains root first and reports the ancestor that blocks a grant', async () => {
    await restrict('parent');
    await restrict('child', [grant(editor, 'manager')]);
    const access = await effective(owner, 'child');

    expect(access.restrictions.map((entry) => [entry.documentId, entry.self])).toEqual([
      ['parent', false],
      ['child', true],
    ]);
    expect(subject(access, editor.userId)).toMatchObject({
      level: 'none',
      reason: 'blocked',
      blockedBy: { documentId: 'parent', title: 'Title of parent', self: false },
    });
    expect((await request(editor, 'child')).status).toBe(404);
  });

  it('reports this page as the blocker for a member without a grant', async () => {
    await restrict('child');
    const access = await effective(owner, 'child');

    expect(subject(access, editor.userId)).toMatchObject({
      level: 'none',
      blockedBy: { documentId: 'child', self: true },
    });
  });

  it('evaluates API key grants as the key intersected with its creator', async () => {
    const writer = await apiKey('key-writer', editor, { scopes: ['read', 'write'] });
    const capped = await apiKey('key-capped', reader, { scopes: ['read', 'write', 'tree'] });
    const scopedAway = await apiKey('key-scoped', editor, { scopes: ['read', 'write'], pathPrefixes: ['elsewhere'] });
    const byAdmin = await apiKey('key-admin', spaceAdmin, { scopes: ['read', 'write', 'tree'] });
    const revoked = await apiKey('key-revoked', editor, { scopes: ['read'], revoked: true });
    const byDisabled = await apiKey('key-disabled', disabled, { scopes: ['read'] });
    await restrict('child', [
      { ...writer, role: 'manager' },
      { ...capped, role: 'editor' },
      { ...scopedAway, role: 'editor' },
      { ...byAdmin, role: 'viewer' },
      { ...revoked, role: 'manager' },
      { ...byDisabled, role: 'manager' },
      grant(disabled, 'manager'),
    ]);
    const response = await request(owner, 'child');
    const body = await response.text();
    const access: EffectiveAccess = JSON.parse(body).effective;

    expect(subject(access, 'key-writer')).toEqual({
      subjectType: 'api_key',
      subjectId: 'key-writer',
      name: 'Name of key-writer',
      spaceRole: 'editor',
      level: 'editor',
      reason: 'page_grant',
      blockedBy: null,
      writeMode: 'direct',
    });
    expect(subject(access, 'key-capped')).toMatchObject({ level: 'viewer', spaceRole: 'viewer' });
    expect(subject(access, 'key-scoped')).toMatchObject({ level: 'none', reason: 'blocked', blockedBy: null });
    expect(subject(access, 'key-admin')).toMatchObject({ level: 'viewer', reason: 'page_grant' });
    expect(subject(access, 'key-revoked')).toBeUndefined();
    expect(subject(access, 'key-disabled')).toBeUndefined();
    expect(subject(access, disabled.userId)).toBeUndefined();
    expect(body).not.toContain('hash-');
    expect(body).not.toContain('prefix-');
  });

  it('returns subjects only to requesters who can manage the page', async () => {
    await restrict('child', [grant(editor, 'editor'), grant(reader, 'viewer')]);

    expect(await effective(editor, 'child')).toMatchObject({ viewer: { level: 'editor' }, subjects: null });
    expect(await effective(reader, 'child')).toMatchObject({ viewer: { level: 'viewer' }, subjects: null });

    const key = createApiKeyPrincipal({
      keyId: 'key-requester',
      keyName: 'Requester',
      userId: owner.userId,
      userRole: 'owner',
      scopes: ['read'],
      pathPrefixes: [],
      spaceIds: [DEFAULT_SPACE_ID],
    });
    expect(await effective(key, 'parent')).toMatchObject({ viewer: { level: 'viewer' }, subjects: null });
  });

  it('keeps hidden pages a 404', async () => {
    await restrict('parent');

    expect((await request(reader, 'child')).status).toBe(404);
    expect((await request(outsider, 'parent')).status).toBe(404);
  });
});
