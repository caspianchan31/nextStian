import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiKeyPrincipal, createUserPrincipal, type UserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { createDoc, listRevisions, readDoc, replaceDoc } from '@/lib/docs/service';
import { searchIndexedPages } from '@/lib/docs/source';
import { BLOCK_SAVE_EVENT } from '@/lib/editor/conversion';
import { blockSchema } from '@/lib/editor/schema';
import { PLATFORM_MIGRATIONS } from '@/lib/platform/contract';
import type { RealtimeOptions } from '@/lib/realtime/rooms';
import { updateSpaceMemberRole } from '@/lib/spaces/service';
import { TestClient, until } from './helpers/realtime-client';
import { serveRealtime, signIn, type RealtimeServer } from './helpers/realtime-server';

/* PR 3 of the realtime plan: the room saves through replaceDoc, one revision per room generation run. */

const person = (key: string, role: 'owner' | 'member' = 'member') =>
  createUserPrincipal({ id: `rs-${key}`, email: `rs-${key}@example.com`, name: key, role });

const owner = person('owner', 'owner');
const alice = person('alice');
const bob = person('bob');
const people = [owner, alice, bob];
const bot = createApiKeyPrincipal({
  keyId: 'rs-key',
  keyName: 'Room bot',
  userId: owner.userId,
  userRole: 'owner',
  scopes: ['read', 'write'],
  pathPrefixes: [],
});
const PATH = 'room.mdx';
const schemaOf = blockSchema();

let db: AppDb;
let cookies: Map<string, string>;
let server: RealtimeServer | undefined;
let clients: TestClient[] = [];
let pageId: string;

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
  pageId = (await createDoc(owner, { space: 'main', path: PATH, title: 'Room', content: '第一段。' })).docId;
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

/* Saves only when a test flushes, and nobody is dropped by a recheck the test did not ask for. */
async function start(options: RealtimeOptions = {}) {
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

const saved = async () => readDoc(owner, PATH, 'main');
const history = async () => (await listRevisions(owner, PATH, 'main')).revisions;
const blockSaves = () =>
  db
    .select({ actorId: schema.auditEvents.actorId, metadata: schema.auditEvents.metadata })
    .from(schema.auditEvents)
    .where(and(eq(schema.auditEvents.eventType, BLOCK_SAVE_EVENT), eq(schema.auditEvents.targetId, pageId)));
const heldUpdates = () =>
  db.select().from(schema.webhookOutbox).where(eq(schema.webhookOutbox.event, 'doc.updated'));

describe('room saves', () => {
  beforeEach(async () => {
    await db.insert(schema.webhooks).values({
      id: 'wh-room',
      spaceId: DEFAULT_SPACE_ID,
      name: 'hook',
      url: 'https://hooks.example.com/room',
      secret: 'room-secret',
      events: ['doc.updated'],
    });
  });

  it('folds two editors’ saves in one room into one revision under the last editor', async () => {
    const realtime = await start();
    const mine = await connect(alice);
    const theirs = await connect(bob);

    await type(mine, 'Alpha quokka.');
    await realtime.flush(pageId);
    expect((await history()).map((item) => [item.version, item.actor.name, item.participants])).toEqual([
      [2, 'alice', [alice.userId]],
      [1, 'owner', undefined],
    ]);

    await type(theirs, 'Beta wombat.');
    await type(mine, 'Gamma numbat.');
    await type(theirs, 'Delta dingo.');
    await realtime.flush(pageId);

    const page = await saved();
    expect(page.version).toBe(3);
    expect(page.content).toContain('Delta dingo.');
    expect((await history()).map((item) => [item.version, item.actor.name, item.participants])).toEqual([
      [3, 'bob', [alice.userId, bob.userId]],
      [1, 'owner', undefined],
    ]);

    /* Each saver keeps an audit event; the run's webhook event is one, held, as the last editor. */
    expect((await blockSaves()).map((event) => event.actorId).sort()).toEqual([alice.userId, bob.userId]);
    const held = await heldUpdates();
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ actorId: bob.userId, actorName: 'bob', data: { path: PATH, version: 3 } });
    expect(held[0].nextAttemptAt.getTime()).toBeGreaterThan(Date.now());

    const found = await searchIndexedPages(owner, 'wombat', [{ slug: 'main' }]);
    expect([...(found?.pages.values() ?? [])].map((hit) => [hit.path, hit.version])).toEqual([[PATH, 3]]);
  });

  it('starts a new revision after an outside write or in a new room generation', async () => {
    const realtime = await start({ limits: { roomIdleMs: 0 } });
    const mine = await connect(alice);
    const theirs = await connect(bob);
    await type(mine, 'Before the bot.');
    await realtime.flush(pageId);

    await realtime.externalWrite(pageId, async () =>
      replaceDoc(bot, {
        space: 'main',
        path: PATH,
        content: `${(await saved()).content}\nBot line.\n`,
        expectedVersion: (await saved()).version,
      }),
    );
    await until(() => theirs.injected === 1 && mine.injected === 1, 5_000, 'the bot write to reach both');
    await type(theirs, 'After the bot.');
    await realtime.flush(pageId);

    /* Everyone leaves, the room unloads, and the next one is a new generation. */
    clients.forEach((client) => client.destroy());
    clients = [];
    await until(() => !realtime.isLoaded(pageId), 5_000, 'the room to unload');
    await type(await connect(alice), 'New generation.');
    await realtime.flush(pageId);

    expect((await history()).map((item) => [item.version, item.actor.name, item.participants])).toEqual([
      [5, 'alice', [alice.userId]],
      [4, 'bob', [bob.userId]],
      [3, 'Room bot', undefined],
      [2, 'alice', [alice.userId]],
      [1, 'owner', undefined],
    ]);
    expect((await saved()).content).toContain('New generation.');
  });

  it('saves as someone still allowed when the last editor lost access', async () => {
    const realtime = await start();
    const mine = await connect(alice);
    await connect(bob);
    await type(mine, 'Typed before losing access.');
    await updateSpaceMemberRole(owner, 'main', alice.userId, 'viewer');
    await realtime.flush(pageId);

    expect((await saved()).content).toContain('Typed before losing access.');
    expect((await history())[0]).toMatchObject({ version: 2, actor: { id: bob.userId }, participants: [alice.userId] });
  });

  it('writes nothing while nobody left may edit, then saves when an editor comes in', async () => {
    const realtime = await start();
    const mine = await connect(alice);
    await type(mine, 'Nobody can save this yet.');
    await updateSpaceMemberRole(owner, 'main', alice.userId, 'viewer');
    await realtime.flush(pageId);

    expect(realtime.conflictOf(pageId)).toBe('no-editor');
    expect((await saved()).version).toBe(1);
    expect(await blockSaves()).toEqual([]);
    expect(await heldUpdates()).toEqual([]);

    await connect(bob);
    await until(() => realtime.conflictOf(pageId) === undefined, 5_000, 'the next editor to save');
    const page = await saved();
    expect(page.content).toContain('Nobody can save this yet.');
    expect((await history())[0]).toMatchObject({ version: 2, actor: { id: bob.userId }, participants: [alice.userId] });
  });
});

