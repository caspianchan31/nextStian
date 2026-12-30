import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Webhook } from 'standardwebhooks';
import { createUserPrincipal } from '@/lib/auth/types';
import { closeDb, resetDbForTests, schema } from '@/lib/db';
import { createDoc } from '@/lib/docs/service';
import {
  deliverWebhook,
  enqueueWebhookEventsTx,
  processWebhookOutbox,
  setWebhookTestTransportForTests,
  startWebhookOutboxWorker,
  type SpaceWebhookEventPayload,
  type WebhookTransportRequest,
} from '@/lib/webhooks/dispatcher';

const owner = createUserPrincipal({ id: 'u_owner', email: 'owner@example.com', name: 'Owner', role: 'owner' });
const queuedPayload: SpaceWebhookEventPayload = {
  spaceId: 'space_main',
  spaceSlug: 'main',
  event: 'doc.created',
  actor: owner.actor,
  data: { path: 'queued.mdx' },
};

async function insertOwnerAndHook(db: Awaited<ReturnType<typeof resetDbForTests>>) {
  await db.insert(schema.user).values({
    id: owner.userId,
    name: 'Owner',
    email: 'owner@example.com',
    emailVerified: true,
    role: 'owner',
  });
  await db.insert(schema.webhooks).values({
    id: 'wh_queue',
    spaceId: 'space_main',
    name: 'Queue',
    url: 'https://example.com/hooks',
    secret: 'outbox-secret-123456',
    events: ['doc.created'],
  });
}

const createPage = () =>
  createDoc(owner, { space: 'main', path: 'queued.mdx', title: 'Queued', content: 'Body.' });

function recordDeliveries(): WebhookTransportRequest[] {
  const sent: WebhookTransportRequest[] = [];
  setWebhookTestTransportForTests(async (request) => {
    sent.push(request);
    return { statusCode: 204, ok: true, error: null };
  });
  return sent;
}

