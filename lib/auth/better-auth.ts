import { randomBytes } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { eq } from 'drizzle-orm';
import { ensureDbReady, schema, type AppDb } from '@/lib/db';
import { getTrustedOrigins, isHttpsRequest, resolveRequestOrigin } from './network';
import {
  consumeRateLimitBucket,
  createBetterAuthRateLimitStorage,
  isTrustProxyEnabled,
} from './rate-limit';

export type OAuthProviderId = 'github' | 'google';

const MIN_SECRET_LENGTH = 32;

interface BetterAuthCacheState {
  db: AppDb | null;
  envFingerprint: string;
  instances: Map<string, ReturnType<typeof buildAuthInstance>>;
}

const globalAuth = globalThis as typeof globalThis & {
  __nextstianAuthCache?: BetterAuthCacheState;
  __nextstianDevAuthSecret?: string;
};

export function getEnabledOAuthProviders(): OAuthProviderId[] {
  const providers: OAuthProviderId[] = [];
  if (process.env.GITHUB_CLIENT_ID?.trim() && process.env.GITHUB_CLIENT_SECRET?.trim()) {
    providers.push('github');
  }
  if (process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim()) {
    providers.push('google');
  }
  return providers;
}

export function resolveAuthSecret(): string {
  const configured = process.env.BETTER_AUTH_SECRET?.trim() ?? '';
  if (configured.length >= MIN_SECRET_LENGTH) {
    return configured;
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      `BETTER_AUTH_SECRET must be set to at least ${MIN_SECRET_LENGTH} characters in production. Run "npm run setup" or set BETTER_AUTH_SECRET.`,
    );
  }

  return (globalAuth.__nextstianDevAuthSecret ??= randomBytes(32).toString('hex'));
}

function buildSocialProviders() {
  const socialProviders: Record<string, { clientId: string; clientSecret: string }> = {};
  const githubId = process.env.GITHUB_CLIENT_ID?.trim();
  const githubSecret = process.env.GITHUB_CLIENT_SECRET?.trim();
  if (githubId && githubSecret) {
    socialProviders.github = { clientId: githubId, clientSecret: githubSecret };
  }
  const googleId = process.env.GOOGLE_CLIENT_ID?.trim();
  const googleSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  if (googleId && googleSecret) {
    socialProviders.google = { clientId: googleId, clientSecret: googleSecret };
  }
  return socialProviders;
}

function computeEnvFingerprint(): string {
  const secret = resolveAuthSecret();
  return [
    String(secret.length),
    secret.slice(0, 8),
    process.env.BETTER_AUTH_URL?.trim() ?? '',
    process.env.NEXTSTIAN_ALLOWED_HOSTS?.trim() ?? '',
    process.env.GITHUB_CLIENT_ID?.trim() ? 'gh:1' : 'gh:0',
    process.env.GITHUB_CLIENT_SECRET?.trim() ? 'ghs:1' : 'ghs:0',
    process.env.GOOGLE_CLIENT_ID?.trim() ? 'gg:1' : 'gg:0',
    process.env.GOOGLE_CLIENT_SECRET?.trim() ? 'ggs:1' : 'ggs:0',
    isTrustProxyEnabled() ? 'tp:1' : 'tp:0',
    process.env.NODE_ENV ?? '',
  ].join('|');
}

