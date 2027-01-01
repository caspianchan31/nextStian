import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { eq, sql } from 'drizzle-orm';
import { strToU8, zipSync } from 'fflate';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE as adminDocDelete, PATCH as adminDocPatch } from '@/app/api/admin/doc/route';
import { issueKey } from '@/lib/auth/keys';
import { createApiKeyPrincipal, createUserPrincipal, type Principal } from '@/lib/auth/types';
import { closeDb, createPgPool, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { importFromZip } from '@/lib/docs/import-export';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import { createDoc, deleteDoc, moveDoc, readDoc } from '@/lib/docs/service';
import { createDocsMcpServer } from '@/lib/mcp/server';

const owner = createUserPrincipal({ id: 'safety-owner', email: 'safety-owner@example.com', name: 'Owner', role: 'owner' });
const editor = createUserPrincipal({ id: 'safety-editor', email: 'safety-editor@example.com', name: 'Editor', role: 'member' });
const reader = createUserPrincipal({ id: 'safety-reader', email: 'safety-reader@example.com', name: 'Reader', role: 'member' });

const mainSpace = { id: DEFAULT_SPACE_ID, visibility: 'public' as const };

const page = (path: string, parentId?: string) =>
  createDoc(owner, { space: 'main', path, title: path, content: `Body of ${path}`, parentId });

const move = (
  principal: Principal,
  from: string,
  input: { to?: string; parentId?: string | null; confirmWiderAccess?: boolean },
) => moveDoc(principal, { space: 'main', from, to: 'ignored.mdx', ...input });

async function liveRows() {
  const db = await ensureDbReady();
  const rows = await db.select().from(schema.documents).where(eq(schema.documents.spaceId, DEFAULT_SPACE_ID));
  return rows.filter((row) => !row.deletedAt);
}

async function livePaths() {
  return (await liveRows()).map((row) => row.path).sort();
}

async function expectNoOrphans() {
  const rows = await liveRows();
  const ids = new Set(rows.map((row) => row.id));
  expect(rows.filter((row) => row.parentId && !ids.has(row.parentId))).toEqual([]);
}

async function restrict(documentId: string, viewers: Principal[] = []) {
  await updatePageAccess(
    await ensureDbReady(),
    owner,
    mainSpace,
    null,
    { id: documentId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit' },
    {
      accessMode: 'restricted',
      grants: viewers.map((viewer) => ({
        subjectType: 'user' as const,
        subjectId: viewer.kind === 'user' ? viewer.userId : '',
        role: 'viewer' as const,
      })),
    },
  );
}

async function scopedKey(prefixes: string[]) {
  const issued = await issueKey(owner, {
    name: `scoped-${prefixes.join('-')}`,
    scopes: ['read', 'write', 'tree', 'delete'],
    pathPrefixes: prefixes,
    writeMode: 'direct',
    spaceIds: [DEFAULT_SPACE_ID],
  });
  const db = await ensureDbReady();
  const [stored] = await db.select().from(schema.apiKeys).where(eq(schema.apiKeys.id, issued.key.id));
  const principal = createApiKeyPrincipal({
    keyId: stored.id,
    keyName: stored.name,
    userId: owner.userId,
    userRole: 'owner',
    scopes: stored.scopes,
    pathPrefixes: stored.pathPrefixes,
    spaceIds: stored.spaceIds,
  });
  return { token: issued.token, principal, id: stored.id };
}

/** Runs `concurrent` after the next call's pre-checks and before its write transaction. */
async function beforeNextWrite(concurrent: () => Promise<unknown>) {
  const db = await ensureDbReady();
  const original = db.transaction.bind(db);
  const spy = vi.spyOn(db, 'transaction').mockImplementationOnce((async (
    callback: Parameters<typeof original>[0],
  ) => {
    spy.mockRestore();
    await concurrent();
    return original(callback);
  }) as typeof db.transaction);
}

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

beforeEach(async () => {
  await resetDbForTests({ dataDir: 'memory://' });
  const db = await ensureDbReady();
  for (const user of [owner, editor, reader]) {
    await db
      .insert(schema.user)
      .values({ id: user.userId, name: user.name, email: user.email, emailVerified: true, role: user.role })
      .onConflictDoNothing();
  }
  for (const user of [editor, reader]) {
    await db.insert(schema.spaceMembers).values({ spaceId: DEFAULT_SPACE_ID, userId: user.userId, role: 'editor' });
  }
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

describe('deleting a page with child pages', () => {
  it('returns 409 and keeps the hierarchy readable until the children are gone', async () => {
    const parent = await page('parent.mdx');
    const child = await page('child.mdx', parent.docId);

    await expect(deleteDoc(owner, { space: 'main', path: parent.path })).rejects.toMatchObject({
      code: 'has_children',
      status: 409,
    });
    await expect(readDoc(owner, child.path, 'main')).resolves.toMatchObject({ docId: child.docId });

    await deleteDoc(owner, { space: 'main', path: child.path });
    await expect(deleteDoc(owner, { space: 'main', path: parent.path })).resolves.toMatchObject({ deleted: true });
  });

  it('reports 409 over REST', async () => {
    const parent = await page('rest-parent.mdx');
    await page('rest-child.mdx', parent.docId);
    const key = await scopedKey(['*']);
    const response = await adminDocDelete(
      new Request('http://127.0.0.1:3000/api/admin/doc', {
        method: 'DELETE',
        headers: { host: '127.0.0.1:3000', authorization: `Bearer ${key.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ space: 'main', path: parent.path }),
      }),
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: 'has_children' });
  });

  it('checks expectedVersion passed as a query parameter over REST', async () => {
    const target = await page('versioned.mdx');
    const key = await scopedKey(['*']);
    const remove = (version: string) =>
      adminDocDelete(
        new Request(`http://127.0.0.1:3000/api/admin/doc?path=versioned.mdx&space=main&expectedVersion=${version}`, {
          method: 'DELETE',
          headers: { host: '127.0.0.1:3000', authorization: `Bearer ${key.token}` },
        }),
      );

    const stale = await remove(String(target.version + 1));
    expect(stale.status).toBe(409);
    await expect(stale.json()).resolves.toMatchObject({ error: 'version_conflict' });
    for (const invalid of ['', 'abc', '1.5']) expect((await remove(invalid)).status).toBe(400);
    expect(await livePaths()).toContain('versioned.mdx');

    expect((await remove(String(target.version))).status).toBe(200);
    expect(await livePaths()).not.toContain('versioned.mdx');
  });

  it('does not create a child under a parent deleted after the pre-check', async () => {
    const parent = await page('race-parent.mdx');
    await beforeNextWrite(() => deleteDoc(owner, { space: 'main', path: parent.path }));
    await expect(page('race-child.mdx', parent.docId)).rejects.toMatchObject({ code: 'not_found' });
    expect(await livePaths()).not.toContain('race-child.mdx');
  });

  it('rejects a replace import that would strand a child', async () => {
    const parent = await page('import-parent.mdx');
    const child = await page('import-child.mdx', parent.docId);
    const zip = zipSync({ 'import-child.mdx': strToU8('---\ntitle: Kept\n---\n\nKept body') });

    await expect(
      importFromZip(zip, { principal: owner, spaceSlug: 'main', mode: 'replace', confirmReplace: true }),
    ).rejects.toMatchObject({ code: 'has_children' });
    await expect(readDoc(owner, child.path, 'main')).resolves.toMatchObject({ version: 1 });
    await expectNoOrphans();
  });
});

describe('move checks are repeated inside the write transaction', () => {
  it('rejects a target parent deleted after the pre-check', async () => {
    const source = await page('source.mdx');
    const target = await page('target.mdx');
    await beforeNextWrite(() => deleteDoc(owner, { space: 'main', path: target.path }));
    await expect(move(owner, source.path, { parentId: target.docId })).rejects.toMatchObject({ code: 'not_found' });
    expect(await livePaths()).toEqual(['source.mdx']);
  });

  it('rejects a target parent whose edit access was revoked after the pre-check', async () => {
    const source = await page('source.mdx');
    const target = await page('target.mdx');
    await beforeNextWrite(() => restrict(target.docId));
    await expect(move(editor, source.path, { parentId: target.docId })).rejects.toMatchObject({ code: 'not_found' });
    expect(await livePaths()).toEqual(['source.mdx', 'target.mdx']);
  });

  it('builds the destination from the parent path read inside the transaction', async () => {
    const source = await page('source.mdx');
    const target = await page('target.mdx');
    await beforeNextWrite(() => move(owner, target.path, { to: 'renamed.mdx' }));
    await expect(move(owner, source.path, { parentId: target.docId })).resolves.toMatchObject({
      path: 'renamed/source.mdx',
    });
  });
});

describe('subtree permissions', () => {
  it('refuses to carry a page that is outside the key prefix', async () => {
    const root = await page('allowed/root.mdx');
    await page('private/child.mdx', root.docId);
    const target = await page('allowed/target.mdx');
    const key = await scopedKey(['allowed']);

    await expect(move(key.principal, root.path, { parentId: target.docId })).rejects.toMatchObject({
      code: 'forbidden',
      message: expect.not.stringContaining('private'),
    });
    expect(await livePaths()).toEqual(['allowed/root.mdx', 'allowed/target.mdx', 'private/child.mdx']);
  });

  it('refuses a parent-picker destination outside the key prefix', async () => {
    const root = await page('allowed/root.mdx');
    const key = await scopedKey(['allowed']);
    await expect(move(key.principal, root.path, { parentId: null })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it.each(['parent picker', 'legacy path'])('refuses to carry a restricted page the mover cannot manage (%s)', async (mode) => {
    const root = await page('root.mdx');
    const hidden = await page('root/hidden.mdx', root.docId);
    const target = await page('target.mdx');
    await restrict(hidden.docId);

    await expect(
      move(editor, root.path, mode === 'parent picker' ? { parentId: target.docId } : { to: 'moved.mdx' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(await livePaths()).toEqual(['root.mdx', 'root/hidden.mdx', 'target.mdx']);
  });

  it('does not let an already orphaned page block moving its folder', async () => {
    const root = await page('root.mdx');
    const gone = await page('gone.mdx');
    const orphan = await page('root/orphan.mdx', gone.docId);
    const db = await ensureDbReady();
    await db.update(schema.documents).set({ deletedAt: new Date() }).where(eq(schema.documents.id, gone.docId));

    await expect(move(owner, root.path, { to: 'renamed.mdx' })).resolves.toMatchObject({ path: 'renamed.mdx' });
    expect((await liveRows()).find((row) => row.id === orphan.docId)).toMatchObject({
      path: 'renamed/orphan.mdx',
      parentId: gone.docId,
    });
  });

  it('leaves parentId-only descendants in place on a legacy path rename', async () => {
    const root = await page('root.mdx');
    const linked = await page('linked.mdx', root.docId);
    await restrict(linked.docId);
    await expect(move(editor, root.path, { to: 'renamed.mdx' })).resolves.toMatchObject({ path: 'renamed.mdx' });
    expect(await livePaths()).toEqual(['linked.mdx', 'renamed.mdx']);
  });
});

describe('moves that widen visibility need confirmation', () => {
  async function restrictedFamily() {
    const secret = await page('secret.mdx');
    const child = await page('secret/child.mdx', secret.docId);
    await restrict(secret.docId, [editor]);
    return { secret, child };
  }

  it('blocks leaving a restricted parent until confirmed', async () => {
    const { child } = await restrictedFamily();
    await expect(readDoc(reader, child.path, 'main')).rejects.toMatchObject({ code: 'not_found' });

    await expect(move(editor, child.path, { parentId: null })).rejects.toMatchObject({
      code: 'confirmation_required',
      status: 409,
      details: { confirm: 'confirmWiderAccess', reasons: ['restricted_ancestor'] },
    });
    expect(await livePaths()).toEqual(['secret.mdx', 'secret/child.mdx']);

    await expect(move(editor, child.path, { parentId: null, confirmWiderAccess: true })).resolves.toMatchObject({
      path: 'child.mdx',
    });
    await expect(readDoc(reader, 'child.mdx', 'main')).resolves.toMatchObject({ docId: child.docId });
  });

  it('detaches a child whose path does not change', async () => {
    const secret = await page('secret.mdx');
    const child = await page('loose.mdx', secret.docId);
    await restrict(secret.docId, [editor]);

    await expect(move(editor, child.path, { parentId: null })).rejects.toMatchObject({ code: 'confirmation_required' });
    await expect(move(editor, child.path, { parentId: null, confirmWiderAccess: true })).resolves.toMatchObject({
      path: 'loose.mdx',
    });
    expect((await liveRows()).find((row) => row.id === child.docId)?.parentId).toBeNull();
  });

  it('asks only when the new restricted parent admits someone new', async () => {
    const { child } = await restrictedFamily();
    const narrower = await page('narrower.mdx');
    await restrict(narrower.docId, [editor]);
    const wider = await page('wider.mdx');
    await restrict(wider.docId, [editor, reader]);

    await expect(move(owner, child.path, { parentId: narrower.docId })).resolves.toMatchObject({
      path: 'narrower/child.mdx',
    });
    await expect(move(owner, 'narrower/child.mdx', { parentId: wider.docId })).rejects.toMatchObject({
      code: 'confirmation_required',
    });
  });

  it('does not ask for narrowing moves or legacy renames under the same parent', async () => {
    const { child, secret } = await restrictedFamily();
    const open = await page('open.mdx');
    await expect(move(editor, child.path, { to: 'elsewhere.mdx' })).resolves.toMatchObject({ path: 'elsewhere.mdx' });
    await expect(move(owner, open.path, { parentId: secret.docId })).resolves.toMatchObject({ path: 'secret/open.mdx' });
  });

  it('asks when an ACL change after the pre-check makes the move widening', async () => {
    const secret = await page('secret.mdx');
    const child = await page('secret/child.mdx', secret.docId);
    await beforeNextWrite(() => restrict(secret.docId, [editor]));
    await expect(move(editor, child.path, { parentId: null })).rejects.toMatchObject({ code: 'confirmation_required' });
  });

  it('asks before a legacy path move exposes a page to a prefix-scoped key', async () => {
    const draft = await page('drafts/note.mdx');
    await page('guides/intro.mdx');
    const key = await scopedKey(['guides']);

    await expect(move(owner, draft.path, { to: 'guides/note.mdx' })).rejects.toMatchObject({
      code: 'confirmation_required',
      details: { reasons: ['api_key_access'] },
    });
    const db = await ensureDbReady();
    await db.update(schema.apiKeys).set({ revokedAt: new Date() }).where(eq(schema.apiKeys.id, key.id));
    await expect(move(owner, draft.path, { to: 'guides/note.mdx' })).resolves.toMatchObject({ path: 'guides/note.mdx' });
  });

  it('asks when a rename exposes a linked child that does not itself move', async () => {
    const parent = await page('drafts/parent.mdx');
    await page('guides/linked.mdx', parent.docId);
    await page('guides/intro.mdx');
    const key = await scopedKey(['guides']);
    await expect(readDoc(key.principal, 'guides/linked.mdx', 'main')).rejects.toMatchObject({ code: 'not_found' });

    await expect(move(owner, parent.path, { to: 'guides/parent.mdx' })).rejects.toMatchObject({
      code: 'confirmation_required',
      details: { reasons: ['api_key_access'] },
    });
  });

  it('requires an explicit boolean over REST', async () => {
    const { child } = await restrictedFamily();
    const key = await scopedKey(['*']);
    const db = await ensureDbReady();
    const secretRow = (await liveRows()).find((row) => row.path === 'secret.mdx')!;
    await db.insert(schema.documentPermissions).values({
      spaceId: DEFAULT_SPACE_ID,
      documentId: secretRow.id,
      subjectType: 'api_key',
      subjectId: key.id,
      role: 'viewer',
    });
    const patch = (extra: Record<string, unknown>) =>
      adminDocPatch(
        new Request('http://127.0.0.1:3000/api/admin/doc', {
          method: 'PATCH',
          headers: { host: '127.0.0.1:3000', authorization: `Bearer ${key.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ space: 'main', from: child.path, to: 'out.mdx', parentId: null, ...extra }),
        }),
      );

    const blocked = await patch({});
    expect(blocked.status).toBe(409);
    await expect(blocked.json()).resolves.toMatchObject({
      error: 'confirmation_required',
      confirm: 'confirmWiderAccess',
    });
    expect((await patch({ confirmWiderAccess: 'true' })).status).toBe(400);
    expect((await patch({ confirmWiderAccess: true })).status).toBe(200);
  });

  it('requires the same flag over MCP', async () => {
    const { child } = await restrictedFamily();
    const key = createApiKeyPrincipal({
      keyId: 'safety-mcp',
      keyName: 'safety-mcp',
      userId: owner.userId,
      userRole: 'owner',
      pagePermissionSubject: { type: 'user', id: editor.userId },
      scopes: ['read', 'write', 'tree'],
      pathPrefixes: ['*'],
      spaceIds: [DEFAULT_SPACE_ID],
    });
    const server = createDocsMcpServer(key);
    const client = new Client({ name: 'safety', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const call = (extra: Record<string, unknown>) =>
      client.callTool({
        name: 'move_doc',
        arguments: { space: 'main', from: child.path, to: 'out.mdx', parentId: null, ...extra },
      });

    const blocked = await call({});
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked.content)).toContain('confirmation_required');
    expect((await call({ confirmWiderAccess: true })).isError).toBeFalsy();
    await client.close();
    await server.close();
  });
});

describe('index pages', () => {
  it.each([
    ['index.mdx', 'home.mdx'],
    ['guides/index.mdx', 'guides/intro.mdx'],
  ])('renames %s to %s with a legacy path move', async (from, to) => {
    await page(from);
    await page('guides/sibling.mdx');
    await expect(move(owner, from, { to })).resolves.toMatchObject({ path: to });
    expect(await livePaths()).toEqual(['guides/sibling.mdx', to].sort());
  });

  it('moves a folder index together with its directory and folder metadata', async () => {
    const index = await page('guides/index.mdx');
    await page('guides/a.mdx');
    await page('guides/sub/b.mdx');
    const target = await page('target.mdx');
    const db = await ensureDbReady();
    for (const [folder, meta] of [
      ['', { pages: ['guides', 'target'] }],
      ['guides', { title: 'Guides', pages: ['a', 'sub'] }],
      ['guides/sub', { title: 'Sub' }],
    ] as const) {
      await db
        .insert(schema.folderMeta)
        .values({ spaceId: DEFAULT_SPACE_ID, folder, meta, version: 1, updatedAt: new Date() })
        .onConflictDoUpdate({ target: [schema.folderMeta.spaceId, schema.folderMeta.folder], set: { meta } });
    }
    const folders = async () =>
      new Map((await db.select().from(schema.folderMeta)).map((row) => [row.folder, row.meta]));

    await expect(move(owner, index.path, { parentId: target.docId })).resolves.toMatchObject({
      path: 'target/guides/index.mdx',
    });
    expect(await livePaths()).toEqual([
      'target.mdx',
      'target/guides/a.mdx',
      'target/guides/index.mdx',
      'target/guides/sub/b.mdx',
    ]);
    let meta = await folders();
    expect([...meta.keys()].filter((folder) => folder.startsWith('/'))).toEqual([]);
    expect(meta.get('target/guides')).toMatchObject({ title: 'Guides', pages: ['a', 'sub'] });
    expect(meta.get('target/guides/sub')).toMatchObject({ title: 'Sub' });
    expect((meta.get('') as { pages: string[] }).pages).toEqual(['target']);

    await expect(move(owner, 'target/guides/index.mdx', { parentId: null })).resolves.toMatchObject({
      path: 'guides/index.mdx',
    });
    meta = await folders();
    expect(meta.get('guides')).toMatchObject({ title: 'Guides' });
    expect((meta.get('') as { pages: string[] }).pages).toEqual(['target', 'guides']);
  });

  it('keeps the space home page and root metadata in place', async () => {
    const home = await page('index.mdx');
    const target = await page('target.mdx');
    await expect(move(owner, home.path, { parentId: target.docId })).rejects.toMatchObject({ code: 'bad_request' });
    expect(await livePaths()).toEqual(['index.mdx', 'target.mdx']);
  });

  it('keeps the folder listing when only the parent link changes', async () => {
    const parent = await page('parent.mdx');
    const child = await page('child.mdx', parent.docId);
    const db = await ensureDbReady();
    await db
      .insert(schema.folderMeta)
      .values({ spaceId: DEFAULT_SPACE_ID, folder: '', meta: { pages: ['parent', 'child'] }, version: 1, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: [schema.folderMeta.spaceId, schema.folderMeta.folder],
        set: { meta: { pages: ['parent', 'child'] } },
      });

    await move(owner, child.path, { parentId: null });
    const [root] = await db.select().from(schema.folderMeta).where(eq(schema.folderMeta.folder, ''));
    expect((root.meta as { pages: string[] }).pages).toEqual(['parent', 'child']);
  });
});

describe.runIf(Boolean(process.env.DATABASE_URL))('PostgreSQL row-lock ordering', () => {
  /** Holds the space row so both operations pass their pre-checks, then lets them run in queue order. */
  async function queued(first: () => Promise<unknown>, second: () => Promise<unknown>) {
    const db = await ensureDbReady();
    const settle = (operation: () => Promise<unknown>) =>
      operation().then(
        () => 'ok',
        (error: { code?: string }) => error.code ?? String(error),
      );
    let results!: [Promise<string>, Promise<string>];
    // The test pool is tiny and fully used by the holder and both waiters, so observe on a separate one.
    const observer = createPgPool(process.env.DATABASE_URL!, { max: 1 });
    const hold = db.transaction(async (tx) => {
      const holder = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
      const holderPid = Number((holder as unknown as { rows: Array<{ pid: number }> }).rows[0].pid);
      await tx.select().from(schema.spaces).where(eq(schema.spaces.id, DEFAULT_SPACE_ID)).for('no key update');
      const waitFor = async (expected: number) => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const result = await observer.query(
            `WITH RECURSIVE blocked(pid) AS (
              SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))
              UNION
              SELECT a.pid FROM pg_stat_activity a JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid))
            )
            SELECT count(*)::int AS waiting FROM blocked`,
            [holderPid],
          );
          if (Number(result.rows[0].waiting) >= expected) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error(`Timed out waiting for ${expected} lock waiter(s)`);
      };
      const started = settle(first);
      await waitFor(1);
      results = [started, settle(second)];
      await waitFor(2);
    });
    try {
      await hold;
    } finally {
      await observer.end();
    }
    return Promise.all(results);
  }

  async function pair() {
    const source = await page('source.mdx');
    const target = await page('target.mdx');
    return { source, target };
  }

  it('delete then move into the deleted parent', async () => {
    const { source, target } = await pair();
    await expect(
      queued(
        () => deleteDoc(owner, { space: 'main', path: target.path }),
        () => move(owner, source.path, { parentId: target.docId }),
      ),
    ).resolves.toEqual(['ok', 'not_found']);
    await expectNoOrphans();
  });

  it('move into a parent then delete it', async () => {
    const { source, target } = await pair();
    await expect(
      queued(
        () => move(owner, source.path, { parentId: target.docId }),
        () => deleteDoc(owner, { space: 'main', path: target.path }),
      ),
    ).resolves.toEqual(['ok', 'has_children']);
    await expectNoOrphans();
  });

  it('delete then create a child', async () => {
    const { target } = await pair();
    await expect(
      queued(
        () => deleteDoc(owner, { space: 'main', path: target.path }),
        () => page('late.mdx', target.docId),
      ),
    ).resolves.toEqual(['ok', 'not_found']);
    await expectNoOrphans();
  });

  it('revoke access on the target then move into it', async () => {
    const { source, target } = await pair();
    await expect(
      queued(
        () => restrict(target.docId),
        () => move(editor, source.path, { parentId: target.docId }),
      ),
    ).resolves.toEqual(['ok', 'not_found']);
  });

  it('restrict the old parent then move out of it', async () => {
    const secret = await page('secret.mdx');
    const child = await page('secret/child.mdx', secret.docId);
    await expect(
      queued(
        () => restrict(secret.docId, [editor]),
        () => move(editor, child.path, { parentId: null }),
      ),
    ).resolves.toEqual(['ok', 'confirmation_required']);
  });

  it('crossing moves cannot form a cycle', async () => {
    const { source, target } = await pair();
    await expect(
      queued(
        () => move(owner, source.path, { parentId: target.docId }),
        () => move(owner, target.path, { parentId: source.docId }),
      ),
    ).resolves.toEqual(['ok', 'bad_request']);
    await expectNoOrphans();
  });
});
