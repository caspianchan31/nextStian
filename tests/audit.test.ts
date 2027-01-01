import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { POST as setupRoute } from '@/app/api/auth/setup/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { createUserPrincipal } from '@/lib/auth/types';
import { closeDb, getDb, resetDbForTests, schema } from '@/lib/db';
import { describeAuditChanges } from '@/lib/audit/labels';
import { listAuditEvents, recordAuditEvent } from '@/lib/audit/service';
import { updateSpace } from '@/lib/spaces/service';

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
  });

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

  it('finds events by their label, type and target name, and names the people they mention', async () => {
    const setup = await setupRoute(request({
      setupToken: 'audit-test-setup-token-20261228',
      email: 'audit-owner@example.com',
      name: 'Audit Owner',
      password: 'OwnerPassword123!',
    }));
    const user = await setup.json() as { user: { id: string; email: string; name: string } };
    const principal = createUserPrincipal({ ...user.user, role: 'owner' });
    const db = await getDb();
    const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.slug, 'main')).limit(1);
    await db.insert(schema.user).values({ id: 'usr_mei', name: '林美', email: 'mei@example.com', emailVerified: true, role: 'member' });
    const actor = { spaceId: space!.id, actorType: 'user' as const, actorId: principal.userId, actorName: principal.name };
    await recordAuditEvent(db, { ...actor, eventType: 'member.removed', targetType: 'user', targetId: 'usr_mei', metadata: { role: 'editor' } });
    await recordAuditEvent(db, {
      ...actor,
      eventType: 'page.access_changed',
      targetType: 'document',
      targetId: 'doc_gone',
      metadata: {
        title: '旧页面',
        accessMode: { from: 'inherit', to: 'restricted' },
        added: [{ subjectType: 'user', subjectId: 'usr_mei', role: 'viewer', expiresAt: null }],
      },
    });

    const byLabel = await listAuditEvents(principal, 'main', { q: '移除' });
    expect(byLabel.events.map((event) => event.eventType)).toEqual(['member.removed']);
    const byTarget = await listAuditEvents(principal, 'main', { q: '林美' });
    expect(byTarget.events.map((event) => event.eventType)).toEqual(['member.removed']);
    const byType = await listAuditEvents(principal, 'main', { eventType: 'page.access_changed' });
    expect(byType.events).toHaveLength(1);
    expect(byType.names).toMatchObject({ usr_mei: '林美', doc_gone: '旧页面' });

    const name = (id: string) => byType.names[id] ?? id;
    expect(describeAuditChanges('page.access_changed', byType.events[0]!.metadata, name)).toEqual([
      '可见范围：跟随空间 → 仅限指定成员',
      '添加 林美（只读）',
    ]);
    expect(describeAuditChanges('member.role_changed', { from: 'viewer', to: 'editor' }, name)).toEqual(['角色：只读 → 编辑者']);
  });

  it('keeps the before and after values of a space settings change', async () => {
    const setup = await setupRoute(request({
      setupToken: 'audit-test-setup-token-20261228',
      email: 'audit-owner@example.com',
      name: 'Audit Owner',
      password: 'OwnerPassword123!',
    }));
    const user = await setup.json() as { user: { id: string; email: string; name: string } };
    const principal = createUserPrincipal({ ...user.user, role: 'owner' });
    await updateSpace(principal, 'main', { allowMcpWrite: false });
    const { events, names } = await listAuditEvents(principal, 'main', { eventType: 'space.updated' });
    expect(events[0]?.metadata).toMatchObject({
      allowMcpWrite: false,
      name: false,
      changes: { allowMcpWrite: { from: true, to: false }, name: null },
    });
    expect(describeAuditChanges('space.updated', events[0]!.metadata, (id) => names[id] ?? id)).toEqual(['MCP 写入：允许 → 禁止']);
    expect(
      describeAuditChanges('space.updated', { name: true, description: false, allowMcpWrite: false, blockEditor: null }, (id) => id),
    ).toEqual(['修改了名称', 'MCP 写入：禁止']);
  });
});

