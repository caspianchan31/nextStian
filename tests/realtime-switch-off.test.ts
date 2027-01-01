import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { POST as joinRoute } from '@/app/api/admin/doc/realtime/route';
import { PUT as adminDocPut } from '@/app/api/admin/doc/route';
import { GET as readyRoute } from '@/app/api/health/ready/route';
import { createApiKeyPrincipal, createUserPrincipal, type UserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema } from '@/lib/db';
import { createDoc, listRevisions, readDoc } from '@/lib/docs/service';
import { blockSchema } from '@/lib/editor/schema';
import { createDocsMcpServer } from '@/lib/mcp/server';
import { liveRoomPages } from '@/lib/realtime/hooks';
import { REALTIME_PATH } from '@/lib/realtime/protocol';
import { startRealtimeRuntime } from '@/lib/realtime/runtime';
import { realtimeGlobals, realtimeHealth } from '@/lib/realtime/status';
import { TestClient, until } from './helpers/realtime-client';
import { signIn } from './helpers/realtime-server';

/*
 * PR 6 of the realtime plan: the switch-off drill. Realtime runs the way server.mjs starts it,
 * people type, the process stops on SIGTERM and comes back with NEXTSTIAN_REALTIME unset. Nothing
 * typed before the stop is lost, and single-user editing and MCP work as before.
 */

const person = (key: string, role: 'owner' | 'member' = 'member') =>
  createUserPrincipal({ id: `off-${key}`, email: `off-${key}@example.com`, name: key, role });

const owner = person('owner', 'owner');
const alice = person('alice');
const bob = person('bob');
const people = [owner, alice, bob];
const bot = createApiKeyPrincipal({
  keyId: 'off-key',
  keyName: 'Drill bot',
  userId: owner.userId,
  userRole: 'owner',
  scopes: ['read', 'write'],
  pathPrefixes: [],
});
const PATH = 'drill.mdx';
const ORIGIN = 'http://127.0.0.1:3000';
const trusted = { host: '127.0.0.1:3000', origin: ORIGIN, 'content-type': 'application/json' };
const schemaOf = blockSchema();

let cookies: Map<string, string>;
let pageId: string;
let http: Server | undefined;
let clients: TestClient[] = [];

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
    { spaceId: DEFAULT_SPACE_ID, userId: bob.userId, role: 'editor' },
  ]);
  cookies = new Map(await Promise.all(people.map(async (user) => [user.userId, await signIn(user)] as const)));
  pageId = (await createDoc(owner, { space: 'main', path: PATH, title: 'Drill', content: '第一段。' })).docId;
});

function forgetProcess() {
  delete realtimeGlobals.__nextstianRealtimeEntry;
  delete realtimeGlobals.__nextstianRealtimeStop;
  delete realtimeGlobals.__nextstianRealtimeUpgrade;
  delete realtimeGlobals.__nextstianRealtimeJoin;
}

afterEach(async () => {
  clients.forEach((client) => client.destroy());
  clients = [];
  await realtimeGlobals.__nextstianRealtimeStop?.();
  forgetProcess();
  http?.closeAllConnections();
  await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
  http = undefined;
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
  if (previousSwitch === undefined) delete process.env.NEXTSTIAN_REALTIME;
  else process.env.NEXTSTIAN_REALTIME = previousSwitch;
});

