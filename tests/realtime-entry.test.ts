import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import WebSocket from 'ws';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GET as readyRoute } from '@/app/api/health/ready/route';
import { createUserPrincipal, type UserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { createDoc, readDoc } from '@/lib/docs/service';
import { blockSchema } from '@/lib/editor/schema';
import { isRealtimeEnabled } from '@/lib/realtime/config';
import { DENY_FORBIDDEN, DENY_FULL, DENY_STALE, REALTIME_PATH } from '@/lib/realtime/protocol';
import type { RealtimeOptions } from '@/lib/realtime/rooms';
import { startRealtimeRuntime } from '@/lib/realtime/runtime';
import { realtimeGlobals, realtimeHealth } from '@/lib/realtime/status';
import { createSpace } from '@/lib/spaces/service';
import { TestClient, until } from './helpers/realtime-client';
import { serveRealtime, signIn, upgradeStatus, type RealtimeServer } from './helpers/realtime-server';

/* PR 2 of the realtime plan: the WebSocket entry, its checks and limits, room lifecycle and the switch. */

const person = (key: string, role: 'owner' | 'member' = 'member') =>
  createUserPrincipal({ id: `entry-${key}`, email: `entry-${key}@example.com`, name: key, role });

const owner = person('owner', 'owner');
const alice = person('alice');
const bob = person('bob');
const viewer = person('viewer');
const people = [owner, alice, bob, viewer];
const schemaOf = blockSchema();

let cookies: Map<string, string>;
let server: RealtimeServer | undefined;
let clients: TestClient[] = [];
let sockets: WebSocket[] = [];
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
  pageId = (await createDoc(owner, { space: 'main', path: 'entry.mdx', title: 'Entry', content: '第一段。' })).docId;
});

afterEach(async () => {
  clients.forEach((client) => client.destroy());
  clients = [];
  sockets.forEach((socket) => socket.terminate());
  sockets = [];
  await server?.stop();
  server = undefined;
  delete realtimeGlobals.__nextstianRealtimeEntry;
  await realtimeGlobals.__nextstianRealtimeStop?.();
  delete realtimeGlobals.__nextstianRealtimeStop;
  delete realtimeGlobals.__nextstianRealtimeUpgrade;
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
  if (previousSwitch === undefined) delete process.env.NEXTSTIAN_REALTIME;
  else process.env.NEXTSTIAN_REALTIME = previousSwitch;
});

async function start(options: RealtimeOptions = {}) {
  server = await serveRealtime(options);
  return server.realtime;
}

const browserOf = (user: UserPrincipal) => ({ url: server!.url, origin: server!.origin, cookie: cookies.get(user.userId)! });
const signedIn = (user: UserPrincipal) => ({ cookie: cookies.get(user.userId)!, origin: server!.origin });

async function connect(user: UserPrincipal, name: string) {
  const client = await TestClient.open(browserOf(user), name, schemaOf);
  clients.push(client);
  return client;
}

function openSocket(headers: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(server!.url, { headers });
    sockets.push(socket);
    socket.once('open', () => resolve(socket));
    socket.once('unexpected-response', (_request, response) => reject(new Error(`refused with ${response.statusCode}`)));
    socket.on('error', reject);
  });
}

