import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as authGet, POST as authPost } from '@/app/api/auth/[...all]/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { closeDb, resetDbForTests, schema, type AppDb } from '@/lib/db';
import {
  CLIENT_ID,
  CLIENT_SECRET,
  createFakeOidcProvider,
  DISCOVERY_URL,
  type FakeOidcProvider,
} from './helpers/fake-oidc-provider';

const APP = 'http://127.0.0.1:3000';
const NAVIGATION = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };

let db: AppDb;
let idp: FakeOidcProvider;

function request(path: string, headers: Record<string, string> = {}, body?: unknown) {
  return new Request(`${APP}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      host: '127.0.0.1:3000',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe('cross-site return from the identity provider', () => {
  beforeEach(async () => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'oidc-cross-site-test-secret-nextstian-20261230');
    vi.stubEnv('BETTER_AUTH_URL', APP);
    vi.stubEnv('NEXTSTIAN_SKIP_STARTER_SEED', '1');
    vi.stubEnv('NEXTSTIAN_OIDC_DISCOVERY_URL', DISCOVERY_URL);
    vi.stubEnv('NEXTSTIAN_OIDC_CLIENT_ID', CLIENT_ID);
    vi.stubEnv('NEXTSTIAN_OIDC_CLIENT_SECRET', CLIENT_SECRET);
    vi.stubEnv('NEXTSTIAN_OIDC_AUTO_PROVISION', '1');
    idp = createFakeOidcProvider();
    vi.stubGlobal('fetch', idp.fetch);
    resetAuthCache();
    resetRateLimitsForTests();
    db = await resetDbForTests({ dataDir: 'memory://' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetAuthCache();
  });

  afterAll(async () => {
    await closeDb();
  });

  it('completes a login when the browser marks the callback navigation as cross-site', async () => {
    const started = await authPost(
      request('/api/auth/sign-in/social', { origin: APP }, { provider: 'oidc', callbackURL: '/' }),
    );
    const { url } = (await started.json()) as { url: string };
    const { code, state } = idp.authorize(url, { sub: 'sub-1', email: 'member@example.com', name: 'Member' });
    const cookie = started.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');

    const response = await authGet(
      request(`/api/auth/callback/oidc?${new URLSearchParams({ code, state })}`, { ...NAVIGATION, cookie }),
    );

    expect(response.status).toBe(302);
    expect(await db.select().from(schema.session)).toHaveLength(1);
  });

  it.each([
    ['a scripted request', '/api/auth/callback/oidc?code=c&state=s', { ...NAVIGATION, 'sec-fetch-mode': 'cors' }],
    ['a framed navigation', '/api/auth/callback/oidc?code=c&state=s', { ...NAVIGATION, 'sec-fetch-dest': 'iframe' }],
    ['another auth path', '/api/auth/get-session', NAVIGATION],
    ['a foreign host', '/api/auth/callback/oidc?code=c&state=s', { ...NAVIGATION, host: 'evil.example.com' }],
  ])('still rejects %s', async (_label, path, headers) => {
    expect((await authGet(request(path, headers))).status).toBe(403);
  });

  it('still rejects a cross-site POST to the callback', async () => {
    const response = await authPost(request('/api/auth/callback/oidc', NAVIGATION, { code: 'c', state: 's' }));

    expect(response.status).toBe(403);
  });
});
