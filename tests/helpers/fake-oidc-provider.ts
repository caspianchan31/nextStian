import { createHash, generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';

/**
 * In-process OpenID provider for tests. It answers at an HTTPS origin that exists only
 * inside the stubbed `fetch`, so the production HTTPS requirement stays in force.
 */
export const ISSUER = 'https://idp.oidc.test';
export const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`;
export const CLIENT_ID = 'nextstian-test-client';
export const CLIENT_SECRET = 'nextstian-test-client-secret';

export interface ProviderProfile {
  sub: string;
  email: string;
  name: string;
  email_verified?: boolean;
  groups?: string[];
}

export interface LoginFaults {
  /** Replaces or adds ID token claims after the honest ones are built. */
  claims?: Record<string, unknown>;
  /** Signs the ID token with a key that is not in the published JWKS. */
  untrustedKey?: boolean;
}

interface Grant {
  profile: ProviderProfile;
  faults: LoginFaults;
  nonce: string;
  codeChallenge: string;
  redirectUri: string;
}

const KEY_ID = 'test-key';

function base64url(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function createFakeOidcProvider() {
  const trusted = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const untrusted = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const grants = new Map<string, Grant>();
  const profilesByAccessToken = new Map<string, ProviderProfile>();
  const tokenRequests: URLSearchParams[] = [];

  function signIdToken(claims: Record<string, unknown>, key: KeyObject = trusted.privateKey): string {
    const body = `${base64url({ alg: 'RS256', kid: KEY_ID, typ: 'JWT' })}.${base64url(claims)}`;
    return `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
  }

  function idTokenClaims(profile: ProviderProfile, nonce?: string): Record<string, unknown> {
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: ISSUER,
      aud: CLIENT_ID,
      iat: now,
      exp: now + 300,
      email_verified: true,
      ...profile,
      ...(nonce ? { nonce } : {}),
    };
  }

  /** The user signing in at the provider: validates the authorization request and issues a code. */
  function authorize(authorizationUrl: string, profile: ProviderProfile, faults: LoginFaults = {}) {
    const url = new URL(authorizationUrl);
    const params = url.searchParams;
    const required = ['state', 'nonce', 'code_challenge', 'redirect_uri'] as const;
    const missing = required.filter((name) => !params.get(name));
    if (
      `${url.origin}${url.pathname}` !== `${ISSUER}/authorize` ||
      params.get('client_id') !== CLIENT_ID ||
      params.get('response_type') !== 'code' ||
      params.get('code_challenge_method') !== 'S256' ||
      !params.get('scope')?.split(' ').includes('openid') ||
      missing.length > 0
    ) {
      throw new Error(`Unexpected authorization request: ${authorizationUrl}`);
    }
    const code = randomUUID();
    grants.set(code, {
      profile,
      faults,
      nonce: params.get('nonce')!,
      codeChallenge: params.get('code_challenge')!,
      redirectUri: params.get('redirect_uri')!,
    });
    return { code, state: params.get('state')!, redirectUri: params.get('redirect_uri')! };
  }

  function token(form: URLSearchParams): Response {
    tokenRequests.push(form);
    const code = form.get('code') ?? '';
    const grant = grants.get(code);
    grants.delete(code);
    const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
    if (
      !grant ||
      form.get('grant_type') !== 'authorization_code' ||
      form.get('client_id') !== CLIENT_ID ||
      form.get('client_secret') !== CLIENT_SECRET ||
      form.get('redirect_uri') !== grant.redirectUri ||
      challenge !== grant.codeChallenge
    ) {
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    const accessToken = randomUUID();
    profilesByAccessToken.set(accessToken, grant.profile);
    return Response.json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 300,
      id_token: signIdToken(
        { ...idTokenClaims(grant.profile, grant.nonce), ...grant.faults.claims },
        grant.faults.untrustedKey ? untrusted.privateKey : trusted.privateKey,
      ),
    });
  }

  async function handle(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/.well-known/openid-configuration') {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        userinfo_endpoint: `${ISSUER}/userinfo`,
        jwks_uri: `${ISSUER}/jwks`,
        id_token_signing_alg_values_supported: ['RS256'],
      });
    }
    if (pathname === '/jwks') {
      return Response.json({
        keys: [{ ...trusted.publicKey.export({ format: 'jwk' }), kid: KEY_ID, alg: 'RS256', use: 'sig' }],
      });
    }
    if (pathname === '/token') return token(new URLSearchParams(await request.text()));
    if (pathname === '/userinfo') {
      const bearer = request.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
      const profile = profilesByAccessToken.get(bearer);
      return profile ? Response.json(profile) : Response.json({ error: 'invalid_token' }, { status: 401 });
    }
    return new Response('Not found', { status: 404 });
  }

  const passthrough = globalThis.fetch;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    return new URL(request.url).origin === ISSUER ? handle(request) : passthrough(input, init);
  };

  return { fetch, authorize, tokenRequests };
}

export type FakeOidcProvider = ReturnType<typeof createFakeOidcProvider>;