function buildAuthInstance(db: AppDb, baseURL: string, useSecureCookies: boolean) {
  const socialProviders = buildSocialProviders();
  const trustProxy = isTrustProxyEnabled();

  return betterAuth({
    database: drizzleAdapter(db, {
      provider: 'pg',
      schema,
    }),
    secret: resolveAuthSecret(),
    baseURL,
    trustedOrigins: (request) => getTrustedOrigins(request?.headers, request?.url),
    emailAndPassword: {
      enabled: true,
      // Public self-registration is strictly disabled; accounts are created only via
      // token-guarded first-run setup (/api/auth/setup) or one-time invitations (/api/auth/invite).
      disableSignUp: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
    },
    disabledPaths: ['/sign-up/email'],
    socialProviders: Object.keys(socialProviders).length > 0 ? socialProviders : undefined,
    account: {
      accountLinking: {
        enabled: true,
      },
    },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 30,
      customRules: {
        '/sign-in/email': {
          window: 60,
          max: 10,
        },
      },
      customStorage: createBetterAuthRateLimitStorage(),
    },
    user: {
      additionalFields: {
        role: {
          type: 'string',
          required: false,
          defaultValue: 'member',
          input: false,
        },
      },
    },
    advanced: {
      trustedProxyHeaders: true,
      useSecureCookies,
      ipAddress: {
        // Ignore X-Forwarded-For / X-Real-IP unless NEXTSTIAN_TRUST_PROXY=1 is explicitly set.
        ipAddressHeaders: trustProxy ? ['x-forwarded-for', 'x-real-ip'] : [],
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === '/sign-in/email') {
          const rawEmail = typeof ctx.body?.email === 'string' ? ctx.body.email : '';
          const rawPassword = typeof ctx.body?.password === 'string' ? ctx.body.password : '';
          if (rawEmail.includes('\0') || rawPassword.includes('\0')) {
            throw new APIError('BAD_REQUEST', {
              message: 'Input must not contain NUL bytes',
            });
          }
          // Enforce independent email-dimension rate limit for HTTP calls to /api/auth/sign-in/email
          // so rotating X-Forwarded-For even behind a proxy cannot brute-force a single account.
          if (ctx.request && rawEmail.trim()) {
            const normalized = rawEmail.trim().toLowerCase();
            const targetLimit = consumeRateLimitBucket(`login:target:${normalized}`, 5, 60);
            if (!targetLimit.allowed) {
              throw new APIError('TOO_MANY_REQUESTS', {
                message: 'Too many requests. Please try again later.',
              });
            }
          }
        }
      }),
    },
    databaseHooks: {
      user: {
        create: {
          // Block any uninvited user creation through public Better Auth endpoints (e.g. OAuth).
          // Authorized user creation happens transactionally inside setup.ts / invitations.ts.
          before: async () => false,
        },
      },
      session: {
        create: {
          // Block session issuance for disabled or deleted users across email/password and OAuth.
          before: async (sessionData) => {
            const [target] = await db
              .select({
                id: schema.user.id,
                disabledAt: schema.user.disabledAt,
              })
              .from(schema.user)
              .where(eq(schema.user.id, sessionData.userId))
              .limit(1);
            if (!target || target.disabledAt !== null) {
              throw new APIError('FORBIDDEN', {
                message: 'Account has been disabled',
              });
            }
          },
        },
      },
    },
  });
}

export type AuthInstance = ReturnType<typeof buildAuthInstance>;

function extractHeadersAndUrl(requestOrHeaders?: Request | Headers): {
  headers?: Headers;
  url?: string;
} {
  if (!requestOrHeaders) return {};
  if (requestOrHeaders instanceof Headers) return { headers: requestOrHeaders };
  return { headers: requestOrHeaders.headers, url: requestOrHeaders.url };
}

/**
 * Returns a Better Auth instance bound to the active Drizzle database.
 * Automatically rebuilds whenever `resetDbForTests()` swaps the DB instance or auth env changes.
 */
export async function getAuth(requestOrHeaders?: Request | Headers): Promise<AuthInstance> {
  const db = await ensureDbReady();
  const envFingerprint = computeEnvFingerprint();

  const cache: BetterAuthCacheState = (globalAuth.__nextstianAuthCache ??= {
    db: null,
    envFingerprint: '',
    instances: new Map(),
  });

  if (cache.db !== db || cache.envFingerprint !== envFingerprint) {
    cache.db = db;
    cache.envFingerprint = envFingerprint;
    cache.instances.clear();
  }

  const { headers, url } = extractHeadersAndUrl(requestOrHeaders);
  const configuredBaseUrl = process.env.BETTER_AUTH_URL?.trim();
  const baseURL = configuredBaseUrl || resolveRequestOrigin(headers, url) || 'http://127.0.0.1:3000';
  const useSecureCookies = isHttpsRequest(headers, url);
  const key = `${baseURL}|${useSecureCookies ? 'https' : 'http'}`;

  let instance = cache.instances.get(key);
  if (!instance) {
    instance = buildAuthInstance(db, baseURL, useSecureCookies);
    cache.instances.set(key, instance);
  }

  return instance;
}

/** Resets cached Better Auth instances (useful in tests when env vars change). */
export function resetAuthCache(): void {
  if (globalAuth.__nextstianAuthCache) {
    globalAuth.__nextstianAuthCache.db = null;
    globalAuth.__nextstianAuthCache.envFingerprint = '';
    globalAuth.__nextstianAuthCache.instances.clear();
  }
}

/**
 * Helper to copy Set-Cookie headers from a Better Auth response onto another Response.
 */
export function copySetCookieHeaders(from: Headers, to: Headers): void {
  const maybeGetSetCookie = (from as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof maybeGetSetCookie === 'function') {
    for (const cookie of maybeGetSetCookie.call(from)) {
      to.append('set-cookie', cookie);
    }
    return;
  }
  const single = from.get('set-cookie');
  if (single) to.append('set-cookie', single);
}
