import { generateKeyPairSync, sign } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as authGet, POST as authPost } from '@/app/api/auth/[...all]/route';
import { POST as setupRoute } from '@/app/api/auth/setup/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { closeDb, resetDbForTests, schema, type AppDb } from '@/lib/db';

const APP = 'http://127.0.0.1:3000';
const ISSUER = 'https://idp.hardening.test';
const CLIENT_ID = 'hardening-client';
const EMAIL = 'member@example.com';

const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
let db: AppDb;
let nonce = '';
let omitIdToken = false;

function idToken(): string {
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${encode({ alg: 'RS256', kid: 'k' })}.${encode({
    iss: ISSUER, aud: CLIENT_ID, sub: 'sub-1', email: EMAIL, email_verified: true, name: 'Member',
    iat: now, exp: now + 300, ...(nonce ? { nonce } : {}),
  })}`;
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), keys.privateKey).toString('base64url')}`;
}

const passthrough = globalThis.fetch;
const fakeFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  const { origin, pathname } = new URL(request.url);
  if (origin !== ISSUER) return passthrough(input, init);
  if (pathname === '/token') {
    return Response.json({ access_token: 'access', token_type: 'Bearer', ...(omitIdToken ? {} : { id_token: idToken() }) });
  }
  if (pathname === '/userinfo') return Response.json({ sub: 'sub-1', email: EMAIL, email_verified: true, name: 'Member' });
  if (pathname === '/jwks') {
    return Response.json({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'k', alg: 'RS256' }] });
  }
  return Response.json({
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    userinfo_endpoint: `${ISSUER}/userinfo`,
    jwks_uri: `${ISSUER}/jwks`,
    id_token_signing_alg_values_supported: ['RS256'],
  });
};

function request(path: string, options: { body?: unknown; cookie?: string } = {}) {
  const headers = new Headers({ host: '127.0.0.1:3000' });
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

const cookiesOf = (response: Response) =>
  response.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');

async function redirectLogin() {
  const started = await authPost(request('/api/auth/sign-in/social', { body: { provider: 'oidc', callbackURL: '/' } }));
  const url = new URL(((await started.json()) as { url: string }).url);
  nonce = url.searchParams.get('nonce') ?? '';
  const query = new URLSearchParams({ code: 'code', state: url.searchParams.get('state')! });
  return authGet(request(`/api/auth/callback/oidc?${query}`, { cookie: cookiesOf(started) }));
}

describe('identity input hardening', () => {
  beforeEach(async () => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'identity-hardening-secret-nextstian-20261230');
    vi.stubEnv('BETTER_AUTH_URL', APP);
    vi.stubEnv('NEXTSTIAN_SKIP_STARTER_SEED', '1');
    vi.stubEnv('NEXTSTIAN_SETUP_TOKEN', 'identity-hardening-setup-token');
    vi.stubEnv('NEXTSTIAN_OIDC_DISCOVERY_URL', `${ISSUER}/.well-known/openid-configuration`);
    vi.stubEnv('NEXTSTIAN_OIDC_CLIENT_ID', CLIENT_ID);
    vi.stubEnv('NEXTSTIAN_OIDC_CLIENT_SECRET', 'hardening-client-secret');
    vi.stubEnv('NEXTSTIAN_OIDC_AUTO_PROVISION', '1');
    vi.stubGlobal('fetch', fakeFetch);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    nonce = '';
    omitIdToken = false;
    resetAuthCache();
    resetRateLimitsForTests();
    db = await resetDbForTests({ dataDir: 'memory://' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetAuthCache();
  });

  afterAll(async () => {
    await closeDb();
  });

  it('does not let a signed-in user write their own group claims', async () => {
    const setup = await setupRoute(
      request('/api/auth/setup', {
        body: { setupToken: 'identity-hardening-setup-token', email: 'owner@example.com', name: 'Owner', password: 'OwnerPassword123!' },
      }),
    );
    const cookie = cookiesOf(setup);

    for (const body of [{ oidcGroups: ['forged'] }, { name: 'Renamed', oidcGroups: ['forged'] }]) {
      const response = await authPost(request('/api/auth/update-user', { cookie, body })).catch((error) => error);
      expect(response.status).not.toBe(200);
    }
    const [user] = await db.select().from(schema.user);
    expect(user.oidcGroups).toEqual([]);
  });

  it('does not open a session from a client-submitted ID token', async () => {
    expect((await redirectLogin()).status).toBe(302);
    await db.delete(schema.session);
    nonce = '';

    const response = await authPost(
      request('/api/auth/sign-in/social', { body: { provider: 'oidc', idToken: { token: idToken() } } }),
    );

    expect(response.status).toBe(403);
    expect(await db.select().from(schema.session)).toHaveLength(0);
  });

  it('does not sign in when the token response has no ID token', async () => {
    omitIdToken = true;

    const response = await redirectLogin();

    expect(response.headers.get('location')).toContain('error=unable_to_get_user_info');
    expect(await db.select().from(schema.user)).toHaveLength(0);
    expect(await db.select().from(schema.session)).toHaveLength(0);
  });
});
