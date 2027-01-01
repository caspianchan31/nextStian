import { eq } from 'drizzle-orm';
import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApiKeyPrincipal, createUserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema } from '@/lib/db';
import { createDoc, listRevisions, readDoc, replaceDoc, restoreRevision } from '@/lib/docs/service';
import { openBlockDocument, serializeBlockDocument } from '@/lib/editor/document';
import { blockSchema } from '@/lib/editor/schema';
import { DocsError } from '@/lib/errors';
import { TestClient, until } from './helpers/realtime-client';
import { serveRealtime, signIn } from './helpers/realtime-server';

/*
 * Gate 2 of the realtime plan. Random sequences of typing, saves, MCP writes, restores, restarts
 * and reconnects from an old room generation. Afterwards every word anyone typed is in a saved
 * revision or was handed back to its author, nothing is duplicated, and everyone converges.
 */

const person = (key: string, role: 'owner' | 'member' = 'member') =>
  createUserPrincipal({ id: `seq-${key}`, email: `seq-${key}@example.com`, name: key, role });
const owner = person('owner', 'owner');
const alice = person('alice');
const bob = person('bob');
const editors = [alice, bob];
const bot = createApiKeyPrincipal({
  keyId: 'seq-key',
  keyName: 'Sequence bot',
  userId: owner.userId,
  userRole: 'owner',
  scopes: ['read', 'write'],
  pathPrefixes: [],
});

const CARDS = '<Cards>\n  <Card title="S4D" />\n</Cards>';
const BODY = [
  '## 标题 S1A',
  '第一段 S2B **粗体**。',
  '- 列表 S3C\n- 第二项',
  CARDS,
  '| a | b |\n| - | - |\n| S5E | 2 |',
  '最后一段 S6F。',
].join('\n\n');
const SENTINELS = ['S1A', 'S2B', 'S3C', 'S4D', 'S5E', 'S6F'];
const PATH = 'seq.mdx';
const schemaOf = blockSchema();
const count = (text: string, needle: string) => text.split(needle).length - 1;
const markersIn = (text: string) => text.match(/K\d+Q/g) ?? [];

type Op =
  | { kind: 'insert' | 'append'; who: number; at: number; wait: boolean }
  | { kind: 'save' | 'mcp' | 'settle' }
  | { kind: 'restore'; back: number }
  | { kind: 'restart'; crash: boolean }
  | { kind: 'offline' | 'online'; who: number };

const who = fc.integer({ min: 0, max: 1 });
const opArbitrary: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('insert' as const), who, at: fc.nat(12), wait: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('append' as const), who, at: fc.nat(12), wait: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('save' as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('mcp' as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('restore' as const), back: fc.nat(6) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('restart' as const), crash: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('offline' as const), who }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('online' as const), who }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('settle' as const) }) },
);

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

interface Stats {
  runs: number;
  markers: number;
  handedBack: number;
  rebuilt: number;
  mcpWrites: number;
  restores: number;
}

