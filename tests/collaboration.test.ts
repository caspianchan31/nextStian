import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as commentsGet, POST as commentsPost } from '@/app/api/collab/comments/route';
import { GET as exportGet } from '@/app/api/collab/spaces/[slug]/export/route';
import * as principalMod from '@/lib/auth/principal';
import {
  ANONYMOUS_PRINCIPAL,
  createApiKeyPrincipal,
  createUserPrincipal,
  type Principal,
  type UserPrincipal,
} from '@/lib/auth/types';
import { createComment, deleteComment, listPageComments, setThreadStatus } from '@/lib/collab/comments';
import { listInbox, updateInbox } from '@/lib/collab/inbox';
import {
  exportCollaboration,
  getCollaborationSettings,
  purgeNow,
  setCollaborationSettings,
  sweepRetention,
} from '@/lib/collab/retention';
import { createBundle, decideReview, getBundle, listBundles, updateBundle } from '@/lib/collab/reviews';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { createDoc, deleteDoc, replaceDoc } from '@/lib/docs/service';
import { approveProposal, createProposal, rejectProposal } from '@/lib/proposals/service';
import { deliverWebhook, processWebhookOutbox, setWebhookTestTransportForTests } from '@/lib/webhooks/dispatcher';

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});
afterAll(async () => {
  setWebhookTestTransportForTests(null);
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
  await closeDb();
});

const person = (id: string, name: string, role: 'owner' | 'member' = 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name, role });

const owner = person('c_owner', '站点所有者', 'owner');
const manager = person('c_manager', '页面管理员');
const editor = person('c_editor', '编辑者');
const viewer = person('c_viewer', '查看者');
const outsider = person('c_outsider', '路人');
const neighbor = person('c_neighbor', '隔壁空间');

const directKey = createApiKeyPrincipal({
  keyId: 'key_direct',
  keyName: 'direct bot',
  userId: editor.userId,
  userRole: 'member',
  scopes: ['read', 'write'],
  pathPrefixes: [],
});
const proposeKey = createApiKeyPrincipal({
  keyId: 'key_propose',
  keyName: 'propose bot',
  userId: editor.userId,
  userRole: 'member',
  scopes: ['read', 'write'],
  pathPrefixes: [],
  writeMode: 'propose',
});

let db: AppDb;
let openId: string;
let secretId: string;
let childId: string;
let otherId: string;

const content = (title: string, body = '正文') => `---\ntitle: ${title}\n---\n\n${body}\n`;
let requestCounter = 0;
const requestId = () => `req-${Date.now()}-${(requestCounter += 1)}`;

const comment = (principal: Principal, documentId: string, extra: Record<string, unknown> = {}) =>
  createComment(principal, { documentId, body: '看一下这里', requestId: requestId(), ...extra });

const review = (principal: Principal, extra: Record<string, unknown> = {}) =>
  createBundle(principal, {
    space: 'main',
    title: '发布前评审',
    requestId: requestId(),
    pages: [{ documentId: openId }],
    reviewerIds: [viewer.userId],
    ...extra,
  });

const inboxTypes = async (principal: UserPrincipal) => (await listInbox(principal)).items.map((item) => item.type);
const count = async (table: 'comments' | 'notifications' | 'reviewEvents' | 'reviewBundles') =>
  (await db.select().from(schema[table])).length;

async function restrict(documentId: string, grants: Array<[UserPrincipal, 'viewer' | 'editor' | 'manager']>) {
  await db.update(schema.documents).set({ accessMode: 'restricted' }).where(eq(schema.documents.id, documentId));
  if (grants.length === 0) return;
  await db.insert(schema.documentPermissions).values(
    grants.map(([user, role]) => ({
      spaceId: DEFAULT_SPACE_ID,
      documentId,
      subjectType: 'user' as const,
      subjectId: user.userId,
      role,
    })),
  );
}

