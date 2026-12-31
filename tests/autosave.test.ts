import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApiKeyPrincipal, createUserPrincipal, type UserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { AUTOSAVE_MERGE_WINDOW_MS, AUTOSAVE_SUMMARY } from '@/lib/docs/autosave';
import { createDoc, getRevision, listRevisions, replaceDoc, restoreRevision } from '@/lib/docs/service';
import { versionBeforeBlockSaves } from '@/lib/editor/rollback';
import { flushPendingWebhooksForTests, setWebhookTestTransportForTests } from '@/lib/webhooks/dispatcher';
import { setWebhookDnsLookupForTests } from '@/lib/webhooks/ssrf';

const person = (id: string, role: 'owner' | 'member' = 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });

const owner = person('autosave-owner', 'owner');
const other = person('autosave-other');
const bot = createApiKeyPrincipal({
  keyId: 'autosave-key',
  keyName: 'Autosave bot',
  userId: owner.userId,
  userRole: 'owner',
  scopes: ['read', 'write'],
  pathPrefixes: [],
});

const source = (body: string) => `---\ntitle: Page\n---\n\n${body}\n`;
const PATH = 'page.mdx';

let db: AppDb;
let version = 0;

async function autosave(principal: UserPrincipal, body: string) {
  const result = await replaceDoc(principal, {
    space: 'main',
    path: PATH,
    content: source(body),
    expectedVersion: version,
    autosave: true,
  });
  version = result.version;
  return result;
}

const history = async () => (await listRevisions(owner, PATH, 'main')).revisions;

const outbox = () =>
  db.select().from(schema.webhookOutbox).where(eq(schema.webhookOutbox.event, 'doc.updated'));

beforeEach(async () => {
  db = await resetDbForTests();
  await db.insert(schema.user).values(
    [owner, other].map((user) => ({
      id: user.userId,
      name: user.name,
      email: user.email,
      emailVerified: true,
      role: user.role,
    })),
  );
  await db.insert(schema.spaceMembers).values({ spaceId: DEFAULT_SPACE_ID, userId: other.userId, role: 'editor' });
  version = (await createDoc(owner, { space: 'main', path: PATH, title: 'Page', content: 'first' })).version;
});

afterAll(async () => {
  await closeDb();
});