describe('the upgrade request', () => {
  it('needs a signed-in cookie from the same origin', async () => {
    await start();
    const host = new URL(server!.origin).host;
    const cookie = cookies.get(alice.userId)!;
    expect(await upgradeStatus(server!.url, signedIn(alice))).toBe(101);

    expect(await upgradeStatus(server!.url, { origin: server!.origin })).toBe(401);
    expect(await upgradeStatus(server!.url, { origin: server!.origin, cookie: 'better-auth.session_token=forged.value' })).toBe(401);
    expect(await upgradeStatus(server!.url, { cookie })).toBe(403);
    expect(await upgradeStatus(server!.url, { cookie, origin: 'https://attacker.example' })).toBe(403);
    expect(await upgradeStatus(server!.url, { cookie, origin: 'http://attacker.example', host: 'attacker.example' })).toBe(403);
    expect(await upgradeStatus(server!.url, { ...signedIn(alice), 'x-forwarded-host': 'attacker.example' })).toBe(403);
    expect(await upgradeStatus(server!.url, { ...signedIn(alice), 'sec-fetch-site': 'cross-site' })).toBe(403);
    expect(await upgradeStatus(`ws://${host}${REALTIME_PATH}/other`, signedIn(alice))).toBe(404);
  });

  it('never lets an API key or other bearer token in, even next to a valid cookie', async () => {
    await start();
    expect(await upgradeStatus(server!.url, { ...signedIn(owner), authorization: 'Bearer nsk_not_checked' })).toBe(403);
    expect(await upgradeStatus(server!.url, { origin: server!.origin, authorization: 'Bearer nsk_not_checked' })).toBe(403);
  });

  it('refuses a disabled user and a revoked session', async () => {
    await start();
    const db = await ensureDbReady();
    await db.update(schema.user).set({ disabledAt: new Date() }).where(eq(schema.user.id, alice.userId));
    expect(await upgradeStatus(server!.url, signedIn(alice))).toBe(401);
    await db.delete(schema.session).where(eq(schema.session.userId, owner.userId));
    expect(await upgradeStatus(server!.url, signedIn(owner))).toBe(401);
  });

  it('caps open sockets per user', async () => {
    await start({ limits: { maxConnectionsPerUser: 2 } });
    const first = await openSocket(signedIn(alice));
    await openSocket(signedIn(alice));
    expect(await upgradeStatus(server!.url, signedIn(alice))).toBe(429);
    expect(await upgradeStatus(server!.url, signedIn(owner))).toBe(101);
    first.close();
    let status = 0;
    for (let attempt = 0; attempt < 50 && status !== 101; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      status = await upgradeStatus(server!.url, signedIn(alice));
    }
    expect(status).toBe(101);
  });

  it('closes a socket that sends a message above the size limit', async () => {
    await start({ limits: { maxMessageBytes: 16 * 1024 } });
    const socket = await openSocket(signedIn(alice));
    const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
    socket.send(Buffer.alloc(32 * 1024, 1));
    expect(await closed).toBe(1009);
  });

  it('is not a Next.js route, and server.mjs serves the same path', () => {
    expect(existsSync(path.join(process.cwd(), 'app', ...REALTIME_PATH.split('/').filter(Boolean)))).toBe(false);
    const entry = readFileSync(path.join(process.cwd(), 'server.mjs'), 'utf8');
    expect(entry).toContain(`const REALTIME_PATH = '${REALTIME_PATH}';`);
  });
});

describe('joining a room', () => {
  it('keeps each space to its own members', async () => {
    const realtime = await start();
    const other = await createSpace(owner, { slug: 'other', name: 'Other' });
    const db = await ensureDbReady();
    await db.insert(schema.spaceMembers).values({ spaceId: other.id, userId: bob.userId, role: 'editor' });
    const otherPage = (await createDoc(owner, { space: 'other', path: 'secret.mdx', title: 'Secret', content: '别的空间。' })).docId;

    expect(await realtime.join(alice, otherPage)).toBeNull();
    expect(await realtime.join(bob, pageId)).toBeNull();
    const otherRoom = (await realtime.join(bob, otherPage))!;
    const mainRoom = (await realtime.join(alice, pageId))!;
    expect((await connect(bob, otherRoom)).state).toBe('synced');
    expect((await connect(alice, mainRoom)).state).toBe('synced');
    expect((await connect(alice, otherRoom)).reasons).toEqual([DENY_FORBIDDEN]);
    expect((await connect(bob, mainRoom)).reasons).toEqual([DENY_FORBIDDEN]);
    expect((await connect(viewer, mainRoom)).reasons).toEqual([DENY_FORBIDDEN]);
  });

  it('caps connections per page and pages in memory', async () => {
    const realtime = await start({ limits: { maxConnectionsPerPage: 1, maxRooms: 1 } });
    const name = (await realtime.join(alice, pageId))!;
    expect((await connect(alice, name)).state).toBe('synced');
    expect((await connect(owner, name)).reasons).toEqual([DENY_FULL]);
    const second = (await createDoc(owner, { space: 'main', path: 'second.mdx', title: 'Second', content: '第二页。' })).docId;
    expect(await realtime.join(alice, second)).toBeNull();
  });
});

