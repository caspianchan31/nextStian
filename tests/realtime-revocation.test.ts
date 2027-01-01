import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createUserPrincipal, type UserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import { createDoc, readDoc } from '@/lib/docs/service';
import { blockSchema } from '@/lib/editor/schema';
import { removeSpaceMember, updateSpaceMemberRole } from '@/lib/spaces/service';
import { TestClient, until } from './helpers/realtime-client';
import { CLOSE_REVOKED, startRealtime, type Realtime } from './helpers/realtime-prototype';

/* Gate 1 of the realtime plan: a revoked editor stops within 5 s when notified, 30 s at most otherwise. */

const person = (key: string, role: 'owner' | 'member' = 'member') =>
  createUserPrincipal({ id: `rt-${key}`, email: `rt-${key}@example.com`, name: key, role });

const owner = person('owner', 'owner');
const alice = person('alice');
const bob = person('bob');
const viewer = person('viewer');
const outsider = person('outsider');
const people = [owner, alice, bob, viewer, outsider];
const schemaOf = blockSchema();

let sessions: Map<string, UserPrincipal>;
let realtime: Realtime | undefined;
let clients: TestClient[] = [];
let pageId: string;

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

beforeEach(async () => {
  const db = await resetDbForTests({ dataDir: 'memory://' });
  await db.insert(schema.user).values(
    people.map((user) => ({ id: user.userId, name: user.name, email: user.email, emailVerified: true, role: user.role })),
  );
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: alice.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: bob.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
  ]);
  sessions = new Map(people.map((user) => [`token-${user.name}`, user]));
  pageId = (await createDoc(owner, { space: 'main', path: 'room.mdx', title: 'Room', content: '第一段。' })).docId;
});

