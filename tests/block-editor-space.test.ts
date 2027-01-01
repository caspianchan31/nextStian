import { readFileSync } from 'node:fs';
import path from 'node:path';
import { and, asc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PUT as adminDocPut } from '@/app/api/admin/doc/route';
import { purgeAuditEvents } from '@/lib/audit/retention';
import { issueKey } from '@/lib/auth/keys';
import { createUserPrincipal, type UserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import { createDoc, deleteDoc, readDoc, replaceDoc } from '@/lib/docs/service';
import { recordBlockSaveTx } from '@/lib/editor/conversion';
import { rollbackBlockEditor } from '@/lib/editor/rollback';
import { getSpaceForPrincipal, updateSpace } from '@/lib/spaces/service';

const order = vi.hoisted(() => [] as string[]);
/** The revision action whose insert fails, to break a write transaction partway. */
const fault = vi.hoisted(() => ({ action: '' }));

vi.mock('@/lib/docs/revisions', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/docs/revisions')>();
  return {
    ...original,
    insertRevisionTx: (...args: Parameters<typeof original.insertRevisionTx>) => {
      order.push(`revision:${args[1].action}`);
      if (args[1].action === fault.action) throw new Error('injected failure');
      return original.insertRevisionTx(...args);
    },
  };
});

vi.mock('@/lib/editor/document', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/editor/document')>();
  return {
    ...original,
    openBlockDocument: (...args: Parameters<typeof original.openBlockDocument>) => {
      order.push('parse');
      return original.openBlockDocument(...args);
    },
  };
});

const person = (key: string, role: 'owner' | 'member') =>
  createUserPrincipal({ id: `blocks-${key}`, email: `blocks-${key}@example.com`, name: key, role });

const owner = person('owner', 'owner');
const spaceAdmin = person('admin', 'member');
const editor = person('editor', 'member');
const viewer = person('viewer', 'member');

const BODY = '## 标题\n\n第一段。\n\n<Callout>\n提示内容\n</Callout>\n';

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