function refuse(socket: Duplex, status: string) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/* Hands realtime upgrades to whatever instrumentation.ts registered, as server.mjs does. */
async function listen(): Promise<{ url: string; origin: string }> {
  http = createServer((_request, response) => {
    response.statusCode = 404;
    response.end();
  });
  http.on('upgrade', (request, socket, head) => {
    socket.on('error', () => socket.destroy());
    const bridge = realtimeGlobals.__nextstianRealtimeUpgrade;
    if ((request.url ?? '/').split('?', 1)[0] !== REALTIME_PATH) return refuse(socket, '404 Not Found');
    if (typeof bridge !== 'function') {
      return refuse(socket, process.env.NEXTSTIAN_REALTIME?.trim() === '1' ? '503 Service Unavailable' : '404 Not Found');
    }
    bridge(request, socket, head);
  });
  await new Promise<void>((resolve) => http!.listen(0, '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;
  return { url: `ws://127.0.0.1:${port}${REALTIME_PATH}`, origin: `http://127.0.0.1:${port}` };
}

/* A process started by server.mjs with NEXTSTIAN_REALTIME=1. */
async function bootWithRealtime() {
  process.env.NEXTSTIAN_REALTIME = '1';
  realtimeGlobals.__nextstianRealtimeEntry = true;
  await startRealtimeRuntime();
  expect(realtimeHealth()).toBe('ok');
}

/* The same process gets SIGTERM, then comes back with the switch off (`next start`). */
async function stopAndRestartWithoutRealtime() {
  const stop = realtimeGlobals.__nextstianRealtimeStop;
  expect(stop).toBeTypeOf('function');
  await stop!();
  forgetProcess();
  delete process.env.NEXTSTIAN_REALTIME;
  await startRealtimeRuntime();
}

function join(user: UserPrincipal) {
  return joinRoute(
    new Request(`${ORIGIN}/api/admin/doc/realtime`, {
      method: 'POST',
      headers: { ...trusted, cookie: cookies.get(user.userId)! },
      body: JSON.stringify({ documentId: pageId }),
    }),
  );
}

async function connect(browser: { url: string; origin: string }, user: UserPrincipal) {
  const answer = (await (await join(user)).json()) as { room: string | null };
  expect(answer.room).toMatch(new RegExp(`^${pageId}:`));
  const client = await TestClient.open({ ...browser, cookie: cookies.get(user.userId)! }, answer.room!, schemaOf);
  clients.push(client);
  return client;
}

async function type(client: TestClient, text: string) {
  client.insertParagraph(99, text);
  await until(() => client.settled, 5_000, `${client.name} to reach the room`);
}

/* What the block editor's autosave sends while realtime is off. */
function autosave(user: UserPrincipal, content: string, expectedVersion: number) {
  return adminDocPut(
    new Request(`${ORIGIN}/api/admin/doc`, {
      method: 'PUT',
      headers: { ...trusted, cookie: cookies.get(user.userId)! },
      body: JSON.stringify({ space: 'main', path: PATH, content, expectedVersion, editor: 'blocks', autosave: true }),
    }),
  );
}

async function mcpClient() {
  const server = createDocsMcpServer(bot);
  const client = new Client({ name: 'drill-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function callTool<T>(client: Client, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; data: T }> {
  const result = await client.callTool({ name, arguments: args });
  const text = ((result.content ?? []) as Array<{ type: string; text?: string }>).find((part) => part.type === 'text')?.text ?? '';
  return { isError: Boolean(result.isError), data: JSON.parse(text) as T };
}

const saved = () => readDoc(owner, PATH, 'main');
const history = async () => (await listRevisions(owner, PATH, 'main')).revisions;

describe('switching realtime off', () => {
  it('saves what was typed on SIGTERM, then single-user editing and MCP carry on after a restart with the switch off', async () => {
    await bootWithRealtime();
    const browser = await listen();
    const mine = await connect(browser, alice);
    const theirs = await connect(browser, bob);
    expect(liveRoomPages()).toEqual([pageId]);

    await type(mine, 'Alice typed before the stop.');
    await type(theirs, 'Bob typed last.');
    await until(() => mine.text().includes('Bob typed last.'), 5_000, 'alice to see bob');

    await stopAndRestartWithoutRealtime();

    /* The rooms saved on the way down: one revision for the room, under the last editor. */
    const afterStop = await saved();
    expect(afterStop.version).toBe(2);
    expect(afterStop.content).toContain('Alice typed before the stop.');
    expect(afterStop.content).toContain('Bob typed last.');
    expect(afterStop.content.split('第一段。')).toHaveLength(2);
    expect((await history()).map((item) => [item.version, item.actor.name, item.participants])).toEqual([
      [2, 'bob', [alice.userId, bob.userId]],
      [1, 'owner', undefined],
    ]);

    /* Nothing of realtime is left: no hooks, no room names, no readiness field, no upgrades. */
    expect(realtimeHealth()).toBeUndefined();
    expect(realtimeGlobals.__nextstianRealtimeUpgrade).toBeUndefined();
    expect(liveRoomPages()).toEqual([]);
    expect(await (await join(alice)).json()).toEqual({ room: null });
    const ready = await readyRoute(new Request(`${ORIGIN}/api/health/ready`, { headers: { host: '127.0.0.1:3000' } }));
    expect(ready.status).toBe(200);
    expect(await ready.json()).not.toHaveProperty('realtime');
    await until(() => mine.state === 'connecting' && theirs.state === 'connecting', 5_000, 'the old sockets to drop');

    /* Single-user autosave from the block editor, with the usual version check. */
    const alicesDraft = `${afterStop.content.trimEnd()}\n\nAlice alone after the restart.\n`;
    const put = await autosave(alice, alicesDraft, afterStop.version);
    expect(put.status, await put.clone().text()).toBe(200);
    expect(((await put.json()) as { version: number }).version).toBe(3);
    const conflict = await autosave(bob, `${alicesDraft}\nBob on an old version.\n`, afterStop.version);
    expect(conflict.status).toBe(409);

    /* MCP reads the page and writes to it as before. */
    const mcp = await mcpClient();
    try {
      const read = await callTool<{ version: number; content: string }>(mcp, 'read_doc', { path: `main/${PATH}` });
      expect(read.isError).toBe(false);
      expect(read.data.version).toBe(3);
      expect(read.data.content).toContain('Alice alone after the restart.');
      const written = await callTool<{ version: number }>(mcp, 'replace_doc', {
        path: PATH,
        content: `${read.data.content.trimEnd()}\n\nWritten by MCP.\n`,
        expectedVersion: read.data.version,
      });
      expect(written.isError).toBe(false);
      expect(written.data.version).toBe(4);
      const stale = await callTool<{ error: string }>(mcp, 'replace_doc', {
        path: PATH,
        content: 'Stale write.\n',
        expectedVersion: read.data.version,
      });
      expect(stale.isError).toBe(true);
    } finally {
      await mcp.close();
    }

    const final = await saved();
    expect(final.version).toBe(4);
    for (const line of ['第一段。', 'Alice typed before the stop.', 'Bob typed last.', 'Alice alone after the restart.', 'Written by MCP.']) {
      expect(final.content).toContain(line);
    }
    expect((await history()).map((item) => item.version)).toEqual([4, 3, 2, 1]);
  });

  it('refuses realtime upgrades after the restart while the old tabs keep retrying', async () => {
    await bootWithRealtime();
    const browser = await listen();
    const mine = await connect(browser, alice);
    await type(mine, 'Typed just before the stop.');

    await stopAndRestartWithoutRealtime();
    expect((await saved()).content).toContain('Typed just before the stop.');

    /* The tab's provider keeps reconnecting; each attempt is refused and changes nothing. */
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(mine.state).toBe('connecting');
    mine.insertParagraph(99, 'Typed after the stop.');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const page = await saved();
    expect(page.version).toBe(2);
    expect(page.content).not.toContain('Typed after the stop.');
  });
});
