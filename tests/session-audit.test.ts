import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as authGet, POST as authPost } from '@/app/api/auth/[...all]/route';
import { GET as siteExportRoute } from '@/app/api/admin/audit/export/route';
import { POST as createInvitationRoute } from '@/app/api/admin/invitations/route';
import { DELETE as signOutRoute, POST as signInRoute } from '@/app/api/admin/session/route';
import { DELETE as revokeSessionRoute, GET as listSessionsRoute } from '@/app/api/admin/sessions/route';
import { POST as inviteRoute } from '@/app/api/auth/invite/route';
import { POST as setupRoute } from '@/app/api/auth/setup/route';
import { exportSpaceAudit } from '@/lib/audit/export';
import { purgeAuditEvents } from '@/lib/audit/retention';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { createUserPrincipal, isValidWebhookEvent } from '@/lib/auth/types';
import { closeDb, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { createFakeOidcProvider, CLIENT_ID, CLIENT_SECRET, DISCOVERY_URL, type FakeOidcProvider } from './helpers/fake-oidc-provider';

const failAudit = vi.hoisted(() => ({ on: false }));

vi.mock('@/lib/audit/service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/audit/service')>();
  return {
    ...actual,
    recordAuditEventSafe: async (...args: Parameters<typeof actual.recordAuditEventSafe>) => {
      if (failAudit.on) throw new Error('audit store unavailable');
      return actual.recordAuditEventSafe(...args);
    },
  };
});

const APP = 'http://127.0.0.1:3000';
const SETUP_TOKEN = 'session-audit-setup-token-20270101';
const OWNER = { email: 'owner@example.com', password: 'OwnerPassword123!', name: 'Site Owner' };
const BASE_ENV = {
  BETTER_AUTH_SECRET: 'session-audit-test-secret-nextstian-20270101',
  BETTER_AUTH_URL: APP,
  NEXTSTIAN_SETUP_TOKEN: SETUP_TOKEN,
  NEXTSTIAN_SKIP_STARTER_SEED: '1',
};

let db: AppDb;