beforeEach(async () => {
  await resetDbForTests({ dataDir: 'memory://' });
  const db = await ensureDbReady();
  for (const user of [owner, spaceAdmin, editor, viewer]) {
    await db
      .insert(schema.user)
      .values({ id: user.userId, name: user.name, email: user.email, emailVerified: true, role: user.role })
      .onConflictDoNothing();
  }
  for (const [user, role] of [
    [spaceAdmin, 'admin'],
    [editor, 'editor'],
    [viewer, 'viewer'],
  ] as const) {
    await db.insert(schema.spaceMembers).values({ spaceId: DEFAULT_SPACE_ID, userId: user.userId, role });
  }
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

const enable = () => updateSpace(owner, 'main', { blockEditor: true });

const page = (path: string) => createDoc(owner, { space: 'main', path, title: path, content: BODY });

async function row(id: string) {
  const db = await ensureDbReady();
  const [found] = await db.select().from(schema.documents).where(eq(schema.documents.id, id));
  return found;
}

async function revisionsOf(id: string) {
  const db = await ensureDbReady();
  return db
    .select()
    .from(schema.revisions)
    .where(eq(schema.revisions.documentId, id))
    .orderBy(asc(schema.revisions.version));
}

async function blockEvents() {
  const db = await ensureDbReady();
  return db.select().from(schema.auditEvents).where(eq(schema.auditEvents.eventType, 'editor.block_saved'));
}

async function save(
  id: string,
  addition: string,
  options: { as?: UserPrincipal; editor?: 'blocks'; expectedVersion?: number } = {},
) {
  const current = await row(id);
  return replaceDoc(options.as ?? editor, {
    space: 'main',
    path: current.path,
    content: `${current.content.replace(/\n+$/, '')}\n\n${addition}\n`,
    expectedVersion: options.expectedVersion ?? current.version,
    editor: options.editor,
  });
}

const blockSave = (id: string, addition: string, options: { as?: UserPrincipal; expectedVersion?: number } = {}) =>
  save(id, addition, { ...options, editor: 'blocks' });

async function expectUntouched(id: string, before: Awaited<ReturnType<typeof row>>) {
  expect(await row(id)).toEqual(before);
  expect(await blockEvents()).toHaveLength(0);
}

describe('per-space switch', () => {
  it('is on by default and only space managers can change it', async () => {
    expect((await getSpaceForPrincipal(owner, 'main')).blockEditor).toBe(true);
    for (const actor of [editor, viewer]) {
      await expect(updateSpace(actor, 'main', { blockEditor: false })).rejects.toMatchObject({ code: 'forbidden' });
    }
    await expect(
      updateSpace(owner, 'main', { blockEditor: 'yes' as unknown as boolean }),
    ).rejects.toMatchObject({ code: 'bad_request' });

    expect((await updateSpace(spaceAdmin, 'main', { blockEditor: false })).blockEditor).toBe(false);
    expect((await updateSpace(owner, 'main', { name: 'Main' })).blockEditor).toBe(false);
    expect((await updateSpace(owner, 'main', { blockEditor: true })).blockEditor).toBe(true);
  });

  it('is turned on for existing spaces on upgrade, except where a manager turned it off', async () => {
    const db = await ensureDbReady();
    const migration = readFileSync(path.join(process.cwd(), 'drizzle', '0020_block_editor_default.sql'), 'utf8');
    const upgrade = () =>
      migration
        .split('--> statement-breakpoint')
        .reduce((done, statement) => done.then(() => db.execute(sql.raw(statement))), Promise.resolve() as Promise<unknown>);
    const blockEditor = async () => (await getSpaceForPrincipal(owner, 'main')).blockEditor;

    /* As a space was before the upgrade: off, because that was the default. */
    await db.update(schema.spaces).set({ blockEditor: false }).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    await upgrade();
    expect(await blockEditor()).toBe(true);

    await updateSpace(owner, 'main', { blockEditor: false });
    await upgrade();
    expect(await blockEditor()).toBe(false);
  });
});

describe('block save', () => {
  it('parses both versions before the write transaction takes any lock', async () => {
    await enable();
    const { docId } = await page('order.mdx');
    const db = await ensureDbReady();
    const transaction = db.transaction.bind(db);
    const spy = vi.spyOn(db, 'transaction').mockImplementation(((...args: Parameters<typeof transaction>) => {
      order.push('transaction');
      return transaction(...args);
    }) as typeof db.transaction);
    order.length = 0;

    await blockSave(docId, '新段落。');

    spy.mockRestore();
    expect(order.filter((step) => !step.startsWith('revision:'))).toEqual(['parse', 'parse', 'transaction']);
  });

  it('rolls back the page, the snapshot and the audit event when the write fails partway', async () => {
    await enable();
    const { docId } = await page('fault.mdx');
    const db = await ensureDbReady();
    await db.delete(schema.revisions).where(eq(schema.revisions.documentId, docId));
    const before = await row(docId);
    order.length = 0;
    fault.action = 'replace';
    try {
      await expect(blockSave(docId, '新段落。')).rejects.toThrow('injected failure');
    } finally {
      fault.action = '';
    }

    /* The snapshot and the page update had already happened inside the transaction. */
    expect(order.filter((step) => step.startsWith('revision:'))).toEqual(['revision:baseline', 'revision:replace']);
    await expectUntouched(docId, before);
    expect(await revisionsOf(docId)).toHaveLength(0);
  });

  it('refuses to record a save checked against content that has since changed', async () => {
    await enable();
    const { docId } = await page('changed.mdx');
    const db = await ensureDbReady();
    const current = await row(docId);

    await expect(
      db.transaction((tx) => recordBlockSaveTx(tx, { principal: editor, row: current, checked: '别的内容' })),
    ).rejects.toMatchObject({ code: 'version_conflict' });
    await expectUntouched(docId, current);
  });

  it('is refused while the space has block editing off, without affecting source saves', async () => {
    await updateSpace(owner, 'main', { blockEditor: false });
    const { docId } = await page('off.mdx');
    const before = await row(docId);

    await expect(blockSave(docId, '新段落。')).rejects.toMatchObject({
      code: 'forbidden',
      details: { blockEditor: 'disabled' },
    });
    await expectUntouched(docId, before);
    expect(await revisionsOf(docId)).toHaveLength(1);

    expect(await save(docId, '源码保存。')).toMatchObject({ docId, version: 2 });
  });

  it('keeps the page ID and records the snapshot and audit event', async () => {
    await enable();
    const { docId } = await page('on.mdx');
    const before = await row(docId);

    expect(await blockSave(docId, '新段落。')).toMatchObject({ docId, version: 2 });

    const revisions = await revisionsOf(docId);
    expect(revisions.map((revision) => revision.version)).toEqual([1, 2]);
    expect(revisions[0].content).toBe(before.content);
    expect(revisions[1].content).toContain('新段落。');
    expect(await blockEvents()).toMatchObject([
      {
        actorId: editor.userId,
        targetType: 'document',
        targetId: docId,
        metadata: { path: 'on.mdx', fromVersion: 1, toVersion: 2 },
      },
    ]);
  });

  it('snapshots the current content first when its revision is missing', async () => {
    await enable();
    const { docId } = await page('legacy.mdx');
    const before = await row(docId);
    const db = await ensureDbReady();
    await db.delete(schema.revisions).where(eq(schema.revisions.documentId, docId));

    await blockSave(docId, '新段落。');

    const [snapshot, saved] = await revisionsOf(docId);
    expect(snapshot).toMatchObject({ version: 1, action: 'baseline', content: before.content });
    expect(saved).toMatchObject({ version: 2, action: 'replace' });
  });

  it('never overwrites a snapshot that disagrees with the page', async () => {
    await enable();
    const { docId } = await page('drift.mdx');
    const db = await ensureDbReady();
    await db.update(schema.revisions).set({ content: '别的内容' }).where(eq(schema.revisions.documentId, docId));
    const before = await row(docId);

    await expect(blockSave(docId, '新段落。')).rejects.toMatchObject({ code: 'invalid_content' });
    await expectUntouched(docId, before);
    expect(await revisionsOf(docId)).toMatchObject([{ content: '别的内容' }]);
  });

  it('refuses a stale version with nothing written', async () => {
    await enable();
    const { docId } = await page('offline.mdx');
    await save(docId, '别人先保存了。');
    const before = await row(docId);

    await expect(blockSave(docId, '离线草稿。', { expectedVersion: 1 })).rejects.toMatchObject({
      code: 'version_conflict',
    });
    await expectUntouched(docId, before);
    expect(await revisionsOf(docId)).toHaveLength(2);
  });

  it('keeps space roles and page restrictions', async () => {
    await enable();
    const { docId } = await page('secret.mdx');
    const before = await row(docId);
    await expect(blockSave(docId, '越权。', { as: viewer })).rejects.toMatchObject({ code: 'forbidden' });
    await expectUntouched(docId, before);

    await updatePageAccess(
      await ensureDbReady(),
      owner,
      { id: DEFAULT_SPACE_ID, visibility: 'public' },
      null,
      { id: docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit' },
      { accessMode: 'restricted', grants: [] },
    );
    const restricted = await row(docId);
    await expect(blockSave(docId, '越权。')).rejects.toMatchObject({
      code: expect.stringMatching(/^(forbidden|not_found)$/),
    });
    await expectUntouched(docId, restricted);
  });

  it('refuses a page the block editor cannot open, atomically', async () => {
    await enable();
    const { docId } = await page('broken.mdx');
    const db = await ensureDbReady();
    await db
      .update(schema.documents)
      .set({ content: '---\ntitle: broken\n---\n\n<Unclosed>\n' })
      .where(eq(schema.documents.id, docId));
    await db.delete(schema.revisions).where(eq(schema.revisions.documentId, docId));
    const before = await row(docId);

    await expect(
      replaceDoc(editor, {
        space: 'main',
        path: 'broken.mdx',
        content: '---\ntitle: broken\n---\n\n正常内容。\n',
        expectedVersion: before.version,
        editor: 'blocks',
      }),
    ).rejects.toMatchObject({ code: 'invalid_content' });
    await expectUntouched(docId, before);
    expect(await revisionsOf(docId)).toHaveLength(0);
  });

  it('accepts only editor: "blocks" on PUT /api/admin/doc', async () => {
    await enable();
    const { docId } = await page('http.mdx');
    const issued = await issueKey(owner, {
      name: 'blocks',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'direct',
      spaceIds: [DEFAULT_SPACE_ID],
    });
    const put = async (marker: unknown) => {
      const current = await row(docId);
      return adminDocPut(
        new Request('http://127.0.0.1:3000/api/admin/doc', {
          method: 'PUT',
          headers: {
            host: '127.0.0.1:3000',
            authorization: `Bearer ${issued.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            path: 'http.mdx',
            content: `${current.content.replace(/\n+$/, '')}\n\n经由 HTTP。\n`,
            expectedVersion: current.version,
            editor: marker,
          }),
        }),
      );
    };

    for (const marker of ['source', true, null]) {
      expect((await put(marker)).status).toBe(400);
    }
    expect((await row(docId)).version).toBe(1);

    expect((await put('blocks')).status).toBe(200);
    expect(await blockEvents()).toHaveLength(1);
  });
});

describe('rollback', () => {
  async function history() {
    await enable();
    const chain = (await page('a-chain.mdx')).docId;
    await blockSave(chain, '块一。');
    await blockSave(chain, '块二。');

    const sourceLast = (await page('b-source-last.mdx')).docId;
    await blockSave(sourceLast, '块。');
    await save(sourceLast, '之后的源码编辑。');

    const sourceFirst = (await page('c-source-first.mdx')).docId;
    await save(sourceFirst, '先有源码编辑。');
    await blockSave(sourceFirst, '块。');

    const removed = (await page('d-removed.mdx')).docId;
    await blockSave(removed, '块。');
    await deleteDoc(owner, { space: 'main', path: 'd-removed.mdx' });

    await page('e-never.mdx');
    return { chain, sourceLast, sourceFirst, removed };
  }

  const counts = async () => {
    const db = await ensureDbReady();
    return {
      documents: await db.select().from(schema.documents).orderBy(asc(schema.documents.id)),
      revisions: (await db.select().from(schema.revisions)).length,
      audit: (await db.select().from(schema.auditEvents)).length,
    };
  };

  it('writes nothing on a dry run', async () => {
    await history();
    const before = await counts();

    const report = await rollbackBlockEditor({ space: 'main', restorePages: true, dryRun: true });

    expect(report).toMatchObject({ actor: owner.email, dryRun: true, wasEnabled: true });
    expect(report.pages.map((entry) => [entry.path, entry.status, entry.targetVersion])).toEqual([
      ['a-chain.mdx', 'would_restore', 1],
      ['b-source-last.mdx', 'skipped', undefined],
      ['c-source-first.mdx', 'would_restore', 2],
      ['d-removed.mdx', 'skipped', undefined],
    ]);
    expect(await counts()).toEqual(before);
    expect((await getSpaceForPrincipal(owner, 'main')).blockEditor).toBe(true);
  });

  it('still finds block saves after their audit events have expired', async () => {
    const { chain } = await history();
    const original = (await revisionsOf(chain))[0].content;
    const db = await ensureDbReady();
    await db.update(schema.auditEvents).set({ createdAt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000) });
    const retention = process.env.NEXTSTIAN_AUDIT_RETENTION_DAYS;
    process.env.NEXTSTIAN_AUDIT_RETENTION_DAYS = '30';
    try {
      expect((await purgeAuditEvents()).events).toBeGreaterThan(0);
    } finally {
      if (retention === undefined) delete process.env.NEXTSTIAN_AUDIT_RETENTION_DAYS;
      else process.env.NEXTSTIAN_AUDIT_RETENTION_DAYS = retention;
    }
    expect(await blockEvents()).toHaveLength(0);

    const report = await rollbackBlockEditor({ space: 'main', restorePages: true });

    expect(report.pages.find((entry) => entry.path === 'a-chain.mdx')).toMatchObject({
      status: 'restored',
      targetVersion: 1,
    });
    expect((await readDoc(owner, 'a-chain.mdx', 'main')).content).toBe(original);
  });

  it('turns the space off and lists block saved pages without restoring them', async () => {
    await history();
    const before = await counts();

    const report = await rollbackBlockEditor({ space: 'main' });

    expect(report.pages.map((entry) => entry.status)).toEqual(['listed', 'listed', 'listed', 'skipped']);
    expect((await getSpaceForPrincipal(owner, 'main')).blockEditor).toBe(false);
    expect((await counts()).documents).toEqual(before.documents);
  });

  it('restores only pages whose latest versions are block saves', async () => {
    const { chain, sourceLast, sourceFirst } = await history();
    const original = (await revisionsOf(chain))[0].content;
    const sourceEdit = (await revisionsOf(sourceFirst))[1].content;
    const kept = await row(sourceLast);

    const report = await rollbackBlockEditor({ space: 'main', restorePages: true });

    expect(report.pages.map((entry) => [entry.status, entry.newVersion])).toEqual([
      ['restored', 4],
      ['skipped', undefined],
      ['restored', 4],
      ['skipped', undefined],
    ]);
    expect((await readDoc(owner, 'a-chain.mdx', 'main')).content).toBe(original);
    expect((await readDoc(owner, 'c-source-first.mdx', 'main')).content).toBe(sourceEdit);
    expect(await row(sourceLast)).toEqual(kept);
    expect((await revisionsOf(chain)).map((revision) => revision.version)).toEqual([1, 2, 3, 4]);
    const db = await ensureDbReady();
    const restores = await db
      .select()
      .from(schema.revisions)
      .where(and(eq(schema.revisions.documentId, chain), eq(schema.revisions.action, 'restore')));
    expect(restores).toHaveLength(1);

    const again = await rollbackBlockEditor({ space: 'main', restorePages: true });
    expect(again.wasEnabled).toBe(false);
    expect(again.pages.every((entry) => entry.status === 'skipped')).toBe(true);
  });

  it('refuses an actor who cannot manage the space', async () => {
    await enable();
    await expect(rollbackBlockEditor({ space: 'main', actorEmail: editor.email })).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect((await getSpaceForPrincipal(owner, 'main')).blockEditor).toBe(true);
  });
});
