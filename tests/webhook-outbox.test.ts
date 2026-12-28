import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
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

  afterEach(() => setWebhookTestTransportForTests(null));
  afterAll(async () => closeDb());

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
