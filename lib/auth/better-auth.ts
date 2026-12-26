import { randomBytes } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { eq } from 'drizzle-orm';
import { ensureDbReady, schema, type AppDb } from '@/lib/db';
import { getTrustedOrigins, isHttpsRequest, resolveRequestOrigin } from './network';
import {
  checkRateLimit,
  clearRateLimitFailure,
  createBetterAuthRateLimitStorage,
  getTrustedProxyHops,
  isTrustProxyEnabled,
  recordRateLimitFailure,
} from './rate-limit';
import { normalizeEmail, normalizeUserName } from './setup';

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
    `hops:${getTrustedProxyHops()}`,
    process.env.NODE_ENV ?? '',
  ].join('|');
}

function validateUserUpdateInput(input: {
  name?: unknown;
  email?: unknown;
  image?: unknown;
}): { name?: string; email?: string; image?: string | null } {
  const normalized: { name?: string; email?: string; image?: string | null } = {};

  if (input.name !== undefined) {
    if (typeof input.name !== 'string') {
      throw new APIError('BAD_REQUEST', {
        message: 'Name must be 1 to 80 printable characters',
      });
    }
    try {
      normalized.name = normalizeUserName(input.name);
    } catch {
      throw new APIError('BAD_REQUEST', {
        message: 'Name must be 1 to 80 printable characters',
      });
    }
  }

  if (input.email !== undefined) {
    if (typeof input.email !== 'string') {
      throw new APIError('BAD_REQUEST', {
        message: 'Please provide a valid email address',
      });
    }
    try {
      normalized.email = normalizeEmail(input.email);
    } catch {
      throw new APIError('BAD_REQUEST', {
        message: 'Please provide a valid email address',
      });
    }
  }

  if (input.image !== undefined) {
    if (input.image === null) {
      normalized.image = null;
    } else if (
      typeof input.image !== 'string' ||
      input.image.includes('\0') ||
      /[\u0000-\u001f]/.test(input.image) ||
      input.image.length > 2048
    ) {
      throw new APIError('BAD_REQUEST', {
        message: 'Image URL must be a valid printable string without NUL bytes',
      });
    } else {
      normalized.image = input.image;
    }
  }

  return normalized;
}

function isErrorResult(returned: unknown): { isError: boolean; statusCode?: number } {
  if (returned instanceof APIError) {
    return { isError: true, statusCode: returned.statusCode };
  }
  if (returned && typeof returned === 'object' && 'statusCode' in returned) {
    const code = Number((returned as { statusCode?: unknown }).statusCode);
    if (Number.isFinite(code) && code >= 400) {
      return { isError: true, statusCode: code };
    }
  }
  return { isError: false };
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
      max: 120,
      customRules: {
        // Handled by our unified failure-only rate limiter in hooks.before / hooks.after
        // so valid logins never consume quota and rightmost XFF proxy resolution is enforced.
        '/sign-in/email': false,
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
          // Enforce unified failure-only rate limit for HTTP calls to /api/auth/sign-in/email
          // matching POST /api/admin/session (rightmost XFF when TRUST_PROXY=1, no narrow direct lock).
          if (ctx.request) {
            const normalized = rawEmail.trim().toLowerCase();
            const limit = checkRateLimit({
              scope: 'login',
              headers: ctx.request.headers,
              targetKey: normalized || undefined,
            });
            if (!limit.allowed) {
              const retryAfter = Math.max(1, Math.ceil(limit.retryAfter));
              throw new APIError(
                'TOO_MANY_REQUESTS',
                {
                  error: 'too_many_requests',
                  message: 'Too many requests. Please try again later.',
                  retryAfter,
                  retryAfterSeconds: retryAfter,
                },
                {
                  'Retry-After': String(retryAfter),
                  'Cache-Control': 'private, no-store',
                },
              );
            }
          }
        }

        if (ctx.path === '/update-user') {
          const body = ctx.body as Record<string, unknown> | undefined;
          if (body && typeof body === 'object' && !Array.isArray(body)) {
            const normalized = validateUserUpdateInput({
              name: body.name,
              email: body.email,
              image: body.image,
            });
            if (normalized.name !== undefined) {
              body.name = normalized.name;
            }
          }
        }

        if (ctx.path === '/change-password') {
          const currentPassword =
            typeof ctx.body?.currentPassword === 'string' ? ctx.body.currentPassword : '';
          const newPassword = typeof ctx.body?.newPassword === 'string' ? ctx.body.newPassword : '';
          if (currentPassword.includes('\0') || newPassword.includes('\0')) {
            throw new APIError('BAD_REQUEST', {
              message: 'Input must not contain NUL bytes',
            });
          }
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path === '/sign-in/email' && ctx.request) {
          const rawEmail = typeof ctx.body?.email === 'string' ? ctx.body.email : '';
          const normalized = rawEmail.trim().toLowerCase();
          const result = isErrorResult(ctx.context.returned);
          if (result.isError) {
            if (result.statusCode !== 429) {
              recordRateLimitFailure({
                scope: 'login',
                headers: ctx.request.headers,
                targetKey: normalized || undefined,
              });
            }
          } else {
            clearRateLimitFailure({
              scope: 'login',
              headers: ctx.request.headers,
              targetKey: normalized || undefined,
            });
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
        update: {
          before: async (userData) => {
            const normalized = validateUserUpdateInput({
              name: userData.name,
              email: userData.email,
              image: userData.image,
            });
            return {
              data: {
                ...userData,
                ...normalized,
              },
            };
          },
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