beforeEach(async () => {
  setWebhookTestTransportForTests(null);
  db = await resetDbForTests();
  await db.insert(schema.user).values(
    [owner, manager, editor, viewer, outsider, neighbor].map((user) => ({
      id: user.userId,
      name: user.name,
      email: user.email,
      emailVerified: true,
      role: user.role,
    })),
  );
  await db.insert(schema.spaces).values({ id: 'space_other', slug: 'other', name: 'Other', visibility: 'private' });
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: manager.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
    { spaceId: 'space_other', userId: neighbor.userId, role: 'editor' },
  ]);
  await db.insert(schema.apiKeys).values(
    [directKey, proposeKey].map((key) => ({
      id: key.keyId,
      userId: key.userId,
      name: key.keyName,
      keyPrefix: key.keyId,
      keyHash: key.keyId,
      scopes: [...key.scopes],
      pathPrefixes: [],
      writeMode: key.writeMode,
    })),
  );
  const make = async (path: string, title: string, parentId?: string, space = 'main') =>
    (await createDoc(owner, { space, path, title, parentId, content: content(title) })).docId!;
  openId = await make('open.mdx', '公开页');
  secretId = await make('secret.mdx', '受限父页');
  childId = await make('secret/child.mdx', '受限子页', secretId);
  otherId = await make('other.mdx', '隔壁页', undefined, 'other');
  await restrict(secretId, [
    [manager, 'manager'],
    [viewer, 'viewer'],
  ]);
});

