import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { POST as setupRoute } from '@/app/api/auth/setup/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { createUserPrincipal } from '@/lib/auth/types';
import { closeDb, getDb, resetDbForTests, schema } from '@/lib/db';
import { listAuditEvents, recordAuditEvent } from '@/lib/audit/service';

const ENV_KEYS = ['BETTER_AUTH_SECRET', 'NEXTSTIAN_SETUP_TOKEN', 'NEXTSTIAN_SKIP_STARTER_SEED'] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

function request(body: unknown): Request {
  return new Request('http://127.0.0.1:3000/api/auth/setup', {
    method: 'POST',
    headers: { host: '127.0.0.1:3000', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('v0.7 structured audit events', () => {
  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.BETTER_AUTH_SECRET = 'audit-test-secret-nextstian-v07-20261228';
    process.env.NEXTSTIAN_SETUP_TOKEN = 'audit-test-setup-token-20261228';
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    resetAuthCache();
    resetRateLimitsForTests();
    await resetDbForTests({ dataDir: 'memory://' });
  }, 20_000);

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  afterAll(async () => {
    await closeDb();
  });

  it('records searchable events and returns a cursor for the next page', async () => {
    const setup = await setupRoute(request({
      setupToken: 'audit-test-setup-token-20261228',
      email: 'audit-owner@example.com',
      name: 'Audit Owner',
      password: 'OwnerPassword123!',
    }));
    expect(setup.status).toBe(201);
    const user = await setup.json() as { user: { id: string; email: string; name: string } };
    const principal = createUserPrincipal({ ...user.user, role: 'owner' });
    const db = await getDb();
    const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.slug, 'main')).limit(1);
    expect(space?.id).toBeTruthy();

    await recordAuditEvent(db, {
      spaceId: space!.id,
      actorType: 'user',
      actorId: principal.userId,
      actorName: principal.name,
      eventType: 'page.created',
      targetType: 'document',
      targetId: 'doc_a',
      metadata: { title: 'A' },
    });
    await recordAuditEvent(db, {
      spaceId: space!.id,
      actorType: 'user',
      actorId: principal.userId,
      actorName: principal.name,
      eventType: 'page.updated',
      targetType: 'document',
      targetId: 'doc_b',
      metadata: { title: 'B' },
    });

    const first = await listAuditEvents(principal, 'main', { q: 'page', limit: 1 });
    expect(first.events).toHaveLength(1);
    expect(first.events[0]?.eventType).toMatch(/^page\./);
    expect(first.nextBefore).toBeTruthy();
    const second = await listAuditEvents(principal, 'main', { q: 'page', before: first.nextBefore!, limit: 1 });
    expect(second.events).toHaveLength(1);
    expect(second.nextBefore).toBeNull();
  });
});