describe('room lifecycle', () => {
  it('keeps an empty room for a short while, then unloads it and never reuses its name', async () => {
    const realtime = await start({ limits: { roomIdleMs: 500 } });
    const name = (await realtime.join(alice, pageId))!;
    expect(realtime.isLoaded(pageId)).toBe(false);
    const first = await connect(alice, name);
    expect(realtime.isLoaded(pageId)).toBe(true);
    first.destroy();
    await until(() => realtime.status().connections === 0, 5_000, 'the socket to close');
    expect(realtime.isLoaded(pageId)).toBe(true);
    expect(await realtime.join(alice, pageId)).toBe(name);
    const back = await connect(alice, name);
    expect(back.state).toBe('synced');
    back.destroy();

    await until(() => !realtime.isLoaded(pageId), 5_000, 'the room to unload');
    expect(realtime.roomName(pageId)).toBeUndefined();
    const next = (await realtime.join(alice, pageId))!;
    expect(next).not.toBe(name);
    expect((await connect(alice, name)).reasons).toEqual([DENY_STALE]);
    expect((await connect(alice, next)).state).toBe('synced');
  });

  it('forgets a room handed to a page load that nobody opened', async () => {
    const realtime = await start({ sweepMs: 50, limits: { joinTtlMs: 100 } });
    await realtime.join(alice, pageId);
    expect(realtime.roomName(pageId)).toBeDefined();
    await until(() => realtime.roomName(pageId) === undefined, 5_000, 'the unopened room to go');
  });

  it('saves and rebuilds a room that took in too many updates', async () => {
    const realtime = await start({ saveDebounceMs: 60_000, saveMaxDebounceMs: 60_000, limits: { maxRoomBytes: 4 * 1024 } });
    const client = await connect(alice, (await realtime.join(alice, pageId))!);
    client.insertParagraph(9, `保存这段 ${'字'.repeat(2_000)}`);
    await until(() => client.state === 'stale', 5_000, 'the room to be rebuilt');
    expect((await readDoc(owner, 'entry.mdx', 'main')).content).toContain('保存这段');
    expect(realtime.roomName(pageId)).not.toBe(client.name);
  });
});

describe('the switch', () => {
  it('is on only for NEXTSTIAN_REALTIME=1', () => {
    for (const value of [undefined, '', '0', 'true', 'yes']) {
      expect(isRealtimeEnabled(value === undefined ? {} : { NEXTSTIAN_REALTIME: value })).toBe(false);
    }
    expect(isRealtimeEnabled({ NEXTSTIAN_REALTIME: '1' })).toBe(true);
    expect(isRealtimeEnabled({ NEXTSTIAN_REALTIME: ' 1 ' })).toBe(true);
  });

  it('starts nothing and leaves the readiness check as it was while off', async () => {
    realtimeGlobals.__nextstianRealtimeEntry = true;
    await startRealtimeRuntime();
    expect(realtimeGlobals.__nextstianRealtimeUpgrade).toBeUndefined();
    expect(realtimeHealth()).toBeUndefined();
    const response = await readyRoute(new Request('http://127.0.0.1:3000/api/health/ready', { headers: { host: '127.0.0.1:3000' } }));
    expect(response.status).toBe(200);
    expect(Object.keys(await response.json()).sort()).toEqual(['check', 'database', 'latencyMs', 'service', 'status', 'storage']);
  });

  it('reports realtime in the readiness check while on, without failing it', async () => {
    process.env.NEXTSTIAN_REALTIME = '1';
    await startRealtimeRuntime();
    expect(realtimeGlobals.__nextstianRealtimeUpgrade).toBeUndefined();
    const request = () => new Request('http://127.0.0.1:3000/api/health/ready', { headers: { host: '127.0.0.1:3000' } });
    let response = await readyRoute(request());
    expect(response.status).toBe(200);
    expect((await response.json()).realtime).toBe('unavailable');

    realtimeGlobals.__nextstianRealtimeEntry = true;
    await startRealtimeRuntime();
    expect(realtimeGlobals.__nextstianRealtimeUpgrade).toBeTypeOf('function');
    response = await readyRoute(request());
    expect((await response.json()).realtime).toBe('ok');
  });
});
