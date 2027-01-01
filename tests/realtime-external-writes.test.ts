import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { eq, sql } from 'drizzle-orm';
import { strToU8, zipSync } from 'fflate';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PUT as adminDocPut } from '@/app/api/admin/doc/route';
import { PUT as v1PagePut } from '@/app/api/v1/pages/[id]/route';
import { issueKey, verifyToken } from '@/lib/auth/keys';
import { createUserPrincipal, type ApiKeyPrincipal, type UserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { importFromZip } from '@/lib/docs/import-export';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import {
  createDoc,
  deleteDoc,
  isProposedWriteResult,
  listRevisions,
  moveDoc,
  readDoc,
  replaceDoc,
  restoreRevision,
} from '@/lib/docs/service';
import { blockSchema } from '@/lib/editor/schema';
import { createDocsMcpServer } from '@/lib/mcp/server';
import { approveProposal } from '@/lib/proposals/service';
import { CLOSE_DELETED, CLOSE_REBUILT, CLOSE_REVOKED, DENY_FORBIDDEN, DENY_STALE } from '@/lib/realtime/protocol';
import type { Realtime, RealtimeOptions } from '@/lib/realtime/rooms';
import { updateSpaceMemberRole } from '@/lib/spaces/service';
import { TestClient, until } from './helpers/realtime-client';
import { serveRealtime, signIn, type RealtimeServer } from './helpers/realtime-server';

/*
 * PR 4 of the realtime plan: every write that does not come from the room goes through the real
 * entry point (MCP, REST, source save, restore, proposal, import, move, delete), which saves the
 * room first and then writes the new version into it or rebuilds it. The offline and conflict
 * cases are the ones the v2.0 evaluation asks for before realtime is switched on.
 */

const person = (key: string, role: 'owner' | 'member' = 'member') =>
  createUserPrincipal({ id: `rx-${key}`, email: `rx-${key}@example.com`, name: key, role });

const owner = person('owner', 'owner');
const alice = person('alice');
const bob = person('bob');
const people = [owner, alice, bob];
const PATH = 'room.mdx';
const HOST = '127.0.0.1:3000';
const schemaOf = blockSchema();

let db: AppDb;
let cookies: Map<string, string>;
let server: RealtimeServer | undefined;
let clients: TestClient[] = [];
let pageId: string;
let token: string;
let bot: ApiKeyPrincipal;

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

beforeEach(async () => {
  db = await resetDbForTests({ dataDir: 'memory://' });
  await db.insert(schema.user).values(
    people.map((user) => ({ id: user.userId, name: user.name, email: user.email, emailVerified: true, role: user.role })),
  );
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: alice.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: bob.userId, role: 'editor' },
  ]);
  cookies = new Map(await Promise.all(people.map(async (user) => [user.userId, await signIn(user)] as const)));
  pageId = (await createDoc(owner, { space: 'main', path: PATH, title: 'Room', content: '第一段。\n\n第二段。' })).docId;
  ({ token } = await issueKey(owner, {
    name: 'Room bot',
    scopes: ['read', 'write'],
    pathPrefixes: ['*'],
    writeMode: 'direct',
    spaceIds: [DEFAULT_SPACE_ID],
  }));
  bot = (await verifyToken(token))!;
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

/* Saves only when something asks for it, and nobody is dropped by a recheck nobody asked for. */
async function start(options: RealtimeOptions = {}): Promise<Realtime> {
  server = await serveRealtime({ saveDebounceMs: 60_000, saveMaxDebounceMs: 120_000, authTtlMs: 600_000, sweepMs: 600_000, ...options });
  return server.realtime;
}

async function connect(user: UserPrincipal) {
  const name = await server!.realtime.join(user, pageId);
  const client = await TestClient.open(
    { url: server!.url, origin: server!.origin, cookie: cookies.get(user.userId)! },
    name!,
    schemaOf,
  );
  clients.push(client);
  return client;
}

async function type(client: TestClient, text: string) {
  client.insertParagraph(99, text);
  await until(() => client.settled, 5_000, `${client.name} to reach the room`);
}

async function backOnline(client: TestClient) {
  await client.online();
  await until(() => client.state !== 'connecting' && client.settled, 10_000, 'the client to come back');
}