/** Runs one sequence and checks the invariants; returns what happened, for the log. */
async function runSequence(ops: Op[], stats?: Stats, saveDebounceMs = 200, flushTimeoutMs?: number) {
  const db = await resetDbForTests({ dataDir: 'memory://' });
  await db.insert(schema.user).values(
    [owner, ...editors].map((user) => ({ id: user.userId, name: user.name, email: user.email, emailVerified: true, role: user.role })),
  );
  await db.insert(schema.spaceMembers).values(editors.map((user) => ({ spaceId: DEFAULT_SPACE_ID, userId: user.userId, role: 'editor' as const })));
  const pageId = (await createDoc(owner, { space: 'main', path: PATH, title: 'Seq', content: BODY })).docId;
  const cookies = await Promise.all(editors.map((user) => signIn(user)));

  /* An empty room unloads at once here, so going offline together rebuilds it, as in PR 1. */
  const server = await serveRealtime({ saveDebounceMs, saveMaxDebounceMs: 5 * saveDebounceMs, flushTimeoutMs, limits: { roomIdleMs: 0 } });
  const clients: TestClient[] = [];
  const online = [true, true];
  const markers = new Map<string, { author: string; op: number }>();
  const handedBack = new Set<string>();
  let lastReplace = -1;
  let next = 0;

  const saved = async () => (await readDoc(owner, PATH, 'main')).content;
  const open = async (index: number) => {
    const name = await server.realtime.join(editors[index], pageId);
    if (!name) throw new Error(`${editors[index].name} got no room`);
    return TestClient.open({ url: server.url, origin: server.origin, cookie: cookies[index] }, name, schemaOf);
  };

  /* What the stale editor sees as a diff against the saved page; here it is only counted. */
  async function handBack(index: number) {
    const latest = await saved();
    for (const marker of markersIn(clients[index].intended())) {
      if (!latest.includes(marker)) { handedBack.add(marker); }
    }
    if (stats) stats.rebuilt += 1;
    clients[index].destroy();
    clients[index] = await open(index);
  }

  async function refresh() {
    for (const index of [0, 1]) {
      const client = clients[index];
      if (client.state === 'denied' || client.state === 'revoked') throw new Error(`client ${index} refused: ${client.reasons}`);
      if (online[index] && client.state === 'stale') await handBack(index);
    }
  }

  async function settle() {
    await refresh();
    const realtime = server.realtime;
    const injections = () => realtime.injectionsOf(pageId);
    /* A client that has not heard yet that its room was rebuilt is not settled either. */
    const done = (client: TestClient, index: number) =>
      !online[index] ||
      (client.settled &&
        (client.state !== 'synced' || (client.name === realtime.roomName(pageId) && client.injected === injections())));
    await until(() => clients.every(done), 10_000, 'clients to settle').catch(
      (error: Error) => {
        const states = clients.map((client, index) => [online[index], client.state, client.reasons, client.provider.unsyncedChanges]);
        throw new Error(`${error.message}: ${JSON.stringify(states)}`);
      },
    );
    await refresh();
  }

  async function externalWrite(write: () => Promise<unknown>): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await server.realtime.externalWrite(pageId, write);
        return true;
      } catch (error) {
        if (!(error instanceof DocsError) || error.code !== 'version_conflict') throw error;
      }
    }
    return false;
  }

  try {
    clients.push(await open(0), await open(1));
    for (const [index, op] of ops.entries()) {
      await refresh();
      switch (op.kind) {
        case 'insert':
        case 'append': {
          const marker = `K${next++}Q`;
          const client = clients[op.who];
          if (op.kind === 'insert' || !client.appendToParagraph(op.at, ` ${marker}`)) {
            client.insertParagraph(op.at, `段落 ${marker}`);
          }
          markers.set(marker, { author: editors[op.who].name, op: index });
          if (op.wait && online[op.who]) await until(() => client.settled, 10_000, 'the edit to reach the room');
          break;
        }
        case 'save':
          await server.realtime.flush(pageId);
          break;
        case 'mcp': {
          const marker = `K${next++}Q`;
          const wrote = await externalWrite(async () => {
            const current = await readDoc(bot, PATH, 'main');
            return replaceDoc(bot, {
              space: 'main',
              path: PATH,
              content: `${current.content}\nAI 段落 ${marker}。\n`,
              expectedVersion: current.version,
              viaMcp: true,
            });
          });
          if (wrote) {
            markers.set(marker, { author: 'ai', op: index });
            if (stats) stats.mcpWrites += 1;
          }
          break;
        }
        case 'restore': {
          const restored = await externalWrite(async () => {
            /* Picked after the room saved: an autosave can fold the newest revision into the next one. */
            const versions = (await listRevisions(owner, PATH, 'main')).revisions.map((revision) => revision.version);
            const target = versions[Math.min(op.back, versions.length - 1)];
            const current = await readDoc(owner, PATH, 'main');
            if (current.version === target) return undefined;
            return restoreRevision(owner, { space: 'main', path: PATH, version: target, expectedVersion: current.version });
          });
          if (restored) lastReplace = index;
          if (stats && restored) stats.restores += 1;
          break;
        }
        case 'restart':
          await server.restart({ crash: op.crash });
          break;
        case 'offline':
          if (online[op.who]) clients[op.who].offline();
          online[op.who] = false;
          break;
        case 'online':
          if (!online[op.who]) await clients[op.who].online();
          online[op.who] = true;
          break;
        case 'settle':
          await settle();
          break;
      }
    }

    for (const index of [0, 1]) {
      if (!online[index]) await clients[index].online();
      online[index] = true;
    }
    await until(() => clients.every((client) => client.state !== 'connecting'), 10_000, 'clients to reconnect');
    await settle();
    await server.realtime.flush(pageId);

    const final = await saved();
    const revisions = (await db.select({ content: schema.revisions.content }).from(schema.revisions).where(eq(schema.revisions.documentId, pageId))).map(
      (row) => row.content,
    );
    const everSaved = [...revisions, final];

    for (const [marker, { author, op }] of markers) {
      const kept = everSaved.some((content) => content.includes(marker));
      expect(kept || handedBack.has(marker), `${marker} by ${author} was lost silently`).toBe(true);
      if (op > lastReplace && !handedBack.has(marker)) expect(final, `${marker} by ${author} is missing`).toContain(marker);
    }
    for (const content of everSaved) {
      for (const sentinel of SENTINELS) expect(count(content, sentinel), `${sentinel} in a revision`).toBe(1);
      expect(count(content, CARDS), 'the read only block in a revision').toBe(1);
      for (const marker of markersIn(content)) expect(count(content, marker), `${marker} duplicated`).toBe(1);
    }

    const opened = openBlockDocument(final, 'mdx');
    if (!opened.ok) throw new Error(opened.reason);
    for (const client of clients) {
      expect(client.state).toBe('synced');
      expect(client.announcedEarly, 'a client heard of a version before it arrived').toEqual([]);
      const why = `a client differs from the saved page (room conflict: ${server.realtime.conflictOf(pageId) ?? 'none'})`;
      expect(serializeBlockDocument(opened.document, client.doc()), why).toBe(final);
    }
    expect(server.realtime.conflictOf(pageId)).toBeUndefined();
    if (stats) {
      stats.runs += 1;
      stats.markers += markers.size;
      stats.handedBack += handedBack.size;
    }
    return { markers: markers.size, handedBack: handedBack.size, final };
  } finally {
    clients.forEach((client) => client.destroy());
    await server.stop();
  }
}

