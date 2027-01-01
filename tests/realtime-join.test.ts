import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { POST as joinRoute } from '@/app/api/admin/doc/realtime/route';
import { createUserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema } from '@/lib/db';
import { createDoc } from '@/lib/docs/service';
import { REALTIME_PATH } from '@/lib/realtime/protocol';
import { startRealtimeRuntime } from '@/lib/realtime/runtime';
import { realtimeGlobals } from '@/lib/realtime/status';
import { signIn } from './helpers/realtime-server';

/* PR 5 of the realtime plan: the page route that hands the block editor its room name. */

const person = (key: string, role: 'owner' | 'member' = 'member') =>
  createUserPrincipal({ id: `join-${key}`, email: `join-${key}@example.com`, name: `Name ${key}`, role });

const owner = person('owner', 'owner');
const alice = person('alice');
const viewer = person('viewer');
const people = [owner, alice, viewer];
const ORIGIN = 'http://127.0.0.1:3000';

let cookies: Map<string, string>;
let pageId: string;

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
const previousSwitch = process.env.NEXTSTIAN_REALTIME;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

beforeEach(async () => {
  delete process.env.NEXTSTIAN_REALTIME;
  const db = await resetDbForTests({ dataDir: 'memory://' });
  await db.insert(schema.user).values(
    people.map((user) => ({ id: user.userId, name: user.name, email: user.email, emailVerified: true, role: user.role })),
  );
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: alice.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
  ]);
  cookies = new Map(await Promise.all(people.map(async (user) => [user.userId, await signIn(user)] as const)));
  pageId = (await createDoc(owner, { space: 'main', path: 'join.mdx', title: 'Join', content: '第一段。' })).docId;
});

afterEach(async () => {
  delete realtimeGlobals.__nextstianRealtimeEntry;
  await realtimeGlobals.__nextstianRealtimeStop?.();
  delete realtimeGlobals.__nextstianRealtimeStop;
  delete realtimeGlobals.__nextstianRealtimeUpgrade;
  delete realtimeGlobals.__nextstianRealtimeJoin;
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
  if (previousSwitch === undefined) delete process.env.NEXTSTIAN_REALTIME;
  else process.env.NEXTSTIAN_REALTIME = previousSwitch;
});

async function switchOn() {
  process.env.NEXTSTIAN_REALTIME = '1';
  realtimeGlobals.__nextstianRealtimeEntry = true;
  await startRealtimeRuntime();
  expect(realtimeGlobals.__nextstianRealtimeJoin).toBeTypeOf('function');
}

function join(headers: Record<string, string>, body: unknown = { documentId: pageId }) {
  return joinRoute(
    new Request(`${ORIGIN}/api/admin/doc/realtime`, {
      method: 'POST',
      headers: { host: '127.0.0.1:3000', origin: ORIGIN, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );
}

const as = (userId: string) => ({ cookie: cookies.get(userId)! });

describe('the room name route', () => {
  it('hands out no room while the switch is off', async () => {
    const response = await join(as(alice.userId));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ room: null });
  });

  it('hands out no room while the switch is on but the realtime entry is not running', async () => {
    process.env.NEXTSTIAN_REALTIME = '1';
    await startRealtimeRuntime();
    expect(await (await join(as(alice.userId))).json()).toEqual({ room: null });
  });

  it('names the room and the signed-in user to an editor, and the same room to everyone', async () => {
    await switchOn();
    const first = await (await join(as(alice.userId))).json();
    expect(first).toEqual({
      room: expect.stringMatching(new RegExp(`^${pageId}:`)),
      path: REALTIME_PATH,
      user: { id: alice.userId, name: alice.name },
    });
    const second = await (await join(as(owner.userId))).json();
    expect(second.room).toBe(first.room);
    expect(second.user).toEqual({ id: owner.userId, name: owner.name });
  });

  it('keeps viewers, API keys, strangers and other sites out', async () => {
    await switchOn();
    expect(await (await join(as(viewer.userId))).json()).toEqual({ room: null });
    expect(await (await join(as(alice.userId), { documentId: 'missing' })).json()).toEqual({ room: null });
    expect(await (await join({ ...as(alice.userId), authorization: 'Bearer nsk_not_a_key' })).json()).not.toHaveProperty(
      'path',
    );
    expect((await join({})).status).toBe(401);
    expect((await join({ ...as(alice.userId), origin: 'https://attacker.example' })).status).toBe(403);
    expect((await join(as(alice.userId), { documentId: 42 })).status).toBe(400);
  });

  it('stops handing out rooms once realtime stops', async () => {
    await switchOn();
    await realtimeGlobals.__nextstianRealtimeStop?.();
    expect(realtimeGlobals.__nextstianRealtimeJoin).toBeUndefined();
    expect(await (await join(as(alice.userId))).json()).toEqual({ room: null });
  });
});