describe('room runs in replaceDoc', () => {
  const save = (principal: UserPrincipal, text: string, expectedVersion: number, runVersion?: number) =>
    replaceDoc(
      principal,
      { space: 'main', path: PATH, content: `---\ntitle: Room\n---\n\n${text}\n`, expectedVersion, autosave: true },
      { room: { participants: [principal.userId], runVersion } },
    );

  it('folds another author’s save only into the version its own run saved last', async () => {
    const first = await save(alice, 'one', 1);
    const folded = await save(bob, 'two', first.version, first.version);
    const separate = await save(alice, 'three', folded.version, first.version);
    expect((await history()).map((item) => [item.version, item.actor.name, item.participants])).toEqual([
      [separate.version, 'alice', [alice.userId]],
      [folded.version, 'bob', [alice.userId, bob.userId]],
      [1, 'owner', undefined],
    ]);
  });

  it('keeps a version a pending proposal is based on', async () => {
    const first = await save(alice, 'one', 1);
    await db.insert(schema.proposals).values({
      id: 'prop-room',
      spaceId: DEFAULT_SPACE_ID,
      documentId: pageId,
      path: PATH,
      title: 'Room',
      action: 'replace',
      baseVersion: first.version,
      proposedContent: 'x',
      summary: 'x',
      status: 'pending',
      authorName: 'bot',
    });
    await save(bob, 'two', first.version, first.version);
    expect((await history()).map((item) => item.version)).toEqual([3, 2, 1]);
  });
});

describe('participants migration', () => {
  it('is additive, listed in the platform contract, and defaults to no participants', async () => {
    expect(PLATFORM_MIGRATIONS).toContain('0025_revision_participants');
    const migration = readFileSync(path.join(process.cwd(), 'drizzle', '0025_revision_participants.sql'), 'utf8');
    expect(migration).not.toMatch(/\bDROP\b|\bTRUNCATE\b|DELETE FROM|^\s*UPDATE\b/im);
    const columns = await db.execute(
      sql`SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'revisions' AND column_name = 'participants'`,
    );
    expect((columns as unknown as { rows: unknown[] }).rows).toEqual([
      { data_type: 'jsonb', is_nullable: 'NO', column_default: "'[]'::jsonb" },
    ]);
    const [created] = await db.select().from(schema.revisions).where(eq(schema.revisions.documentId, pageId));
    expect(created.participants).toEqual([]);
  });

  it('upgrades an existing PGlite database and keeps its revisions', async () => {
    const pglite = new PGlite('memory://');
    const folder = path.join(process.cwd(), 'drizzle');
    const apply = async (tag: string) => {
      for (const statement of readFileSync(path.join(folder, `${tag}.sql`), 'utf8').split('--> statement-breakpoint')) {
        if (statement.trim()) await pglite.exec(statement);
      }
    };
    try {
      for (const tag of PLATFORM_MIGRATIONS.slice(0, PLATFORM_MIGRATIONS.indexOf('0025_revision_participants'))) {
        await apply(tag);
      }
      await pglite.exec(`
        INSERT INTO "spaces" ("id", "slug", "name", "description", "visibility", "version")
          VALUES ('space_old', 'old', 'Old', '', 'public', 1) ON CONFLICT DO NOTHING;
        INSERT INTO "documents" ("id", "space_id", "path", "title", "content", "content_hash", "version",
          "updated_by_type", "updated_by_name")
          VALUES ('d_old', 'space_old', 'old.mdx', 'Old', 'old', 'hash', 1, 'system', 'system');
        INSERT INTO "revisions" ("id", "space_id", "document_id", "path", "title", "content", "content_hash",
          "version", "action", "actor_type", "actor_name")
          VALUES ('d_old@1', 'space_old', 'd_old', 'old.mdx', 'Old', 'old', 'hash', 1, 'create', 'system', 'system');
      `);
      await apply('0025_revision_participants');
      await apply('0025_revision_participants');
      const rows = await pglite.query<{ id: string; participants: string[] }>(`SELECT "id", "participants" FROM "revisions"`);
      expect(rows.rows).toEqual([{ id: 'd_old@1', participants: [] }]);
    } finally {
      await pglite.close();
    }
  });
});
