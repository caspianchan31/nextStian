import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as authGet, POST as authPost } from '@/app/api/auth/[...all]/route';
import { GET as siteExportRoute } from '@/app/api/admin/audit/export/route';
import { POST as signInRoute } from '@/app/api/admin/session/route';
import { POST as setupRoute } from '@/app/api/auth/setup/route';
import { exportSpaceAudit } from '@/lib/audit/export';
import { auditEventLabel } from '@/lib/audit/labels';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { createUserPrincipal } from '@/lib/auth/types';
import { closeDb, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { CLIENT_ID, CLIENT_SECRET, createFakeOidcProvider, DISCOVERY_URL } from './helpers/fake-oidc-provider';

const APP = 'http://127.0.0.1:3000';
const SETUP_TOKEN = 'change-password-setup-token-20270101';
const OWNER = { email: 'owner@example.com', password: 'OwnerPassword123!', name: 'Site Owner' };
const NEW_PASSWORD = 'ChangedPassword456!';

let db: AppDb;

function request(path: string, options: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) {
  const headers = new Headers({ host: '127.0.0.1:3000', ...options.headers });
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json');
    headers.set('origin', APP);
  }
  return new Request(`${APP}${path}`, {
    method: options.body === undefined ? 'GET' : 'POST',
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

async function setupOwner() {
  const response = await setupRoute(request('/api/auth/setup', { body: { setupToken: SETUP_TOKEN, ...OWNER } }));
  expect(response.status).toBe(201);
  const { user } = (await response.json()) as { user: { id: string } };
  return { cookie: cookiesOf(response), userId: user.id };
}

const signIn = (email: string, password: string) =>
  signInRoute(request('/api/admin/session', { body: { email, password } }));

function changePassword(cookie: string, body: Record<string, unknown>) {
  return authPost(request('/api/auth/change-password', { cookie, body }));
}

async function signedInAs(cookie: string): Promise<string | null> {
  const response = await authGet(request('/api/auth/get-session', { cookie }));
  const data = (await response.json().catch(() => null)) as { user?: { id: string } } | null;
  return data?.user?.id ?? null;
}

const passwordEvents = async () =>
  (await db.select().from(schema.auditEvents)).filter((row) => row.eventType === 'auth.password_changed');

describe('changing your own password', () => {
  beforeEach(async () => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'change-password-test-secret-nextstian-20270101');
    vi.stubEnv('BETTER_AUTH_URL', APP);
    vi.stubEnv('NEXTSTIAN_SETUP_TOKEN', SETUP_TOKEN);
    vi.stubEnv('NEXTSTIAN_SKIP_STARTER_SEED', '1');
    vi.stubEnv('NEXTSTIAN_TRUST_PROXY', '');
    resetAuthCache();
    resetRateLimitsForTests();
    db = await resetDbForTests({ dataDir: 'memory://' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetAuthCache();
  });

  afterAll(async () => {
    await closeDb();
  });

  it('keeps this session, ends the others and records it at site level without the password', async () => {
    const owner = await setupOwner();
    const other = cookiesOf(await signIn(OWNER.email, OWNER.password));
    expect(await signedInAs(other)).toBe(owner.userId);

    // The caller cannot keep the other sessions alive.
    const changed = await changePassword(owner.cookie, {
      currentPassword: OWNER.password,
      newPassword: NEW_PASSWORD,
      revokeOtherSessions: false,
    });
    expect(changed.status).toBe(200);
    const kept = cookiesOf(changed);
    expect(kept).toMatch(/session_token=/);

    expect(await signedInAs(kept)).toBe(owner.userId);
    expect(await signedInAs(other)).toBeNull();
    expect(await db.select().from(schema.session)).toHaveLength(1);

    expect((await signIn(OWNER.email, OWNER.password)).status).toBe(401);
    expect((await signIn(OWNER.email, NEW_PASSWORD)).status).toBe(200);

    const events = await passwordEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      spaceId: null,
      actorId: owner.userId,
      targetType: 'user',
      targetId: owner.userId,
      metadata: { method: 'change_password', otherSessionsRevoked: true, ip: null },
    });
    expect(typeof events[0].metadata.sessionId).toBe('string');
    expect(JSON.stringify(events)).not.toContain(OWNER.password);
    expect(JSON.stringify(events)).not.toContain(NEW_PASSWORD);
    expect(auditEventLabel('auth.password_changed')).toBe('修改密码');

    const exported = await siteExportRoute(request('/api/admin/audit/export?format=json', { cookie: kept }));
    const { events: rows } = (await exported.json()) as { events: Array<{ eventType: string }> };
    expect(rows.some((row) => row.eventType === 'auth.password_changed')).toBe(true);
    const principal = createUserPrincipal({ id: owner.userId, email: OWNER.email, name: OWNER.name, role: 'owner' });
    const space = await exportSpaceAudit(principal, 'main');
    expect(space.events.some((event) => event.eventType === 'auth.password_changed')).toBe(false);
  });

  it('needs the current password and the same length rules as setup and invitations', async () => {
    const owner = await setupOwner();
    const wrong = await changePassword(owner.cookie, { currentPassword: 'NotMyPassword1!', newPassword: NEW_PASSWORD });
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as { code?: string }).code).toBe('INVALID_PASSWORD');

    const short = await changePassword(owner.cookie, { currentPassword: OWNER.password, newPassword: 'short7!' });
    expect(short.status).toBe(400);
    const long = await changePassword(owner.cookie, { currentPassword: OWNER.password, newPassword: 'x'.repeat(129) });
    expect(long.status).toBe(400);
    const nul = await changePassword(owner.cookie, { currentPassword: OWNER.password, newPassword: 'Password\u00001234' });
    expect(nul.status).toBe(400);

    expect((await signIn(OWNER.email, OWNER.password)).status).toBe(200);
    expect(await passwordEvents()).toHaveLength(0);
  });

  it('refuses a visitor', async () => {
    await setupOwner();
    const response = await changePassword('', { currentPassword: OWNER.password, newPassword: NEW_PASSWORD });
    expect(response.status).toBe(401);
  });

  it('limits wrong current passwords per account and forgets them after a success', async () => {
    const owner = await setupOwner();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await changePassword(owner.cookie, { currentPassword: `Wrong-${attempt}-pass`, newPassword: NEW_PASSWORD });
      expect(response.status).toBe(400);
    }
    const blocked = await changePassword(owner.cookie, { currentPassword: OWNER.password, newPassword: NEW_PASSWORD });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await signIn(OWNER.email, OWNER.password)).status).toBe(200);

    resetRateLimitsForTests();
    const first = await changePassword(owner.cookie, { currentPassword: 'Wrong-pass-1', newPassword: NEW_PASSWORD });
    expect(first.status).toBe(400);
    const ok = await changePassword(owner.cookie, { currentPassword: OWNER.password, newPassword: NEW_PASSWORD });
    expect(ok.status).toBe(200);
    const kept = cookiesOf(ok);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await changePassword(kept, { currentPassword: `Wrong-${attempt}-pass`, newPassword: OWNER.password });
      expect(response.status).toBe(400);
    }
  });

  it('tells an account without a local password that there is nothing to change', async () => {
    vi.stubEnv('NEXTSTIAN_OIDC_DISCOVERY_URL', DISCOVERY_URL);
    vi.stubEnv('NEXTSTIAN_OIDC_CLIENT_ID', CLIENT_ID);
    vi.stubEnv('NEXTSTIAN_OIDC_CLIENT_SECRET', CLIENT_SECRET);
    vi.stubEnv('NEXTSTIAN_OIDC_AUTO_PROVISION', '1');
    const idp = createFakeOidcProvider();
    vi.stubGlobal('fetch', idp.fetch);
    resetAuthCache();
    await setupOwner();

    const start = await authPost(
      request('/api/auth/sign-in/social', { body: { provider: 'oidc', callbackURL: '/docs/main/guide?x=1' } }),
    );
    expect(start.status).toBe(200);
    const { url } = (await start.json()) as { url: string };
    const { code, state } = idp.authorize(url, { sub: 'sub-ada', email: 'ada@example.com', name: 'Ada' });
    const callback = await authGet(
      request(`/api/auth/callback/oidc?${new URLSearchParams({ code, state })}`, { cookie: cookiesOf(start) }),
    );
    // Single sign-on brings the reader back to the page they started from.
    expect(callback.headers.get('location')).toBe('/docs/main/guide?x=1');
    const cookie = cookiesOf(callback);

    const response = await changePassword(cookie, { currentPassword: 'anything-at-all', newPassword: NEW_PASSWORD });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code?: string }).code).toBe('CREDENTIAL_ACCOUNT_NOT_FOUND');
    expect(await passwordEvents()).toHaveLength(0);
  });
});