describe('autosave revisions', () => {
  it('folds one author’s saves into one revision while the page version still moves on', async () => {
    await autosave(owner, 'one');
    await autosave(owner, 'two');
    const last = await autosave(owner, 'three');

    expect(last.version).toBe(4);
    const revisions = await history();
    expect(revisions.map((item) => [item.version, item.summary])).toEqual([
      [4, AUTOSAVE_SUMMARY],
      [1, expect.any(String)],
    ]);
    expect(revisions[0].id).toBe(`${last.docId}@4`);
    expect((await getRevision(owner, PATH, 4, 'main')).content).toBe(source('three'));
    await expect(getRevision(owner, PATH, 2, 'main')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('still refuses a save based on a version that has moved on', async () => {
    await autosave(owner, 'one');
    await expect(
      replaceDoc(owner, { space: 'main', path: PATH, content: source('stale'), expectedVersion: 1, autosave: true }),
    ).rejects.toMatchObject({ code: 'version_conflict' });
  });

  it('never folds into another author’s revision, nor theirs into one', async () => {
    await autosave(owner, 'mine');
    await autosave(other, 'theirs');
    await autosave(owner, 'mine again');
    const revisions = await history();
    expect(revisions.map((item) => [item.version, item.actor.name])).toEqual([
      [4, owner.name],
      [3, other.name],
      [2, owner.name],
      [1, owner.name],
    ]);
  });

  it('keeps an AI write and saves that are not autosaves apart', async () => {
    await autosave(owner, 'mine');
    version = (await replaceDoc(bot, { space: 'main', path: PATH, content: source('bot'), expectedVersion: version })).version;
    await autosave(owner, 'after bot');
    version = (await replaceDoc(owner, { space: 'main', path: PATH, content: source('by hand'), expectedVersion: version })).version;
    await autosave(owner, 'after hand');
    expect((await history()).map((item) => item.version)).toEqual([6, 5, 4, 3, 2, 1]);
  });

  it('starts a new revision once the first save is ten minutes old', async () => {
    const first = await autosave(owner, 'one');
    await db
      .update(schema.revisions)
      .set({ createdAt: new Date(Date.now() - AUTOSAVE_MERGE_WINDOW_MS - 1000) })
      .where(eq(schema.revisions.id, `${first.docId}@${first.version}`));
    await autosave(owner, 'two');
    expect((await history()).map((item) => item.version)).toEqual([3, 2, 1]);
  });

  it('keeps a version that a pending proposal or a review is based on', async () => {
    const first = await autosave(owner, 'one');
    await db.insert(schema.proposals).values({
      id: 'prop-autosave',
      spaceId: DEFAULT_SPACE_ID,
      documentId: first.docId,
      path: PATH,
      action: 'replace',
      baseVersion: first.version,
      proposedContent: source('proposed'),
      authorName: 'bot',
    });
    const second = await autosave(owner, 'two');
    await db.insert(schema.reviewBundles).values({
      id: 'bnd-autosave',
      spaceId: DEFAULT_SPACE_ID,
      title: 'Review',
      createdBy: owner.userId,
      createdByName: owner.name,
      requestId: 'req-autosave',
    });
    await db.insert(schema.reviewItems).values({
      id: 'itm-autosave',
      bundleId: 'bnd-autosave',
      position: 0,
      documentId: first.docId,
      fromVersion: 1,
      toVersion: second.version,
    });
    await autosave(owner, 'three');
    expect((await history()).map((item) => item.version)).toEqual([4, 3, 2, 1]);
  });

  it('rolls back to a kept revision, and does not fold the next save into the rollback', async () => {
    await autosave(owner, 'one');
    await autosave(owner, 'two');
    const restored = await restoreRevision(owner, { space: 'main', path: PATH, version: 1, expectedVersion: version });
    version = restored.version;
    await autosave(owner, 'after rollback');
    const revisions = await history();
    expect(revisions.map((item) => [item.version, item.action])).toEqual([
      [5, 'replace'],
      [4, 'restore'],
      [3, 'replace'],
      [1, 'create'],
    ]);
  });

  it('is refused for API keys', async () => {
    await expect(
      replaceDoc(bot, { space: 'main', path: PATH, content: source('x'), expectedVersion: version, autosave: true }),
    ).rejects.toMatchObject({ code: 'bad_request' });
  });
});

describe('autosave doc.updated events', () => {
  let delivered: number[] = [];

  beforeEach(async () => {
    delivered = [];
    setWebhookDnsLookupForTests(async () => [{ address: '93.184.216.34', family: 4 }]);
    setWebhookTestTransportForTests(async (request) => {
      delivered.push((JSON.parse(request.body) as { data: { version: number } }).data.version);
      return { statusCode: 200, ok: true, error: null, bytesRead: 0 };
    });
    await db.insert(schema.webhooks).values({
      id: 'wh-autosave',
      spaceId: DEFAULT_SPACE_ID,
      name: 'hook',
      url: 'https://hooks.example.com/autosave',
      secret: 'autosave-secret',
      events: ['doc.updated'],
    });
  });

  afterEach(() => {
    setWebhookTestTransportForTests(null);
    setWebhookDnsLookupForTests(null);
  });

  it('holds one event per run and keeps it current', async () => {
    await autosave(owner, 'one');
    await autosave(owner, 'two');
    await flushPendingWebhooksForTests();
    expect(delivered).toEqual([]);
    const rows = await outbox();
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toMatchObject({ path: PATH, version: 3 });
    expect(rows[0].nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('releases the held event before another author’s, so the order stays', async () => {
    await autosave(owner, 'mine');
    version = (await replaceDoc(other, { space: 'main', path: PATH, content: source('theirs'), expectedVersion: version })).version;
    await flushPendingWebhooksForTests();
    expect(delivered).toEqual([2, 3]);
    expect(await outbox()).toEqual([]);
  });
});

describe('block editor rollback across merged versions', () => {
  it('walks past the gaps that merges leave', () => {
    const pages = [
      { version: 9, blockSaved: true },
      { version: 5, blockSaved: true },
      { version: 3, blockSaved: false },
      { version: 1, blockSaved: false },
    ];
    expect(versionBeforeBlockSaves(pages, 9)).toBe(3);
    expect(versionBeforeBlockSaves(pages.slice(2), 3)).toBe(3);
  });
});
