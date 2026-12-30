import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as authGet, POST as authPost } from '@/app/api/auth/[...all]/route';
import { GET as listSpacesRoute } from '@/app/api/admin/spaces/route';
import { GET as sessionRoute } from '@/app/api/admin/session/route';
import { PATCH as usersRoute } from '@/app/api/admin/users/route';
import { POST as setupRoute } from '@/app/api/auth/setup/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { closeDb, resetDbForTests, schema, type AppDb } from '@/lib/db';
import {
  CLIENT_ID,
  CLIENT_SECRET,
  createFakeOidcProvider,
  DISCOVERY_URL,
  type FakeOidcProvider,
  type LoginFaults,
  type ProviderProfile,
} from './helpers/fake-oidc-provider';

const APP = 'http://127.0.0.1:3000';
const ENV = {
  BETTER_AUTH_SECRET: 'oidc-login-test-secret-nextstian-20261230',
  BETTER_AUTH_URL: APP,
  NEXTSTIAN_SKIP_STARTER_SEED: '1',
  NEXTSTIAN_SETUP_TOKEN: 'oidc-login-test-setup-token-20261230',
  NEXTSTIAN_OIDC_DISCOVERY_URL: DISCOVERY_URL,
  NEXTSTIAN_OIDC_CLIENT_ID: CLIENT_ID,
  NEXTSTIAN_OIDC_CLIENT_SECRET: CLIENT_SECRET,
  NEXTSTIAN_OIDC_AUTO_PROVISION: '1',
  NEXTSTIAN_OIDC_GROUP_SPACE_ROLES: 'engineering=alpha:editor,design=beta:viewer',
};

const ada: ProviderProfile = {
  sub: 'sub-ada',
  email: 'ada@example.com',
  name: 'Ada',
  groups: ['engineering'],
};

let db: AppDb;
let idp: FakeOidcProvider;

