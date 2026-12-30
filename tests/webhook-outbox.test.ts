import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { Webhook } from 'standardwebhooks';
import { closeDb, resetDbForTests, schema } from '@/lib/db';
import {
  deliverWebhook,
  processWebhookOutbox,
  setWebhookTestTransportForTests,
} from '@/lib/webhooks/dispatcher';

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