function request(path: string, options: { method?: string; body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) {
  const headers = new Headers({ host: '127.0.0.1:3000', ...options.headers });
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json');
    headers.set('origin', APP);
  }
  return new Request(`${APP}${path}`, {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

function cookiesOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .filter((value) => !/max-age=0/i.test(value))
    .map((value) => value.split(';')[0])
    .join('; ');
}

async function sessionEvents() {
  const rows = await db.select().from(schema.auditEvents);
  return rows
    .filter((row) => row.eventType.startsWith('auth.'))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((row) => ({ eventType: row.eventType, spaceId: row.spaceId, actorId: row.actorId, metadata: row.metadata }));
}

async function setupOwner(headers: Record<string, string> = {}) {
  const response = await setupRoute(
    request('/api/auth/setup', { body: { setupToken: SETUP_TOKEN, ...OWNER }, headers }),
  );
  expect(response.status).toBe(201);
  const { user } = (await response.json()) as { user: { id: string } };
  return { cookie: cookiesOf(response), userId: user.id };
}

async function signIn(email: string, password: string, headers: Record<string, string> = {}) {
  return signInRoute(request('/api/admin/session', { body: { email, password }, headers }));
}

async function inviteAdmin(ownerCookie: string) {
  const invite = await createInvitationRoute(
    request('/api/admin/invitations', { cookie: ownerCookie, body: { email: 'admin@example.com', role: 'admin' } }),
  );
  expect(invite.status).toBe(200);
  const { token } = (await invite.json()) as { token: string };
  const accepted = await inviteRoute(
    request('/api/auth/invite', {
      body: { action: 'accept', token, email: 'admin@example.com', name: 'Site Admin', password: 'AdminPassword123!' },
    }),
  );
  expect(accepted.status).toBe(201);
  return cookiesOf(accepted);
}

async function exportSite(cookie: string) {
  return siteExportRoute(request('/api/admin/audit/export?format=json', { cookie }));
}

describe('sign-in and sign-out audit records', () => {
  beforeEach(async () => {
    for (const [key, value] of Object.entries(BASE_ENV)) vi.stubEnv(key, value);
    vi.stubEnv('NEXTSTIAN_TRUST_PROXY', '');
    failAudit.on = false;
    resetAuthCache();
    resetRateLimitsForTests();
    db = await resetDbForTests({ dataDir: 'memory://' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetAuthCache();
  });

  afterAll(async () => {
    await closeDb();
  });

  it('records email sign-ins at site level, including the one that first-run setup opens', async () => {
    const owner = await setupOwner();
    expect((await signIn(OWNER.email, OWNER.password)).status).toBe(200);

    const events = await sessionEvents();
    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event).toMatchObject({
        eventType: 'auth.signed_in',
        spaceId: null,
        actorId: owner.userId,
        metadata: { method: 'email', ip: null },
      });
      expect(typeof event.metadata.sessionId).toBe('string');
    }
  });

  it('ignores forwarded headers unless the operator trusts the proxy', async () => {
    await setupOwner({ 'x-forwarded-for': '203.0.113.7', 'x-real-ip': '203.0.113.8' });
    expect((await sessionEvents())[0].metadata.ip).toBeNull();

    vi.stubEnv('NEXTSTIAN_TRUST_PROXY', '1');
    resetAuthCache();
    await signIn(OWNER.email, OWNER.password, { 'x-forwarded-for': '198.51.100.66, 192.0.2.10' });
    const events = await sessionEvents();
    expect(events[1].metadata.ip).toBe('192.0.2.10');
    expect(JSON.stringify(events)).not.toContain('198.51.100.66');
  });

  it('does not record failed sign-ins', async () => {
    await setupOwner();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await signIn(OWNER.email, 'WrongPassword123!')).status).toBe(401);
    expect((await signIn('nobody@example.com', OWNER.password)).status).toBe(401);
    expect(await sessionEvents()).toHaveLength(1);
  });

  it('records sign-out and revoking another device', async () => {
    const owner = await setupOwner();
    const second = cookiesOf(await signIn(OWNER.email, OWNER.password));

    const list = await listSessionsRoute(request('/api/admin/sessions', { cookie: second }));
    const { sessions } = (await list.json()) as { sessions: Array<{ id: string; current: boolean }> };
    const other = sessions.find((session) => !session.current)!;
    const revoked = await revokeSessionRoute(
      request('/api/admin/sessions', { method: 'DELETE', cookie: second, body: { sessionId: other.id } }),
    );
    expect(revoked.status).toBe(200);
    expect((await signOutRoute(request('/api/admin/session', { method: 'DELETE', cookie: second }))).status).toBe(200);

    const events = await sessionEvents();
    expect(events.map((event) => [event.eventType, event.metadata.method])).toEqual([
      ['auth.signed_in', 'email'],
      ['auth.signed_in', 'email'],
      ['auth.signed_out', 'revoked'],
      ['auth.signed_out', 'sign_out'],
    ]);
    expect(events[2].metadata.sessionId).toBe(other.id);
    expect(events[3].actorId).toBe(owner.userId);
    expect(events[3].metadata.sessionId).toBe(events[1].metadata.sessionId);
  });

  it('records a password change on its own, not as a sign-in or sign-out', async () => {
    const owner = await setupOwner();
    cookiesOf(await signIn(OWNER.email, OWNER.password));
    const before = await sessionEvents();

    const changed = await authPost(
      request('/api/auth/change-password', {
        cookie: owner.cookie,
        body: { currentPassword: OWNER.password, newPassword: 'ChangedPassword123!', revokeOtherSessions: true },
      }),
    );
    expect(changed.status).toBe(200);
    expect(await db.select().from(schema.session)).toHaveLength(1);
    const after = await sessionEvents();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length).map((event) => event.eventType)).toEqual(['auth.password_changed']);
  });

  it('lets the sign-in and sign-out succeed when the audit write fails', async () => {
    const owner = await setupOwner();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failAudit.on = true;
    const signedIn = await signIn(OWNER.email, OWNER.password);
    expect(signedIn.status).toBe(200);
    expect((await signOutRoute(request('/api/admin/session', { method: 'DELETE', cookie: cookiesOf(signedIn) }))).status).toBe(200);
    expect((await signOutRoute(request('/api/admin/session', { method: 'DELETE', cookie: owner.cookie }))).status).toBe(200);
    expect(await sessionEvents()).toHaveLength(1);
  });

  it('exports the records with their IP to the site owner only', async () => {
    vi.stubEnv('NEXTSTIAN_TRUST_PROXY', '1');
    const owner = await setupOwner({ 'x-forwarded-for': '192.0.2.44' });
    const adminCookie = await inviteAdmin(owner.cookie);

    const ownerExport = await exportSite(owner.cookie);
    expect(ownerExport.status).toBe(200);
    const { events } = (await ownerExport.json()) as { events: Array<{ eventType: string; metadata: Record<string, unknown> }> };
    const signIns = events.filter((event) => event.eventType === 'auth.signed_in');
    expect(signIns).toHaveLength(2);
    expect(signIns.map((event) => event.metadata.ip)).toContain('192.0.2.44');

    expect((await exportSite(adminCookie)).status).toBe(403);

    const principal = createUserPrincipal({ id: owner.userId, email: OWNER.email, name: OWNER.name, role: 'owner' });
    const space = await exportSpaceAudit(principal, 'main');
    expect(space.events.some((event) => event.eventType.startsWith('auth.'))).toBe(false);
  });

  it('is covered by audit retention and is never a webhook event', async () => {
    vi.stubEnv('NEXTSTIAN_AUDIT_RETENTION_DAYS', '30');
    await setupOwner();
    expect(isValidWebhookEvent('auth.signed_in')).toBe(false);
    expect(isValidWebhookEvent('auth.signed_out')).toBe(false);
    await purgeAuditEvents(new Date(Date.now() + 31 * 86_400_000));
    expect(await sessionEvents()).toHaveLength(0);
  });

  describe('OIDC', () => {
    let idp: FakeOidcProvider;

    beforeEach(async () => {
      vi.stubEnv('NEXTSTIAN_OIDC_DISCOVERY_URL', DISCOVERY_URL);
      vi.stubEnv('NEXTSTIAN_OIDC_CLIENT_ID', CLIENT_ID);
      vi.stubEnv('NEXTSTIAN_OIDC_CLIENT_SECRET', CLIENT_SECRET);
      vi.stubEnv('NEXTSTIAN_OIDC_AUTO_PROVISION', '1');
      idp = createFakeOidcProvider();
      vi.stubGlobal('fetch', idp.fetch);
      resetAuthCache();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    async function oidcLogin(forgeState = false) {
      const start = await authPost(request('/api/auth/sign-in/social', { body: { provider: 'oidc', callbackURL: '/' } }));
      expect(start.status).toBe(200);
      const { url } = (await start.json()) as { url: string };
      const { code, state } = idp.authorize(url, { sub: 'sub-ada', email: 'ada@example.com', name: 'Ada' });
      const query = new URLSearchParams({ code, state: forgeState ? 'forged-state' : state });
      return authGet(request(`/api/auth/callback/oidc?${query}`, { cookie: cookiesOf(start) }));
    }

    it('records an OIDC sign-in and skips a rejected callback', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await oidcLogin(true);
      expect(await sessionEvents()).toHaveLength(0);

      const response = await oidcLogin();
      expect(cookiesOf(response)).toMatch(/session_token=/);
      const events = await sessionEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        eventType: 'auth.signed_in',
        spaceId: null,
        metadata: { method: 'oidc', provider: 'oidc', ip: null },
      });
    });
  });
});