function request(path: string, options: { method?: string; body?: unknown; cookie?: string } = {}) {
  const headers = new Headers({ host: '127.0.0.1:3000' });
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

/** What the login page's OIDC button does. */
async function startLogin() {
  const response = await authPost(
    request('/api/auth/sign-in/social', { body: { provider: 'oidc', callbackURL: '/' } }),
  );
  expect(response.status).toBe(200);
  const { url } = (await response.json()) as { url: string };
  return { authorizationUrl: url, stateCookie: cookiesOf(response) };
}

/** The browser coming back from the provider. Sends no fetch metadata; see the guide's known limitation. */
async function finishLogin(query: Record<string, string>, cookie: string) {
  const response = await authGet(request(`/api/auth/callback/oidc?${new URLSearchParams(query)}`, { cookie }));
  const location = response.headers.get('location');
  const cookies = cookiesOf(response);
  return {
    status: response.status,
    location: location ? new URL(location, APP) : null,
    session: /session_token=[^;]+/.test(cookies) ? cookies : null,
  };
}

async function login(profile: ProviderProfile, faults: LoginFaults = {}) {
  const { authorizationUrl, stateCookie } = await startLogin();
  const { code, state } = idp.authorize(authorizationUrl, profile, faults);
  return finishLogin({ code, state }, stateCookie);
}

async function signedInUser(cookie: string) {
  const response = await sessionRoute(request('/api/admin/session', { cookie }));
  return (await response.json()) as { signedIn: boolean; user: { email: string; role: string } | null };
}

async function visibleSpaces(cookie: string): Promise<string[]> {
  const response = await listSpacesRoute(request('/api/admin/spaces', { cookie }));
  const { spaces } = (await response.json()) as { spaces: Array<{ slug: string }> };
  return spaces.map((space) => space.slug).filter((slug) => slug !== 'main');
}

async function userByEmail(email: string) {
  const [row] = await db.select().from(schema.user).where(eq(schema.user.email, email));
  return row;
}

async function memberships(userId: string) {
  const rows = await db
    .select({ spaceId: schema.spaceMemberGrants.spaceId, role: schema.spaceMemberGrants.role })
    .from(schema.spaceMemberGrants)
    .where(eq(schema.spaceMemberGrants.userId, userId));
  return rows.sort((a, b) => a.spaceId.localeCompare(b.spaceId));
}

async function expectRejected(result: Awaited<ReturnType<typeof finishLogin>>, error: string) {
  expect(result.session).toBeNull();
  expect(result.location?.searchParams.get('error')).toBe(error);
  expect(await db.select().from(schema.session)).toHaveLength(0);
}

async function expectNothingProvisioned() {
  expect(await db.select().from(schema.user)).toHaveLength(0);
  expect(await db.select().from(schema.account)).toHaveLength(0);
  expect(await db.select().from(schema.spaceMemberGrants)).toHaveLength(0);
}

describe('v0.8 OIDC login callback', () => {
  beforeEach(async () => {
    for (const [key, value] of Object.entries(ENV)) vi.stubEnv(key, value);
    idp = createFakeOidcProvider();
    vi.stubGlobal('fetch', idp.fetch);
    resetAuthCache();
    resetRateLimitsForTests();
    db = await resetDbForTests({ dataDir: 'memory://' });
    await db.insert(schema.spaces).values([
      { id: 'space_alpha', slug: 'alpha', name: 'Alpha', visibility: 'private' },
      { id: 'space_beta', slug: 'beta', name: 'Beta', visibility: 'private' },
    ]);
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

  it('signs in with PKCE, state and nonce and provisions a regular member', async () => {
    const result = await login(ada);

    expect(result.status).toBe(302);
    expect(result.location?.pathname).toBe('/');
    expect(result.location?.searchParams.get('error')).toBeNull();
    expect(idp.tokenRequests).toHaveLength(1);
    expect(idp.tokenRequests[0].get('code_verifier')).toBeTruthy();
    expect(idp.tokenRequests[0].get('redirect_uri')).toBe(`${APP}/api/auth/callback/oidc`);
    expect(await signedInUser(result.session!)).toMatchObject({
      signedIn: true,
      user: { email: 'ada@example.com', role: 'member' },
    });
    const user = await userByEmail('ada@example.com');
    expect(user.oidcGroups).toEqual(['engineering']);
    expect(await memberships(user.id)).toEqual([{ spaceId: 'space_alpha', role: 'editor' }]);
  });

  it('keeps each user inside the spaces their own groups map to', async () => {
    const first = await login(ada);
    const second = await login({ sub: 'sub-bo', email: 'bo@example.com', name: 'Bo', groups: ['design'] });
    const outsider = await login({ sub: 'sub-cy', email: 'cy@example.com', name: 'Cy', groups: ['sales'] });

    expect(await visibleSpaces(first.session!)).toEqual(['alpha']);
    expect(await visibleSpaces(second.session!)).toEqual(['beta']);
    expect(await visibleSpaces(outsider.session!)).toEqual([]);
  });

  it('revokes the mapped space when a later login no longer carries the group', async () => {
    await login(ada);
    const later = await login({ ...ada, groups: ['design'] });

    expect(await visibleSpaces(later.session!)).toEqual(['beta']);
  });

  describe('rejects a bad callback without creating a session or an account', () => {
    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    it('state that was never issued', async () => {
      const { authorizationUrl, stateCookie } = await startLogin();
      const { code } = idp.authorize(authorizationUrl, ada);

      await expectRejected(await finishLogin({ code, state: 'forged-state' }, stateCookie), 'state_mismatch');
      expect(idp.tokenRequests).toHaveLength(0);
      await expectNothingProvisioned();
    });

    it('state started by another browser', async () => {
      const { authorizationUrl } = await startLogin();
      const { code, state } = idp.authorize(authorizationUrl, ada);
      const otherBrowser = await startLogin();

      await expectRejected(await finishLogin({ code, state }, otherBrowser.stateCookie), 'state_mismatch');
      await expectRejected(await finishLogin({ code, state }, ''), 'state_mismatch');
      expect(idp.tokenRequests).toHaveLength(0);
      await expectNothingProvisioned();
    });

    it('a callback replayed after it already signed in', async () => {
      const { authorizationUrl, stateCookie } = await startLogin();
      const { code, state } = idp.authorize(authorizationUrl, ada);
      expect((await finishLogin({ code, state }, stateCookie)).session).not.toBeNull();

      const replay = await finishLogin({ code, state }, stateCookie);
      expect(replay.session).toBeNull();
      expect(replay.location?.searchParams.get('error')).toBe('state_mismatch');
      expect(await db.select().from(schema.session)).toHaveLength(1);
    });

    it('an iss callback parameter naming another issuer', async () => {
      const { authorizationUrl, stateCookie } = await startLogin();
      const { code, state } = idp.authorize(authorizationUrl, ada);

      await expectRejected(
        await finishLogin({ code, state, iss: 'https://other.oidc.test' }, stateCookie),
        'issuer_mismatch',
      );
      await expectNothingProvisioned();
    });

    const forgedTokens: Array<[string, LoginFaults]> = [
      ['nonce', { claims: { nonce: 'nonce-from-another-login' } }],
      ['missing nonce', { claims: { nonce: undefined } }],
      ['issuer', { claims: { iss: 'https://other.oidc.test' } }],
      ['audience', { claims: { aud: 'another-client' } }],
      ['expiry', { claims: { exp: Math.floor(Date.now() / 1000) - 3600 } }],
      ['signing key', { untrustedKey: true }],
    ];

    it.each(forgedTokens)('an ID token with a wrong %s', async (_label, faults) => {
      await expectRejected(await login(ada, faults), 'unable_to_get_user_info');
      await expectNothingProvisioned();
    });
  });

  it('ends the session of a disabled account and refuses it a new one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const setup = await setupRoute(
      request('/api/auth/setup', {
        body: {
          setupToken: ENV.NEXTSTIAN_SETUP_TOKEN,
          email: 'owner@example.com',
          name: 'Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    const before = await login(ada);
    const user = await userByEmail('ada@example.com');
    const disabled = await usersRoute(
      request('/api/admin/users', {
        method: 'PATCH',
        cookie: cookiesOf(setup),
        body: { id: user.id, action: 'disable' },
      }),
    );
    expect(disabled.status).toBe(200);
    expect(await signedInUser(before.session!)).toMatchObject({ signedIn: false });

    const result = await login(ada);

    expect(result.session).toBeNull();
    expect(result.status).toBe(403);
    expect(await db.select().from(schema.session).where(eq(schema.session.userId, user.id))).toHaveLength(0);
  });

  describe('with automatic provisioning turned off', () => {
    beforeEach(() => {
      vi.stubEnv('NEXTSTIAN_OIDC_AUTO_PROVISION', '');
      resetAuthCache();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    it('does not create an account for an unknown identity', async () => {
      await expectRejected(await login(ada), 'signup_disabled');
      await expectNothingProvisioned();
    });

    it('signs in an existing account whose email is verified on both sides', async () => {
      await db.insert(schema.user).values({ id: 'invited', name: 'Ada', email: ada.email, emailVerified: true });

      const result = await login(ada);

      expect(await signedInUser(result.session!)).toMatchObject({ signedIn: true, user: { email: ada.email } });
      expect(await db.select().from(schema.user)).toHaveLength(1);
      expect(await memberships('invited')).toEqual([{ spaceId: 'space_alpha', role: 'editor' }]);
    });

    it.each([
      ['the local email is unverified', false, true],
      ['the provider does not vouch for the email', true, false],
    ])('does not link an existing account when %s', async (_label, localVerified, providerVerified) => {
      await db.insert(schema.user).values({ id: 'local', name: 'Ada', email: ada.email, emailVerified: localVerified });

      await expectRejected(await login({ ...ada, email_verified: providerVerified }), 'account_not_linked');
      expect(await db.select().from(schema.account)).toHaveLength(0);
      expect(await memberships('local')).toEqual([]);
    });
  });
});