afterEach(async () => {
  clients.forEach((client) => client.destroy());
  clients = [];
  await realtime?.stop();
  realtime = undefined;
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

async function start(options: { sweepMs?: number; authTtlMs?: number } = {}) {
  realtime = await startRealtime({ resolveSession: (token) => sessions.get(token) ?? null, ...options });
  return realtime;
}

async function connect(user: UserPrincipal) {
  const client = await TestClient.open(realtime!.url, await realtime!.join(pageId), `token-${user.name}`, schemaOf);
  clients.push(client);
  return client;
}

const saved = async () => (await readDoc(owner, 'room.mdx', 'main')).content;

describe('who may join a room', () => {
  it('lets editors in and keeps viewers, outsiders and unknown sessions out', async () => {
    await start();
    expect((await connect(alice)).state).toBe('synced');
    expect((await connect(owner)).state).toBe('synced');
    const refused = await Promise.all([connect(viewer), connect(outsider)]);
    expect(refused.map((client) => [client.state, client.reasons])).toEqual([
      ['denied', ['forbidden']],
      ['denied', ['forbidden']],
    ]);
    const anonymous = await TestClient.open(realtime!.url, await realtime!.join(pageId), 'no-such-token', schemaOf);
    clients.push(anonymous);
    expect(anonymous.reasons).toEqual(['unauthenticated']);
    const guessed = await TestClient.open(realtime!.url, `${pageId}:guessed`, 'token-alice', schemaOf);
    clients.push(guessed);
    expect(guessed.state).toBe('stale');
  });

  it('keeps an editor out of a page under a restricted ancestor', async () => {
    const parent = await createDoc(owner, { space: 'main', path: 'locked.mdx', title: 'Locked', content: '上级。' });
    pageId = (
      await createDoc(owner, { space: 'main', path: 'locked/child.mdx', title: 'Child', content: '下级。', parentId: parent.docId })
    ).docId;
    await updatePageAccess(
      await ensureDbReady(),
      owner,
      { id: DEFAULT_SPACE_ID, visibility: 'public' },
      null,
      { id: parent.docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit' },
      { accessMode: 'restricted', grants: [] },
    );
    await start();
    expect((await connect(owner)).state).toBe('synced');
    expect((await connect(alice)).reasons).toEqual(['forbidden']);
  });

  it('fills the presence list from the session, not from what the browser claims', async () => {
    await start();
    const mine = await connect(alice);
    const theirs = await connect(bob);
    mine.provider.setAwarenessField('user', { id: owner.userId, name: 'owner' });
    await until(() => [...theirs.provider.awareness!.getStates().values()].some((state) => state.user), 5_000, 'presence');
    const seen = [...theirs.provider.awareness!.getStates().entries()]
      .filter(([id]) => id !== theirs.ydoc.clientID)
      .map(([, state]) => state.user);
    expect(seen).toEqual([{ id: alice.userId, name: 'alice' }]);
  });
});

describe('revoking access while connected', () => {
  const revocations: [string, () => Promise<unknown>][] = [
    ['demoted to viewer', () => updateSpaceMemberRole(owner, 'main', alice.userId, 'viewer')],
    ['removed from the space', () => removeSpaceMember(owner, 'main', alice.userId)],
    [
      'page restricted',
      async () =>
        updatePageAccess(
          await ensureDbReady(),
          owner,
          { id: DEFAULT_SPACE_ID, visibility: 'public' },
          null,
          { id: pageId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit' },
          { accessMode: 'restricted', grants: [] },
        ),
    ],
    ['session revoked', async () => sessions.delete('token-alice')],
  ];

  it.each(revocations)('%s: the notified room drops the editor within 5 s', async (_name, revoke) => {
    await start();
    const revoked = await connect(alice);
    const other = await connect(owner);
    revoked.insertParagraph(9, '撤权前。');
    await until(() => other.text().includes('撤权前。'), 5_000, 'the edit before revoking');

    await revoke();
    const committed = Date.now();
    await realtime!.accessChanged(DEFAULT_SPACE_ID);
    await until(() => revoked.state === 'revoked', 5_000, 'the editor to be dropped');
    expect(revoked.closedAt - committed).toBeLessThan(5_000);
    console.log(`notified drop after ${revoked.closedAt - committed} ms`);
    expect(revoked.reasons).toEqual([CLOSE_REVOKED]);
    expect(other.state).toBe('synced');

    /* Typing after the drop reaches nobody and is never saved. */
    revoked.insertParagraph(9, '撤权后。');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(other.text()).not.toContain('撤权后。');
    await realtime!.flush(pageId);
    expect(await saved()).toContain('撤权前。');
    expect(await saved()).not.toContain('撤权后。');
  });

  it('rejects the next message from an editor whose check is older than its time to live', async () => {
    await start({ authTtlMs: 1_000, sweepMs: 600_000 });
    const revoked = await connect(alice);
    const other = await connect(owner);
    await updateSpaceMemberRole(owner, 'main', alice.userId, 'viewer');
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    revoked.insertParagraph(9, '过期后。');
    await until(() => revoked.state === 'revoked', 5_000, 'the message to be rejected');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(other.text()).not.toContain('过期后。');
    await realtime!.flush(pageId);
    expect(await saved()).not.toContain('过期后。');
  });

  it('drops an idle editor at the 30 s sweep when nothing notified the room', { timeout: 60_000 }, async () => {
    /* The presence heartbeat would trigger the per-message check first; keep it out of this one. */
    await start({ authTtlMs: 600_000 });
    const revoked = await connect(alice);
    const other = await connect(owner);
    await updateSpaceMemberRole(owner, 'main', alice.userId, 'viewer');
    const committed = Date.now();
    await until(() => revoked.state === 'revoked', 35_000, 'the sweep');
    expect(revoked.closedAt - committed).toBeLessThanOrEqual(31_000);
    console.log(`sweep drop after ${revoked.closedAt - committed} ms`);
    expect(other.state).toBe('synced');
  });

  it('drops an idle editor through the presence heartbeat within the check time to live', { timeout: 60_000 }, async () => {
    await start({ sweepMs: 600_000 });
    const revoked = await connect(alice);
    await connect(owner);
    await updateSpaceMemberRole(owner, 'main', alice.userId, 'viewer');
    const committed = Date.now();
    await until(() => revoked.state === 'revoked', 35_000, 'the heartbeat');
    console.log(`heartbeat drop after ${revoked.closedAt - committed} ms`);
    expect(revoked.closedAt - committed).toBeLessThanOrEqual(31_000);
  });
});