describe('page comments', () => {
  it('lets every role that can read a page comment, and hides it from everyone else', async () => {
    for (const principal of [owner, manager, editor, viewer, directKey]) {
      await comment(principal, openId);
    }
    const listed = await listPageComments(viewer, openId);
    expect(listed.threads).toHaveLength(5);
    expect(listed).toMatchObject({ canComment: true, canRequestReview: false });
    expect((await listPageComments(editor, openId)).canRequestReview).toBe(true);

    await expect(comment(outsider, openId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(listPageComments(neighbor, openId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(comment(ANONYMOUS_PRINCIPAL, openId)).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(comment(proposeKey, openId)).rejects.toMatchObject({ code: 'forbidden' });
    expect((await listPageComments(proposeKey, openId)).canComment).toBe(false);
  });

  it('applies the restricted ancestor to the child page and keeps spaces apart', async () => {
    await comment(viewer, childId);
    await comment(manager, childId);
    await expect(comment(editor, childId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(comment(directKey, childId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(listPageComments(editor, childId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(comment(editor, otherId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(comment(directKey, otherId)).rejects.toMatchObject({ code: 'not_found' });

    const { threadId } = await comment(owner, openId);
    await expect(comment(owner, childId, { threadId })).rejects.toMatchObject({ code: 'not_found' });
    expect((await listPageComments(viewer, childId)).people.map((entry) => entry.id)).not.toContain(editor.userId);
  });

  it('creates one comment, one event and one notification per request ID', async () => {
    const input = { documentId: openId, body: '@查看者 看一下', mentions: [viewer.userId], requestId: 'retry-0001' };
    const [first, second] = await Promise.all([createComment(editor, input), createComment(editor, input)]);
    expect(second).toEqual(first);
    expect(await createComment(editor, input)).toEqual(first);
    expect(await count('comments')).toBe(1);
    expect(await count('notifications')).toBe(1);
    expect(await count('reviewEvents')).toBe(1);
    await expect(createComment(editor, { ...input, documentId: childId })).rejects.toBeTruthy();
  });

  it('rejects mentioning someone who cannot read the page', async () => {
    await expect(comment(viewer, childId, { mentions: [editor.userId] })).rejects.toMatchObject({
      code: 'bad_request',
    });
    expect(await count('comments')).toBe(0);
  });

  it('lets the author or a page manager delete, and withdraws the mention', async () => {
    const { commentId } = await comment(viewer, openId, { mentions: [manager.userId] });
    await expect(deleteComment(directKey, commentId)).rejects.toMatchObject({ code: 'forbidden' });
    expect(await inboxTypes(manager)).toEqual(['mention']);

    await deleteComment(viewer, commentId);
    await deleteComment(viewer, commentId);
    expect(await inboxTypes(manager)).toEqual([]);
    const [thread] = (await listPageComments(viewer, openId)).threads;
    expect(thread.comments[0]).toMatchObject({ deleted: true, body: '', mentions: [] });
    const deletions = await db.select().from(schema.reviewEvents).where(eq(schema.reviewEvents.eventType, 'comment.deleted'));
    expect(deletions).toHaveLength(1);

    const other = await comment(viewer, childId);
    await expect(deleteComment(editor, other.commentId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(deleteComment(manager, other.commentId)).resolves.toEqual({ ok: true });
  });

  it('resolves a thread once however often it is repeated', async () => {
    const { threadId } = await comment(viewer, openId);
    await setThreadStatus(viewer, threadId, 'resolved');
    await setThreadStatus(editor, threadId, 'resolved');
    await expect(setThreadStatus(directKey, threadId, 'open')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(setThreadStatus(outsider, threadId, 'open')).rejects.toMatchObject({ code: 'not_found' });
    const events = await db.select().from(schema.reviewEvents).where(eq(schema.reviewEvents.eventType, 'thread.resolved'));
    expect(events).toHaveLength(1);
  });

  it('hides comments of a deleted page', async () => {
    await comment(viewer, openId, { mentions: [manager.userId] });
    await deleteDoc(owner, { space: 'main', path: 'open.mdx', expectedVersion: 1 });
    await expect(listPageComments(owner, openId)).rejects.toMatchObject({ code: 'not_found' });
    expect(await inboxTypes(manager)).toEqual([]);
  });
});

describe('notifications', () => {
  it('drops out when the recipient loses access and stays private to them', async () => {
    await comment(manager, openId, { mentions: [editor.userId] });
    const [item] = (await listInbox(editor)).items;
    expect(item).toMatchObject({ type: 'mention', read: false, spaceSlug: 'main' });
    expect(item.text).toContain('公开页');
    expect(item.url).toMatch(/^\/docs\/main\/open\?thread=thr_/);

    await updateInbox(viewer, { action: 'dismiss', ids: [item.id] });
    expect((await listInbox(editor)).unread).toBe(1);

    await restrict(openId, [[manager, 'manager']]);
    expect(await listInbox(editor)).toEqual({ items: [], unread: 0 });
    await db.update(schema.documents).set({ accessMode: 'inherit' }).where(eq(schema.documents.id, openId));
    await db
      .delete(schema.spaceMembers)
      .where(and(eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID), eq(schema.spaceMembers.userId, editor.userId)));
    expect(await listInbox(editor)).toEqual({ items: [], unread: 0 });
  });

  it('can be read and dismissed by its recipient, and is refused to keys', async () => {
    await comment(manager, openId, { mentions: [editor.userId] });
    const [item] = (await listInbox(editor)).items;
    expect((await updateInbox(editor, { action: 'read', ids: [item.id] })).unread).toBe(0);
    expect((await updateInbox(editor, { action: 'dismiss', ids: [item.id] })).items).toEqual([]);
    await expect(listInbox(directKey)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('reports proposal changes to approvers and then to the key owner', async () => {
    const proposal = await createProposal(proposeKey, {
      spaceSlug: 'main',
      documentId: openId,
      path: 'open.mdx',
      title: '公开页',
      action: 'replace',
      baseVersion: 1,
      proposedContent: content('公开页', '新正文'),
    });
    expect(await inboxTypes(owner)).toEqual(['proposal']);
    expect(await inboxTypes(manager)).toEqual(['proposal']);
    expect(await inboxTypes(viewer)).toEqual([]);
    expect(await inboxTypes(neighbor)).toEqual([]);

    await approveProposal(manager, proposal.id);
    const items = (await listInbox(editor)).items;
    expect(items.map((item) => item.text)).toContain('《公开页》的提案已批准并合并');

    const second = await createProposal(proposeKey, {
      spaceSlug: 'main',
      documentId: openId,
      path: 'open.mdx',
      title: '公开页',
      action: 'replace',
      baseVersion: 2,
      proposedContent: content('公开页', '再改'),
    });
    await rejectProposal(editor, second.id);
    expect((await listInbox(editor)).items.filter((item) => item.text.includes('驳回'))).toEqual([]);
  });

  it('tells space managers about a failing webhook once per day, plus once when it gives up', async () => {
    await db.insert(schema.webhooks).values({
      id: 'wh_1',
      spaceId: DEFAULT_SPACE_ID,
      name: '部署通知',
      url: 'https://example.com/hook',
      secret: 'whsec_test_secret_value',
      events: ['doc.updated'],
    });
    setWebhookTestTransportForTests(async () => ({ statusCode: 500, ok: false, error: 'HTTP 500' }));
    const deliver = () =>
      deliverWebhook({
        webhookId: 'wh_1',
        spaceId: DEFAULT_SPACE_ID,
        spaceSlug: 'main',
        url: 'https://example.com/hook',
        secret: 'whsec_test_secret_value',
        event: 'doc.updated',
        actor: { type: 'user', name: 'x' },
        data: {},
      });
    await deliver();
    await deliver();
    expect(await inboxTypes(owner)).toEqual(['webhook_failure']);
    expect(await inboxTypes(editor)).toEqual([]);

    for (let attempt = 1; attempt <= 6; attempt += 1) {
      await processWebhookOutbox({ now: new Date(Date.now() + attempt * 3_600_000) });
    }
    const items = (await listInbox(owner)).items;
    expect(items.filter((item) => item.text.includes('已停止投递'))).toHaveLength(2);

    await db.delete(schema.webhooks).where(eq(schema.webhooks.id, 'wh_1'));
    expect(await inboxTypes(owner)).toEqual([]);
  });
});

describe('review bundles', () => {
  it('shows the reviewed snapshot and records one decision per round', async () => {
    await replaceDoc(owner, { space: 'main', path: 'open.mdx', content: content('公开页', '第二版'), expectedVersion: 1 });
    const input = {
      space: 'main',
      title: '发布前评审',
      requestId: 'bundle-retry-1',
      pages: [{ documentId: openId }],
      reviewerIds: [viewer.userId],
    };
    const { id } = await createBundle(editor, input);
    expect(await createBundle(editor, input)).toEqual({ id });
    expect(await count('reviewBundles')).toBe(1);
    expect(await count('notifications')).toBe(1);

    const detail = await getBundle(viewer, id);
    expect(detail).toMatchObject({ awaitingMe: true, canManage: false, people: [] });
    expect(detail.items[0]).toMatchObject({ kind: 'page', fromVersion: 1, toVersion: 2, changedSince: false });
    expect(detail.items[0]).toMatchObject({ fromContent: content('公开页'), toContent: content('公开页', '第二版') });

    await decideReview(viewer, id, { decision: 'changes_requested', note: '补一段' });
    await decideReview(viewer, id, { decision: 'changes_requested', note: '补一段' });
    expect(await inboxTypes(editor)).toEqual(['review_decision']);
    const decisions = await db
      .select()
      .from(schema.reviewEvents)
      .where(eq(schema.reviewEvents.eventType, 'review.changes_requested'));
    expect(decisions).toHaveLength(1);

    await updateBundle(editor, id, { addReviewerIds: [viewer.userId] });
    await updateBundle(editor, id, { addReviewerIds: [viewer.userId] });
    expect((await getBundle(viewer, id)).awaitingMe).toBe(true);
    expect((await listInbox(viewer)).items.filter((item) => item.type === 'review_request')).toHaveLength(2);

    await updateBundle(editor, id, { removeReviewerIds: [viewer.userId] });
    expect(await inboxTypes(viewer)).toEqual([]);
    await updateBundle(editor, id, { addReviewerIds: [viewer.userId] });
    expect(await inboxTypes(viewer)).toContain('review_request');

    await updateBundle(editor, id, { status: 'closed' });
    await expect(decideReview(viewer, id, { decision: 'approved' })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('requires edit access to request and read access to review', async () => {
    await expect(review(viewer)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(review(directKey)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(review(outsider)).rejects.toMatchObject({ code: 'not_found' });
    await expect(review(editor, { pages: [{ documentId: childId }] })).rejects.toMatchObject({ code: 'not_found' });
    await expect(review(editor, { pages: [{ documentId: otherId }] })).rejects.toMatchObject({ code: 'not_found' });
    await expect(
      review(manager, { pages: [{ documentId: childId }], reviewerIds: [editor.userId] }),
    ).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('hides the whole bundle from anyone who cannot read one of its items', async () => {
    const { id } = await review(manager, {
      title: '含受限页',
      pages: [{ documentId: openId }, { documentId: childId }],
    });
    await expect(getBundle(editor, id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(getBundle(directKey, id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(getBundle(neighbor, id)).rejects.toMatchObject({ code: 'not_found' });
    expect((await listBundles(editor)).bundles).toEqual([]);
    expect((await listBundles(viewer, { documentId: childId })).bundles.map((entry) => entry.id)).toEqual([id]);
    await expect(updateBundle(viewer, id, { status: 'closed' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(decideReview(manager, id, { decision: 'approved' })).rejects.toMatchObject({ code: 'forbidden' });

    await deleteDoc(owner, { space: 'main', path: 'secret/child.mdx', expectedVersion: 1 });
    await expect(getBundle(editor, id)).rejects.toMatchObject({ code: 'not_found' });
    expect((await getBundle(manager, id)).items[1]).toMatchObject({ deleted: true, url: null });
  });

  it('bundles a pending proposal with its page', async () => {
    const proposal = await createProposal(proposeKey, {
      spaceSlug: 'main',
      documentId: openId,
      path: 'open.mdx',
      title: '公开页',
      action: 'replace',
      baseVersion: 1,
      proposedContent: content('公开页', '提案正文'),
    });
    const { id } = await review(editor, { proposalIds: [proposal.id] });
    const detail = await getBundle(viewer, id);
    expect(detail.items[1]).toMatchObject({
      kind: 'proposal',
      proposalId: proposal.id,
      fromContent: content('公开页'),
      toContent: content('公开页', '提案正文'),
    });
  });
});

describe('retention and export', () => {
  it('only lets space managers configure, purge and export', async () => {
    for (const principal of [editor, viewer]) {
      await expect(getCollaborationSettings(principal, 'main')).rejects.toMatchObject({ code: 'forbidden' });
      await expect(exportCollaboration(principal, 'main')).rejects.toMatchObject({ code: 'forbidden' });
    }
    await expect(exportCollaboration(directKey, 'main')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(purgeNow(neighbor, 'main')).rejects.toMatchObject({ code: 'not_found' });
    await expect(setCollaborationSettings(owner, 'main', { retentionDays: 1 })).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(purgeNow(owner, 'main')).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('exports only pages the manager can read', async () => {
    await db
      .update(schema.spaceMembers)
      .set({ role: 'admin' })
      .where(and(eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID), eq(schema.spaceMembers.userId, editor.userId)));
    const spaceAdmin = editor;
    await comment(viewer, childId);
    await comment(neighbor, otherId);
    await review(manager, { pages: [{ documentId: childId }] });

    const full = await exportCollaboration(owner, 'main');
    expect(full.threads.map((thread) => thread.page.id)).toEqual([childId]);
    expect(full.reviews).toHaveLength(1);
    expect(full.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(full)).not.toContain('requestId');

    // Space admins pass page restrictions under the existing page ACL.
    expect((await exportCollaboration(spaceAdmin, 'main')).threads).toHaveLength(1);
    expect(JSON.stringify(await exportCollaboration(neighbor, 'other').catch((error) => error.code))).toContain(
      'forbidden',
    );
  });

  it('purges only finished discussion older than the window', async () => {
    const resolved = await comment(viewer, openId, { mentions: [manager.userId] });
    const stillOpen = await comment(viewer, openId);
    await setThreadStatus(viewer, resolved.threadId, 'resolved');
    const closed = await review(editor);
    await updateBundle(editor, closed.id, { status: 'closed' });
    const running = await review(editor);

    await setCollaborationSettings(owner, 'main', { retentionDays: 30 });
    expect(await purgeNow(owner, 'main')).toEqual({ threads: 0, bundles: 0, events: 0, notifications: 0 });

    await sweepRetention(new Date(Date.now() + 31 * 24 * 3_600_000));
    const threads = (await listPageComments(viewer, openId)).threads;
    expect(threads.map((thread) => thread.id)).toEqual([stillOpen.threadId]);
    expect((await listBundles(editor)).bundles.map((entry) => entry.id)).toEqual([running.id]);
    expect(await count('reviewEvents')).toBe(0);
    expect(await count('notifications')).toBe(0);
  });

  it('cascades with the space', async () => {
    await comment(viewer, openId, { mentions: [manager.userId] });
    await review(editor);
    await db.delete(schema.spaces).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    expect(await count('comments')).toBe(0);
    expect(await count('reviewBundles')).toBe(0);
    expect(await count('notifications')).toBe(0);
    expect(await count('reviewEvents')).toBe(0);
  });
});

describe('role matrix', () => {
  it('covers the remaining comment, mention and deletion cells', async () => {
    await expect(comment(owner, openId, { mentions: [neighbor.userId] })).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(comment(owner, childId, { mentions: [editor.userId] })).rejects.toMatchObject({
      code: 'bad_request',
    });
    await expect(comment(proposeKey, childId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(comment(neighbor, childId)).rejects.toMatchObject({ code: 'not_found' });

    const own = await comment(editor, openId, { mentions: [viewer.userId] });
    await expect(deleteComment(neighbor, own.commentId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(deleteComment(viewer, own.commentId)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(deleteComment(proposeKey, own.commentId)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(deleteComment(owner, own.commentId)).resolves.toEqual({ ok: true });
    expect(await inboxTypes(viewer)).toEqual([]);
  });

  it('covers the remaining review, notification and export cells', async () => {
    const { id } = await review(owner, { pages: [{ documentId: childId }], reviewerIds: [manager.userId] });
    expect(await inboxTypes(manager)).toEqual(['review_request']);
    expect(await inboxTypes(editor)).toEqual([]);
    expect(await inboxTypes(neighbor)).toEqual([]);
    await expect(getBundle(neighbor, id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(getBundle(proposeKey, id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(decideReview(editor, id, { decision: 'approved' })).rejects.toMatchObject({ code: 'not_found' });
    await decideReview(manager, id, { decision: 'approved' });
    expect(await inboxTypes(owner)).toEqual(['review_decision']);

    for (const principal of [manager, proposeKey]) {
      await expect(exportCollaboration(principal, 'main')).rejects.toMatchObject({ code: 'forbidden' });
    }
    await expect(exportCollaboration(outsider, 'main')).rejects.toMatchObject({ code: 'not_found' });
    await expect(exportCollaboration(neighbor, 'main')).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('API keys, other spaces and deletion rights', () => {
  const scopedKey = (pathPrefixes: string[], scopes: Array<'read' | 'write'> = ['read', 'write']) =>
    createApiKeyPrincipal({
      keyId: 'key_direct',
      keyName: 'scoped bot',
      userId: editor.userId,
      userRole: 'member',
      scopes,
      pathPrefixes,
    });

  it('keeps a key with a path prefix inside it, for comments and bundles', async () => {
    const guideId = (
      await createDoc(owner, { space: 'main', path: 'guide/intro.mdx', title: '指南', content: content('指南') })
    ).docId!;
    await comment(viewer, guideId);
    await comment(viewer, openId);
    const inside = await review(editor, { pages: [{ documentId: guideId }] });
    const outside = await review(editor);
    const scoped = scopedKey(['main/guide/*']);

    expect((await listPageComments(scoped, guideId)).threads).toHaveLength(1);
    await expect(listPageComments(scoped, openId)).rejects.toMatchObject({ code: 'not_found' });
    expect((await getBundle(scoped, inside.id)).items).toHaveLength(1);
    await expect(getBundle(scoped, outside.id)).rejects.toMatchObject({ code: 'not_found' });
    expect((await listBundles(scoped)).bundles.map((entry) => entry.id)).toEqual([inside.id]);
  });

  it('requires the read scope, and gives keys no unapproved proposal content', async () => {
    const proposal = await createProposal(proposeKey, {
      spaceSlug: 'main',
      path: 'draft.mdx',
      title: '新页',
      action: 'create',
    documentId: null,
    baseVersion: null,
      proposedContent: content('新页', '未审批正文'),
    });
    const { id } = await review(editor, { pages: [], proposalIds: [proposal.id] });
    const writeOnly = scopedKey([], ['write']);

    await expect(getBundle(writeOnly, id)).rejects.toMatchObject({ code: 'not_found' });
    await expect(listBundles(writeOnly, { space: 'main' })).rejects.toMatchObject({ code: 'not_found' });
    expect((await listBundles(writeOnly)).bundles).toEqual([]);
    await expect(listPageComments(writeOnly, openId)).rejects.toMatchObject({ code: 'not_found' });
    await expect(comment(writeOnly, openId)).rejects.toMatchObject({ code: 'not_found' });

    const forKey = await getBundle(scopedKey([], ['read']), id);
    expect(forKey.items[0]).toMatchObject({ kind: 'proposal', withheld: true, fromContent: '', toContent: '' });
    expect(JSON.stringify(forKey)).not.toContain('未审批正文');
    expect((await getBundle(viewer, id)).items[0]).toMatchObject({
      withheld: false,
      toContent: content('新页', '未审批正文'),
    });
  });

  it('refuses thread, bundle and decision changes from another space', async () => {
    const { threadId } = await comment(viewer, openId);
    const { id } = await review(editor);
    const refused = { code: 'not_found' };

    await expect(setThreadStatus(neighbor, threadId, 'resolved')).rejects.toMatchObject(refused);
    await expect(updateBundle(neighbor, id, { status: 'closed' })).rejects.toMatchObject(refused);
    await expect(updateBundle(neighbor, id, { addReviewerIds: [neighbor.userId] })).rejects.toMatchObject(refused);
    await expect(decideReview(neighbor, id, { decision: 'approved' })).rejects.toMatchObject(refused);

    expect((await listPageComments(viewer, openId)).threads[0].status).toBe('open');
    expect(await getBundle(editor, id)).toMatchObject({
      status: 'open',
      reviewers: [{ userId: viewer.userId, status: 'pending' }],
    });
  });

  it('lets whoever manages a page delete its comments: editors on open pages only', async () => {
    const onOpen = await comment(viewer, openId);
    await expect(deleteComment(editor, onOpen.commentId)).resolves.toEqual({ ok: true });

    await restrict(openId, [
      [editor, 'editor'],
      [viewer, 'viewer'],
    ]);
    const restricted = await comment(viewer, openId);
    await expect(deleteComment(editor, restricted.commentId)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('drops the approval to-do for every approver once a proposal is settled', async () => {
    const proposal = await createProposal(proposeKey, {
      spaceSlug: 'main',
      documentId: openId,
      path: 'open.mdx',
      title: '公开页',
      action: 'replace',
      baseVersion: 1,
      proposedContent: content('公开页', '新正文'),
    });
    expect(await inboxTypes(owner)).toEqual(['proposal']);

    await rejectProposal(manager, proposal.id);
    expect(await listInbox(owner)).toEqual({ items: [], unread: 0 });
  });
});

describe('collaboration routes', () => {
  const request = (url: string, body?: unknown, headers: Record<string, string> = {}) =>
    new Request(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        host: '127.0.0.1:3000',
        origin: 'http://127.0.0.1:3000',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('maps identity, origin and visibility to status codes without caching', async () => {
    const url = `http://127.0.0.1:3000/api/collab/comments?documentId=${openId}`;
    expect((await commentsGet(request(url))).status).toBe(401);
    expect((await commentsGet(request(url, undefined, { origin: 'https://evil.example' }))).status).toBe(403);

    const spy = vi.spyOn(principalMod, 'resolvePrincipal').mockResolvedValue(viewer);
    try {
      const posted = await commentsPost(
        request(url, { documentId: openId, body: '好', requestId: 'route-0001' }),
      );
      expect(posted.status).toBe(200);
      expect(posted.headers.get('cache-control')).toBe('private, no-store');
      spy.mockResolvedValue(outsider);
      expect((await commentsGet(request(url))).status).toBe(404);
      spy.mockResolvedValue(owner);
      const exported = await exportGet(request('http://127.0.0.1:3000/api/collab/spaces/main/export'), {
        params: Promise.resolve({ slug: 'main' }),
      });
      expect(exported.headers.get('content-disposition')).toContain('attachment');
    } finally {
      spy.mockRestore();
    }
  });
});