const saved = async () => readDoc(owner, PATH, 'main');
const count = (text: string, part: string) => text.split(part).length - 1;
const everSaved = async () =>
  (await db.select({ content: schema.revisions.content }).from(schema.revisions).where(eq(schema.revisions.documentId, pageId))).map(
    (row) => row.content,
  );

async function mcp() {
  const client = new Client({ name: 'realtime-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([createDocsMcpServer(bot).connect(serverTransport), client.connect(clientTransport)]);
  return async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return { isError: result.isError === true, text: JSON.stringify(result.content) };
  };
}

function http(method: string, path: string, body: unknown): Request {
  return new Request(`http://${HOST}${path}`, {
    method,
    headers: { host: HOST, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('writes from outside the room', () => {
  it('MCP: saves the room first, refuses the version the agent read, then writes into the room', async () => {
    const realtime = await start();
    const mine = await connect(alice);
    const theirs = await connect(bob);
    const read = await saved();
    await type(mine, 'Typed before the agent.');

    const call = await mcp();
    const stale = await call('replace_doc', { path: PATH, content: `${read.content}\nAgent line.\n`, expectedVersion: read.version });
    expect(stale.isError).toBe(true);
    const page = await saved();
    expect(page.version).toBe(read.version + 1);
    expect(page.content).toContain('Typed before the agent.');

    const fresh = await call('replace_doc', { path: PATH, content: `${page.content}\nAgent line.\n`, expectedVersion: page.version });
    expect(fresh.isError).toBe(false);
    await until(() => mine.injected === 1 && theirs.injected === 1, 5_000, 'the agent write to reach both');
    expect([mine.announcedEarly, theirs.announcedEarly]).toEqual([[], []]);
    expect(mine.text()).toContain('Agent line.');
    expect([mine.state, theirs.state]).toEqual(['synced', 'synced']);

    await type(theirs, 'After the agent.');
    await realtime.flush(pageId);
    const final = (await saved()).content;
    for (const part of ['Typed before the agent.', 'Agent line.', 'After the agent.']) expect(count(final, part)).toBe(1);
  });

  it.each([
    [
      'REST page update',
      async (content: string, expectedVersion: number) =>
        v1PagePut(http('PUT', `/api/v1/pages/${pageId}`, { content, expectedVersion }), { params: Promise.resolve({ id: pageId }) }),
    ],
    [
      'source mode save',
      async (content: string, expectedVersion: number) => adminDocPut(http('PUT', '/api/admin/doc', { path: PATH, content, expectedVersion })),
    ],
  ])('%s: writes the new version into the room without a rebuild', async (_name, put) => {
    const realtime = await start();
    const mine = await connect(alice);
    const page = await saved();
    const response = await put(`${page.content}\nFrom outside.\n`, page.version);
    expect(response.status).toBe(200);
    await until(() => mine.injected === 1, 5_000, 'the write to reach the room');
    expect(mine.state).toBe('synced');
    expect(mine.announcedEarly).toEqual([]);
    expect(mine.text()).toContain('From outside.');
    await type(mine, 'Still typing.');
    await realtime.flush(pageId);
    expect((await saved()).content).toMatch(/From outside\.[\s\S]*Still typing\./);
  });

  it('restore: the room saves before revisions are listed and the target is picked', async () => {
    await start();
    const mine = await connect(alice);
    await type(mine, 'Typed before the restore.');

    const listed = await listRevisions(owner, PATH, 'main');
    expect(listed.currentVersion).toBe(2);
    expect(listed.revisions.map((revision) => revision.version)).toEqual([2, 1]);
    await restoreRevision(owner, { space: 'main', path: PATH, version: 1, expectedVersion: listed.currentVersion });

    await until(() => mine.injected === 1, 5_000, 'the restored version to reach the room');
    expect(mine.state).toBe('synced');
    expect(mine.announcedEarly).toEqual([]);
    expect(mine.text()).not.toContain('Typed before the restore.');
    expect((await saved()).content).not.toContain('Typed before the restore.');
    expect((await everSaved()).some((content) => content.includes('Typed before the restore.'))).toBe(true);
  });

  it('proposal approval: writes into an idle room; unsaved typing makes the proposal stale', async () => {
    await start();
    const mine = await connect(alice);
    const { token: proposeToken } = await issueKey(owner, {
      name: 'Proposer',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      spaceIds: [DEFAULT_SPACE_ID],
      writeMode: 'propose',
    });
    const proposer = (await verifyToken(proposeToken))!;
    const propose = async (line: string) => {
      const page = await saved();
      const result = await replaceDoc(proposer, { space: 'main', path: PATH, content: `${page.content}\n${line}\n`, expectedVersion: page.version });
      if (!isProposedWriteResult(result)) throw new Error('expected a proposal');
      return result.proposalId;
    };

    const first = await propose('Proposed line.');
    await expect(approveProposal(owner, first)).resolves.toMatchObject({ conflict: false });
    await until(() => mine.injected === 1, 5_000, 'the approved version to reach the room');
    expect(mine.announcedEarly).toEqual([]);
    expect(mine.text()).toContain('Proposed line.');

    const second = await propose('Second proposal.');
    await type(mine, 'Typed while it waited.');
    await expect(approveProposal(owner, second)).resolves.toMatchObject({ conflict: true });
    const page = (await saved()).content;
    expect(page).toContain('Typed while it waited.');
    expect(page).not.toContain('Second proposal.');
    expect(mine.state).toBe('synced');
  });

  it('import: saves the room, then writes the imported page into it', async () => {
    const realtime = await start();
    const mine = await connect(alice);
    await type(mine, 'Typed before the import.');
    const imported = await importFromZip(zipSync({ [PATH]: strToU8('---\ntitle: Room\n---\n\nImported line.\n') }), {
      mode: 'merge',
      principal: owner,
    });
    expect(imported.errors).toEqual([]);
    await until(() => mine.injected === 1, 5_000, 'the import to reach the room');
    expect(mine.state).toBe('synced');
    expect(mine.announcedEarly).toEqual([]);
    expect(mine.text()).toContain('Imported line.');
    expect((await everSaved()).some((content) => content.includes('Typed before the import.'))).toBe(true);
    await type(mine, 'After the import.');
    await realtime.flush(pageId);
    expect((await saved()).content).toContain('After the import.');
  });

  it('move: the room stays open and rechecks everyone against the new parent', async () => {
    const realtime = await start();
    const parent = await createDoc(owner, { space: 'main', path: 'locked.mdx', title: 'Locked', content: '上级。' });
    await updatePageAccess(
      await ensureDbReady(),
      owner,
      { id: DEFAULT_SPACE_ID, visibility: 'public' },
      null,
      { id: parent.docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit' },
      { accessMode: 'restricted', grants: [] },
    );
    const mine = await connect(owner);
    const theirs = await connect(bob);
    await type(theirs, 'Typed before the move.');

    const moved = await moveDoc(owner, { space: 'main', from: PATH, parentId: parent.docId });
    await until(() => theirs.state === 'revoked', 5_000, 'bob to lose the moved page');
    expect(theirs.reasons).toEqual([CLOSE_REVOKED]);
    expect(mine.state).toBe('synced');

    await type(mine, 'Typed after the move.');
    await realtime.flush(pageId);
    const page = await readDoc(owner, moved.path, 'main');
    expect(page.content).toMatch(/Typed before the move\.[\s\S]*Typed after the move\./);
  });

  it('delete: saves the room, then closes it for good', async () => {
    const realtime = await start();
    const mine = await connect(alice);
    const name = realtime.roomName(pageId);
    await type(mine, 'Typed before the delete.');
    await deleteDoc(owner, { space: 'main', path: PATH });

    await until(() => mine.state === 'deleted', 5_000, 'the room to close');
    expect(mine.reasons).toEqual([CLOSE_DELETED]);
    expect(realtime.roomName(pageId)).toBeUndefined();
    expect(await realtime.join(alice, pageId)).toBeNull();
    expect((await everSaved()).some((content) => content.includes('Typed before the delete.'))).toBe(true);

    const late = await TestClient.open({ url: server!.url, origin: server!.origin, cookie: cookies.get(bob.userId)! }, name!, schemaOf);
    clients.push(late);
    expect(late.reasons).toEqual([DENY_STALE]);
  });
});

describe('a room the page moved on without', () => {
  /* A write the hooks never saw, such as another process on the same database. */
  const writeBehindTheRoom = async (line: string) => {
    await db
      .update(schema.documents)
      .set({ content: sql`${schema.documents.content} || ${`\n\n${line}\n`}`, version: sql`${schema.documents.version} + 1` })
      .where(eq(schema.documents.id, pageId));
  };

  it('freezes on a conflicting save, starts a new generation and hands the typing back', async () => {
    const realtime = await start();
    const mine = await connect(alice);
    const theirs = await connect(bob);
    const before = realtime.roomName(pageId);
    await type(mine, 'Unsaved alpha.');
    await writeBehindTheRoom('Written behind.');
    await realtime.flush(pageId);

    await until(() => mine.state === 'stale' && theirs.state === 'stale', 5_000, 'the room to be rebuilt');
    expect(mine.reasons).toEqual([CLOSE_REBUILT]);
    expect(mine.intended()).toContain('Unsaved alpha.');
    expect((await saved()).content).not.toContain('Unsaved alpha.');
    expect(realtime.conflictOf(pageId)).toBeUndefined();

    /* The old generation is refused; the new one starts from the saved page. */
    const name = await realtime.join(alice, pageId);
    expect(name).not.toBe(before);
    const again = await connect(alice);
    expect(again.text()).toContain('Written behind.');
    expect(again.text()).not.toContain('Unsaved alpha.');
    const old = await TestClient.open({ url: server!.url, origin: server!.origin, cookie: cookies.get(bob.userId)! }, before!, schemaOf);
    clients.push(old);
    expect(old.reasons).toEqual([DENY_STALE]);
  });

  it('catches up when told the space changed: an idle room takes the version, a busy one is rebuilt', async () => {
    const realtime = await start();
    const mine = await connect(alice);
    await writeBehindTheRoom('Idle catch up.');
    realtime.pagesChanged(DEFAULT_SPACE_ID);
    await until(() => mine.injected === 1, 5_000, 'the idle room to catch up');
    expect(mine.state).toBe('synced');
    expect(mine.announcedEarly).toEqual([]);
    expect(mine.text()).toContain('Idle catch up.');

    await type(mine, 'Busy typing.');
    await writeBehindTheRoom('Busy catch up.');
    realtime.pagesChanged(DEFAULT_SPACE_ID);
    await until(() => mine.state === 'stale', 5_000, 'the busy room to be rebuilt');
    expect(mine.intended()).toContain('Busy typing.');
  });
});

describe('offline and conflict cases from the v2.0 evaluation', () => {
  it.each([
    ['alice first', [0, 1]],
    ['bob first', [1, 0]],
  ])('offline edits to different and to the same paragraph merge once each (%s)', async (_order, order) => {
    const realtime = await start();
    const both = [await connect(alice), await connect(bob)];
    both.forEach((client) => client.offline());
    both[0].appendToParagraph(0, ' A-one');
    both[1].appendToParagraph(1, ' B-two');
    both[1].appendToParagraph(0, ' B-one');
    for (const index of order) await backOnline(both[index]);
    await until(() => both[0].text() === both[1].text(), 5_000, 'the clients to converge');
    await realtime.flush(pageId);

    const final = (await saved()).content;
    for (const marker of ['A-one', 'B-one', 'B-two', '第一段', '第二段']) expect(count(final, marker)).toBe(1);
    expect(both.map((client) => client.state)).toEqual(['synced', 'synced']);
  });

  it('a paragraph deleted online while someone edits it offline converges without duplicates', async () => {
    const realtime = await start();
    const mine = await connect(alice);
    const theirs = await connect(bob);
    theirs.offline();
    theirs.appendToParagraph(1, ' offline edit');
    mine.ydoc.transact(() => mine.fragment.delete(1, 1));
    await until(() => mine.settled, 5_000, 'the delete to reach the room');
    await backOnline(theirs);
    await until(() => mine.text() === theirs.text(), 5_000, 'the clients to converge');
    await realtime.flush(pageId);

    const final = (await saved()).content;
    expect(count(final, '第一段')).toBe(1);
    expect(count(final, '第二段')).toBe(0);
    expect(count(final, 'offline edit')).toBeLessThanOrEqual(1);
    expect(mine.text()).toBe(theirs.text());
  });

  it('an agent writes while someone is offline: untouched clients catch up, offline typing is handed back', async () => {
    const realtime = await start();
    const mine = await connect(alice);
    const theirs = await connect(bob);
    mine.offline();
    theirs.offline();
    theirs.appendToParagraph(0, ' typed offline');

    const page = await saved();
    await replaceDoc(bot, { space: 'main', path: PATH, content: `${page.content}\n\nAgent while offline.\n`, expectedVersion: page.version });
    expect(realtime.injectionsOf(pageId)).toBe(1);

    await backOnline(mine);
    expect(mine.state).toBe('synced');
    expect(mine.text()).toContain('Agent while offline.');

    await backOnline(theirs);
    await until(() => theirs.state === 'stale', 5_000, 'the offline typing to be handed back');
    expect(theirs.intended()).toContain('typed offline');
    await realtime.flush(pageId);
    const final = (await saved()).content;
    expect(final).toContain('Agent while offline.');
    expect(final).not.toContain('typed offline');
  });

  it('a page moved while someone is offline keeps their typing', async () => {
    const realtime = await start();
    await connect(alice);
    const theirs = await connect(bob);
    theirs.offline();
    theirs.appendToParagraph(0, ' typed offline');
    const moved = await moveDoc(owner, { space: 'main', from: PATH, slug: 'renamed' });
    await backOnline(theirs);
    expect(theirs.state).toBe('synced');
    await realtime.flush(pageId);
    expect((await readDoc(owner, moved.path, 'main')).content).toContain('typed offline');
  });

  it('a page deleted while someone is offline refuses their reconnect', async () => {
    const realtime = await start();
    const mine = await connect(alice);
    const theirs = await connect(bob);
    theirs.offline();
    theirs.appendToParagraph(0, ' typed offline');
    await deleteDoc(owner, { space: 'main', path: PATH });
    await until(() => mine.state === 'deleted', 5_000, 'the room to close');
    await theirs.online();
    await until(() => theirs.state !== 'connecting', 10_000, 'the reconnect to be refused');
    /* Refused on reconnect, or told on its way out if the socket had not closed yet. */
    expect([DENY_STALE, CLOSE_DELETED]).toContain(theirs.reasons[0]);
    expect(realtime.isLoaded(pageId)).toBe(false);
    expect((await everSaved()).some((content) => content.includes('typed offline'))).toBe(false);
  });

  /*
   * The server may not have read the close frame yet when the role changes; it then still sends
   * the revocation, which a browser drops because its socket is closing. Revoked first, the
   * client is told before it goes offline. Either way the reconnect is refused.
   */
  it.each([
    ['after the server saw the socket close', 'seen', [DENY_FORBIDDEN]],
    ['before the server saw the socket close', 'unread', [DENY_FORBIDDEN]],
    ['just before the socket closed', 'revoked', [CLOSE_REVOKED, DENY_FORBIDDEN]],
  ] as const)('access revoked while someone is offline keeps their backlog out, %s', async (_when, order, reasons) => {
    const realtime = await start();
    const mine = await connect(alice);
    const theirs = await connect(bob);
    const socket = server!.socketOf(bob.userId)!;
    if (order === 'revoked') {
      await updateSpaceMemberRole(owner, 'main', bob.userId, 'viewer');
      await until(() => theirs.state === 'revoked', 5_000, 'the revocation to arrive');
    }
    if (order === 'unread') socket.pause();
    theirs.offline();
    theirs.appendToParagraph(0, ' typed offline');
    if (order === 'seen') await until(() => realtime.status().connections === 1, 5_000, 'the server to drop the socket');
    if (order !== 'revoked') await updateSpaceMemberRole(owner, 'main', bob.userId, 'viewer');
    if (order === 'unread') {
      expect(realtime.status().connections).toBe(2);
      socket.resume();
    }
    await theirs.online();
    await until(() => theirs.reasons.includes(DENY_FORBIDDEN), 10_000, 'the reconnect to be refused');
    expect(theirs.reasons).toEqual(reasons);

    await type(mine, 'Alice keeps going.');
    await realtime.flush(pageId);
    expect((await saved()).content).toContain('Alice keeps going.');
    expect((await everSaved()).some((content) => content.includes('typed offline'))).toBe(false);
    expect(mine.text()).not.toContain('typed offline');
  });
});