describe('durable webhook outbox', () => {
  beforeEach(async () => {
    await resetDbForTests({ dataDir: 'memory://' });
    setWebhookTestTransportForTests(async () => ({ statusCode: 503, ok: false, error: 'temporary failure' }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setWebhookTestTransportForTests(null);
  });
  afterAll(async () => closeDb());

  it('keeps an event queued by a write across a restart during its first attempt', async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'nextstian-outbox-'));
    try {
      let db = await resetDbForTests({ dataDir });
      await insertOwnerAndHook(db);
      const attempted: string[] = [];
      setWebhookTestTransportForTests((request) => {
        attempted.push(request.body);
        return new Promise(() => {});
      });
      await createPage();
      await vi.waitFor(() => expect(attempted).toHaveLength(1), { timeout: 5_000 });

      await closeDb();
      db = await resetDbForTests({ dataDir });
      const [queued] = await db.select().from(schema.webhookOutbox);
      expect(queued).toMatchObject({ event: 'doc.created', attempts: 0, completedAt: null });

      const sent = recordDeliveries();
      const result = await processWebhookOutbox({ now: new Date(Date.now() + 60_000) });
      expect(result).toMatchObject({ claimed: 1, delivered: 1 });
      const before = JSON.parse(attempted[0]);
      const after = JSON.parse(sent[0].body);
      expect(after).toMatchObject({ id: before.id, occurredAt: before.occurredAt, data: before.data });
      expect(await db.select().from(schema.webhookOutbox)).toEqual([]);
    } finally {
      await closeDb();
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it('queues events in the same transaction as the write', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await insertOwnerAndHook(db);
    await expect(
      db.transaction(async (tx) => {
        await enqueueWebhookEventsTx(tx, [queuedPayload]);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await db.select().from(schema.webhookOutbox)).toEqual([]);

    await db.execute(sql`ALTER TABLE webhook_outbox ADD CONSTRAINT reject_all CHECK (false)`);
    try {
      await expect(createPage()).rejects.toThrow();
      expect(await db.select().from(schema.documents).where(eq(schema.documents.path, 'queued.mdx'))).toEqual([]);
    } finally {
      await db.execute(sql`ALTER TABLE webhook_outbox DROP CONSTRAINT reject_all`);
    }
  });

  it('delivers queued events with the built-in worker', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await insertOwnerAndHook(db);
    await db.transaction((tx) => enqueueWebhookEventsTx(tx, [queuedPayload]));
    const sent = recordDeliveries();
    const stop = startWebhookOutboxWorker(20);
    try {
      await vi.waitFor(async () => expect(await db.select().from(schema.webhookOutbox)).toEqual([]), {
        timeout: 5_000,
      });
      expect(sent).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it('keeps a write whose webhook data would be cut in the middle of a surrogate pair', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await insertOwnerAndHook(db);
    const sent = recordDeliveries();

    await createDoc(owner, { space: 'main', path: 'queued.mdx', title: `${'a'.repeat(511)}😀`, content: 'Body.' });

    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 5_000 });
    expect(JSON.parse(sent[0].body).data.title).toBe('a'.repeat(511));
  });

  it('closes leftover rows older than a day without delivering or notifying', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await insertOwnerAndHook(db);
    const row = (id: string, ageHours: number, attempts: number) => {
      const createdAt = new Date(Date.now() - ageHours * 3_600_000);
      return {
        id,
        webhookId: 'wh_queue',
        spaceId: 'space_main',
        spaceSlug: 'main',
        event: 'doc.created',
        actorType: 'system' as const,
        actorName: 'system',
        data: {},
        attempts,
        nextAttemptAt: createdAt,
        createdAt,
      };
    };
    await db.insert(schema.webhookOutbox).values([row('msg_old', 25, 1), row('msg_last', 72, 4), row('msg_recent', 23, 1)]);
    const sent = recordDeliveries();

    expect(await processWebhookOutbox()).toEqual({ claimed: 1, delivered: 1, retried: 0, deadLettered: 0 });

    expect(sent.map((request) => JSON.parse(request.body).id)).toEqual(['msg_recent']);
    const rows = await db.select().from(schema.webhookOutbox);
    for (const id of ['msg_old', 'msg_last']) {
      const closed = rows.find((entry) => entry.id === id);
      expect(closed?.completedAt).toBeTruthy();
      expect(closed?.lastError).toBe('Expired: not delivered within 24 hours');
    }
    expect(await db.select().from(schema.notifications)).toEqual([]);
  });

  it('records a signing failure on the first due row and still processes the next one', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    for (const id of ['wh_head', 'wh_next']) {
      // Looks like base64 to the server's validation, but the library cannot decode it.
      const hook = {
        url: 'https://example.com/hooks',
        secret: 'whsec_abcdefghijklmnopqrstuvwxyz==',
        spaceId: 'space_main',
      };
      await db.insert(schema.webhooks).values({ ...hook, id, name: id, events: ['doc.updated'] });
      await deliverWebhook({
        ...hook,
        webhookId: id,
        spaceSlug: 'main',
        event: 'doc.updated',
        actor: { type: 'system', id: null, name: 'system' },
        data: { title: id },
      });
    }
    expect(await db.select().from(schema.webhookOutbox)).toHaveLength(2);

    setWebhookTestTransportForTests(async () => ({ statusCode: 204, ok: true, error: null }));
    vi.spyOn(Webhook.prototype, 'sign').mockImplementationOnce(() => {
      throw new Error('cannot sign');
    });
    const result = await processWebhookOutbox({ now: new Date(Date.now() + 60_000) });
    expect(result).toEqual({ claimed: 2, delivered: 1, retried: 1, deadLettered: 0 });

    const rows = await db.select().from(schema.webhookOutbox);
    expect(rows.find((row) => row.completedAt === null)).toMatchObject({ attempts: 2, lastError: 'cannot sign' });
    const failures = (await db.select().from(schema.webhookDeliveries)).filter((row) => row.error === 'cannot sign');
    expect(failures).toHaveLength(1);
  });

  it('persists a failed delivery and retries it through the worker', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await db.insert(schema.webhooks).values({
      id: 'wh_outbox',
      spaceId: 'space_main',
      name: 'Outbox',
      url: 'https://example.com/hooks',
      secret: 'outbox-secret-123456',
      events: ['doc.updated'],
    });

    await deliverWebhook({
      webhookId: 'wh_outbox',
      spaceId: 'space_main',
      spaceSlug: 'main',
      url: 'https://example.com/hooks',
      secret: 'outbox-secret-123456',
      event: 'doc.updated',
      actor: { type: 'system', id: null, name: 'system' },
      data: { title: 'Retry me' },
    });

    const [queued] = await db.select().from(schema.webhookOutbox).where(eq(schema.webhookOutbox.webhookId, 'wh_outbox'));
    expect(queued?.attempts).toBe(1);
    expect(queued?.completedAt).toBeNull();

    setWebhookTestTransportForTests(async () => ({ statusCode: 204, ok: true, error: null }));
    const result = await processWebhookOutbox({ now: new Date(Date.now() + 60_000) });
    expect(result.delivered).toBe(1);
    const [processed] = await db.select().from(schema.webhookOutbox).where(eq(schema.webhookOutbox.id, queued!.id));
    expect(processed?.completedAt).toBeTruthy();
  });
});
