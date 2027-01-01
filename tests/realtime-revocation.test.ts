import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createUserPrincipal, type UserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import { createDoc, readDoc } from '@/lib/docs/service';
import { blockSchema } from '@/lib/editor/schema';
import { CLOSE_REVOKED, DENY_FORBIDDEN } from '@/lib/realtime/protocol';
import type { RealtimeOptions } from '@/lib/realtime/rooms';
import { removeSpaceMember, updateSpaceMemberRole } from '@/lib/spaces/service';
import { TestClient, until } from './helpers/realtime-client';
import { serveRealtime, signIn, type RealtimeServer } from './helpers/realtime-server';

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

let cookies: Map<string, string>;
let server: RealtimeServer | undefined;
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
  cookies = new Map(await Promise.all(people.map(async (user) => [user.userId, await signIn(user)] as const)));
  pageId = (await createDoc(owner, { space: 'main', path: 'room.mdx', title: 'Room', content: '第一段。' })).docId;
});

afterEach(async () => {
  clients.forEach((client) => client.destroy());
  clients = [];
  await server?.stop();
  server = undefined;
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

async function start(options: RealtimeOptions = {}) {
  server = await serveRealtime(options);
  return server.realtime;
}

const browserOf = (user: UserPrincipal) => ({ url: server!.url, origin: server!.origin, cookie: cookies.get(user.userId)! });

/* Someone without edit rights gets no room name from a page load; try the owner's one instead. */
async function connect(user: UserPrincipal) {
  const realtime = server!.realtime;
  const name = (await realtime.join(user, pageId)) ?? (await realtime.join(owner, pageId));
  const client = await TestClient.open(browserOf(user), name!, schemaOf);
  clients.push(client);
  return client;
}

const saved = async () => (await readDoc(owner, 'room.mdx', 'main')).content;

describe('who may join a room', () => {
  it('lets editors in and keeps viewers and outsiders out', async () => {
    const realtime = await start();
    expect(await realtime.join(viewer, pageId)).toBeNull();
    expect(await realtime.join(outsider, pageId)).toBeNull();
    expect((await connect(alice)).state).toBe('synced');
    expect((await connect(owner)).state).toBe('synced');
    const refused = await Promise.all([connect(viewer), connect(outsider)]);
    expect(refused.map((client) => [client.state, client.reasons])).toEqual([
      ['denied', [DENY_FORBIDDEN]],
      ['denied', [DENY_FORBIDDEN]],
    ]);
    const guessed = await TestClient.open(browserOf(alice), `${pageId}:guessed`, schemaOf);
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
    expect((await connect(alice)).reasons).toEqual([DENY_FORBIDDEN]);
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
    [
      'session revoked',
      async () => (await ensureDbReady()).delete(schema.session).where(eq(schema.session.userId, alice.userId)),
    ],
  ];

  it.each(revocations)('%s: the notified room drops the editor within 5 s', async (_name, revoke) => {
    await start();
    const revoked = await connect(alice);
    const other = await connect(owner);
    revoked.insertParagraph(9, '撤权前。');
    await until(() => other.text().includes('撤权前。'), 5_000, 'the edit before revoking');

    await revoke();
    const committed = Date.now();
    await server!.realtime.accessChanged(DEFAULT_SPACE_ID);
    await until(() => revoked.state === 'revoked', 5_000, 'the editor to be dropped');
    expect(revoked.closedAt - committed).toBeLessThan(5_000);
    console.log(`notified drop after ${revoked.closedAt - committed} ms`);
    expect(revoked.reasons).toEqual([CLOSE_REVOKED]);
    expect(other.state).toBe('synced');

    /* Typing after the drop reaches nobody and is never saved. */
    revoked.insertParagraph(9, '撤权后。');
    await until(() => server!.realtime.status().connections === 1, 5_000, 'the server to drop the socket');
    await server!.realtime.flush(pageId);
    expect(await saved()).toContain('撤权前。');
    expect(await saved()).not.toContain('撤权后。');
    expect(other.text()).not.toContain('撤权后。');
  });

  it('rejects the next message from an editor whose check is older than its time to live', async () => {
    await start({ authTtlMs: 1_000, sweepMs: 600_000 });
    const revoked = await connect(alice);
    const other = await connect(owner);
    await updateSpaceMemberRole(owner, 'main', alice.userId, 'viewer');
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    revoked.insertParagraph(9, '过期后。');
    await until(() => revoked.state === 'revoked', 5_000, 'the message to be rejected');
    await until(() => server!.realtime.status().connections === 1, 5_000, 'the server to drop the socket');
    await server!.realtime.flush(pageId);
    expect(await saved()).not.toContain('过期后。');
    expect(other.text()).not.toContain('过期后。');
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
