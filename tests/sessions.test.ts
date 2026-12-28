import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DELETE as revokeSessionRoute, GET as listSessionsRoute } from '@/app/api/admin/sessions/route';
import { GET as getSessionRoute, POST as signInRoute } from '@/app/api/admin/session/route';
import { POST as setupRoute } from '@/app/api/auth/setup/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { closeDb, resetDbForTests } from '@/lib/db';

const ENV_KEYS = ['BETTER_AUTH_SECRET', 'NEXTSTIAN_SETUP_TOKEN', 'NEXTSTIAN_SKIP_STARTER_SEED'] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

function makeRequest(
  urlPath: string,
  options: { method?: string; body?: unknown; cookie?: string } = {},
): Request {
  const headers = new Headers({ host: '127.0.0.1:3000' });
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  return new Request(`http://127.0.0.1:3000${urlPath}`, {
    method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

function extractCookieHeader(response: Response): string {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const values = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : response.headers.get('set-cookie')
      ? [response.headers.get('set-cookie')!]
      : [];
  return values.map((value) => value.split(';')[0]).join('; ');
}

async function createOwner() {
  const response = await setupRoute(
    makeRequest('/api/auth/setup', {
      method: 'POST',
      body: {
        setupToken: 'sessions-test-setup-token-20261228',
        email: 'sessions-owner@example.com',
        name: 'Sessions Owner',
        password: 'OwnerPassword123!',
      },
    }),
  );
  expect(response.status).toBe(201);
  return extractCookieHeader(response);
}

describe('v0.8 session device management', () => {
  beforeEach(async () => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.BETTER_AUTH_SECRET = 'sessions-test-secret-nextstian-v08-20261228';
    process.env.NEXTSTIAN_SETUP_TOKEN = 'sessions-test-setup-token-20261228';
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

  it('lists active sessions without leaking tokens and revokes another device', async () => {
    const firstCookie = await createOwner();
    const signInResponse = await signInRoute(
      makeRequest('/api/admin/session', {
        method: 'POST',
        body: { email: 'sessions-owner@example.com', password: 'OwnerPassword123!' },
      }),
    );
    expect(signInResponse.status).toBe(200);
    const secondCookie = extractCookieHeader(signInResponse);

    const listResponse = await listSessionsRoute(
      makeRequest('/api/admin/sessions', { cookie: secondCookie }),
    );
    expect(listResponse.status).toBe(200);
    const payload = await listResponse.json();
    expect(payload.sessions).toHaveLength(2);
    expect(payload.sessions.filter((item: { current: boolean }) => item.current)).toHaveLength(1);
    expect(payload.sessions.every((item: Record<string, unknown>) => !('token' in item))).toBe(true);

    const oldSession = payload.sessions.find((item: { current: boolean }) => !item.current);
    expect(oldSession?.id).toBeTruthy();
    const revokeResponse = await revokeSessionRoute(
      makeRequest('/api/admin/sessions', {
        method: 'DELETE',
        cookie: secondCookie,
        body: { sessionId: oldSession.id },
      }),
    );
    expect(revokeResponse.status).toBe(200);
    expect((await revokeResponse.json()).current).toBe(false);

    const afterRevoke = await listSessionsRoute(
      makeRequest('/api/admin/sessions', { cookie: secondCookie }),
    );
    expect((await afterRevoke.json()).sessions).toHaveLength(1);

    const revokedOldSession = await getSessionRoute(
      makeRequest('/api/admin/session', { cookie: firstCookie }),
    );
    expect(revokedOldSession.status).toBe(200);
    expect((await revokedOldSession.json()).signedIn).toBe(false);
  });

  it('revokes the current device and clears its session cookie', async () => {
    const cookie = await createOwner();
    const listed = await listSessionsRoute(makeRequest('/api/admin/sessions', { cookie }));
    const [current] = (await listed.json()).sessions;
    const revokeResponse = await revokeSessionRoute(
      makeRequest('/api/admin/sessions', {
        method: 'DELETE',
        cookie,
        body: { sessionId: current.id },
      }),
    );
    expect(revokeResponse.status).toBe(200);
    expect((await revokeResponse.json()).current).toBe(true);
    expect(revokeResponse.headers.get('set-cookie')).toContain('better-auth.session_token=');

    const session = await getSessionRoute(makeRequest('/api/admin/session', { cookie }));
    expect((await session.json()).signedIn).toBe(false);
  });
});