describe('realtime room under random sequences', () => {
  it('hands nothing back when everyone waits for their edits', async () => {
    const typing: Op[] = [0, 1, 0, 1, 0, 1].map((index, at) => ({ kind: at % 2 ? 'append' : 'insert', who: index, at, wait: true }));
    const result = await runSequence([
      ...typing,
      { kind: 'save' },
      { kind: 'mcp' },
      { kind: 'settle' },
      ...typing,
      { kind: 'restart', crash: false },
      { kind: 'settle' },
      ...typing,
    ]);
    expect(result.handedBack).toBe(0);
    expect(markersIn(result.final)).toHaveLength(result.markers);
  });

  it('hands unsaved typing back after a crash instead of merging it into the new room', async () => {
    const result = await runSequence([
      { kind: 'insert', who: 0, at: 1, wait: true },
      { kind: 'restart', crash: true },
      { kind: 'settle' },
      { kind: 'insert', who: 1, at: 1, wait: true },
    ], undefined, 5_000);
    expect(result.handedBack).toBe(1);
    expect(markersIn(result.final)).toEqual(['K1Q']);
  });

  it('hands offline typing back when the room was rebuilt meanwhile', async () => {
    const result = await runSequence([
      { kind: 'offline', who: 0 },
      { kind: 'insert', who: 0, at: 2, wait: false },
      { kind: 'offline', who: 1 },
      { kind: 'online', who: 1 },
      { kind: 'settle' },
    ]);
    expect(result.handedBack).toBe(1);
  });

  it('restores a revision that exists after the room saved', async () => {
    await runSequence([
      { kind: 'insert', who: 1, at: 0, wait: true },
      { kind: 'save' },
      { kind: 'insert', who: 1, at: 0, wait: true },
      { kind: 'restore', back: 0 },
      { kind: 'append', who: 0, at: 0, wait: false },
      { kind: 'online', who: 0 },
      { kind: 'mcp' },
      { kind: 'insert', who: 0, at: 0, wait: false },
    ]);
  });

  it('restores an older revision over typing that reached the room unconfirmed', async () => {
    await runSequence([
      { kind: 'append', who: 0, at: 0, wait: false },
      { kind: 'append', who: 0, at: 0, wait: false },
      { kind: 'insert', who: 0, at: 6, wait: true },
      { kind: 'restore', back: 1 },
    ]);
  });

  it('hands back typing done offline into a paragraph a restore removed', async () => {
    /* The restore only deletes; before the fix the reconnecting client looked as if it had seen it. */
    await runSequence([
      { kind: 'insert', who: 0, at: 0, wait: false },
      { kind: 'append', who: 0, at: 0, wait: true },
      { kind: 'offline', who: 0 },
      { kind: 'save' },
      { kind: 'restore', back: 1 },
      { kind: 'save' },
      { kind: 'append', who: 0, at: 0, wait: false },
    ]);
  });

  it.each([
    ['in time', undefined],
    ['after the restore gave up waiting', 15],
  ])('restores the original over typing the restore had to save first, saved %s', async (_when, flushTimeoutMs) => {
    /* A slow save used to finish after the restore and set the room back to the version it saved. */
    await runSequence(
      [
        { kind: 'settle' },
        { kind: 'append', who: 0, at: 1, wait: true },
        { kind: 'online', who: 1 },
        { kind: 'restore', back: 3 },
      ],
      undefined,
      200,
      flushTimeoutMs,
    );
  });

  it('keeps every word through random sequences', { timeout: 600_000 }, async () => {
    const stats: Stats = { runs: 0, markers: 0, handedBack: 0, rebuilt: 0, mcpWrites: 0, restores: 0 };
    await fc.assert(
      fc.asyncProperty(fc.array(opArbitrary, { minLength: 4, maxLength: 24 }), async (ops) => {
        await runSequence(ops, stats);
      }),
      {
        numRuns: Number(process.env.REALTIME_SEQUENCE_RUNS ?? 40),
        /* Replays a CI failure: set this to the seed in its report. */
        ...(process.env.REALTIME_SEQUENCE_SEED ? { seed: Number(process.env.REALTIME_SEQUENCE_SEED) } : {}),
      },
    );
    console.log(`realtime sequences: ${JSON.stringify(stats)}`);
  });
});
