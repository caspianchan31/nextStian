import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PATCH as patchUserRoute } from '@/app/api/admin/users/route';
import { DELETE as revokeSessionRoute } from '@/app/api/admin/sessions/route';
import { getAuth } from '@/lib/auth/better-auth';
import { createUserPrincipal, type UserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import { createDoc } from '@/lib/docs/service';
import { blockSchema } from '@/lib/editor/schema';
import { CLOSE_REVOKED } from '@/lib/realtime/protocol';
import { removeSpaceMember, updateSpace, updateSpaceMemberRole } from '@/lib/spaces/service';
import { TestClient, until } from './helpers/realtime-client';
import { serveRealtime, signIn, type RealtimeServer } from './helpers/realtime-server';

/*
 * PR 4: the writes that take access away tell the rooms themselves. The sweep and the per-message
 * check are pushed out of reach, so only the notification can drop the editor in time.
 */

const person = (key: string, role: 'owner' | 'member' = 'member') =>
  createUserPrincipal({ id: `rh-${key}`, email: `rh-${key}@example.com`, name: key, role });

const owner = person('owner', 'owner');
const alice = person('alice');
const people = [owner, alice];
const schemaOf = blockSchema();
const HOST = '127.0.0.1:3000';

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
  await db.insert(schema.spaceMembers).values([{ spaceId: DEFAULT_SPACE_ID, userId: alice.userId, role: 'editor' }]);
  cookies = new Map(await Promise.all(people.map(async (user) => [user.userId, await signIn(user)] as const)));
  pageId = (await createDoc(owner, { space: 'main', path: 'room.mdx', title: 'Room', content: '第一段。' })).docId;
  server = await serveRealtime({ sweepMs: 600_000, authTtlMs: 600_000 });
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

async function connect(user: UserPrincipal, cookie = cookies.get(user.userId)!) {
  const name = await server!.realtime.join(user, pageId);
  const client = await TestClient.open({ url: server!.url, origin: server!.origin, cookie }, name!, schemaOf);
  clients.push(client);
  return client;
}

function request(path: string, method: string, cookie: string, body: unknown): Request {
  return new Request(`http://${HOST}${path}`, {
    method,
    headers: { host: HOST, cookie, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function sessionIdOf(cookie: string): Promise<string> {
  const headers = new Headers({ host: HOST, cookie });
  const session = await (await getAuth(headers)).api.getSession({ headers });
  return session!.session.id;
}

const restrictPage = async () =>
  updatePageAccess(
    await ensureDbReady(),
    owner,
    { id: DEFAULT_SPACE_ID, visibility: 'public' },
    null,
    { id: pageId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit' },
    { accessMode: 'restricted', grants: [] },
  );

describe('writes that take access away notify the rooms', () => {
  const cases: [string, (roomCookie: string) => Promise<unknown>][] = [
    ['removed from the space', () => removeSpaceMember(owner, 'main', alice.userId)],
    ['demoted to viewer', () => updateSpaceMemberRole(owner, 'main', alice.userId, 'viewer')],
    ['page restricted', restrictPage],
    [
      'account disabled',
      async () => {
        const response = await patchUserRoute(
          request('/api/admin/users', 'PATCH', cookies.get(owner.userId)!, { id: alice.userId, action: 'disable' }),
        );
        expect(response.status).toBe(200);
      },
    ],
    [
      'session revoked from another device',
      async (roomCookie) => {
        const other = await signIn(alice);
        const response = await revokeSessionRoute(
          request('/api/admin/sessions', 'DELETE', other, { sessionId: await sessionIdOf(roomCookie) }),
        );
        expect(response.status).toBe(200);
      },
    ],
    [
      'signed out',
      async (roomCookie) => {
        const headers = new Headers({ host: HOST, cookie: roomCookie });
        await (await getAuth(headers)).api.signOut({ headers });
      },
    ],
  ];

  it.each(cases)('%s: the editor is dropped within 5 s', async (_name, revoke) => {
    const roomCookie = cookies.get(alice.userId)!;
    const revoked = await connect(alice, roomCookie);
    const other = await connect(owner);

    await revoke(roomCookie);
    const committed = Date.now();
    await until(() => revoked.state === 'revoked', 5_000, 'the editor to be dropped');
    expect(revoked.closedAt - committed).toBeLessThan(5_000);
    expect(revoked.reasons).toEqual([CLOSE_REVOKED]);
    expect(other.state).toBe('synced');
  });

  it('turning the block editor off drops every editor of the space', async () => {
    const first = await connect(alice);
    const second = await connect(owner);
    await updateSpace(owner, 'main', { blockEditor: false });
    await until(() => first.state === 'revoked' && second.state === 'revoked', 5_000, 'both editors to be dropped');
  });

  it('keeps editors whose access did not change', async () => {
    const client = await connect(alice);
    await updateSpace(owner, 'main', { name: 'Main renamed' });
    await updateSpaceMemberRole(owner, 'main', alice.userId, 'admin');
    /* The rechecks have run; a close they sent arrives before the reply to this edit. */
    client.insertParagraph(9, 'Still here.');
    await until(() => client.settled, 5_000, 'the edit to reach the room');
    expect(client.state).toBe('synced');
  });

  it('changes access as before while realtime is stopped', async () => {
    await server!.stop();
    server = undefined;
    await expect(removeSpaceMember(owner, 'main', alice.userId)).resolves.toMatchObject({ removed: true });
    const db = await ensureDbReady();
    const rows = await db.select().from(schema.spaceMembers).where(eq(schema.spaceMembers.userId, alice.userId));
    expect(rows).toEqual([]);
  });
});
