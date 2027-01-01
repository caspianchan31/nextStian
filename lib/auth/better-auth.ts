import { randomBytes } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { genericOAuth } from 'better-auth/plugins';
import { eq } from 'drizzle-orm';
import { ensureDbReady, schema, type AppDb } from '@/lib/db';
import { sanitizeErrorForLog } from './guard';
import { getTrustedOrigins, isHttpsRequest, resolveRequestOrigin } from './network';
import {
  createBetterAuthRateLimitStorage,
  getTrustedProxyHeader,
  getTrustedProxyHops,
  isTrustProxyEnabled,
  reserveRateLimit,
  type RateLimitReservation,
} from './rate-limit';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './password-rules';
import { normalizeEmail, normalizeUserName } from './setup';
import { getOidcConfig } from './oidc';
import { extractOidcGroups, syncOidcGroupMemberships } from './oidc-groups';
import { realtimeAccessChanged } from '@/lib/realtime/hooks';
import { recordSessionAuditEvent, type SessionAuditDetails } from '@/lib/audit/session-events';

const SENSITIVE_LOG_KEY_RE = /(?:param|password|token|secret|hash|cookie|authorization|key)/i;

/** Better Auth endpoints that end one or more sessions. */
const SESSION_ENDING_PATHS = new Set([
  '/sign-out',
  '/revoke-session',
  '/revoke-sessions',
  '/revoke-other-sessions',
  '/change-password',
  '/reset-password',
  '/delete-user',
]);

/** Session deletions the user asked for. Password changes and resets end sessions too but are not sign-outs. */
const SIGN_OUT_METHODS = new Map<string, SessionAuditDetails['method']>([
  ['/sign-out', 'sign_out'],
  ['/revoke-session', 'revoked'],
  ['/revoke-sessions', 'revoked'],
  ['/revoke-other-sessions', 'revoked'],
]);

interface SessionHookContext {
  path?: string;
  params?: Record<string, unknown>;
  headers?: Headers;
  request?: Request;
}

/**
 * Which sign-in opened this session, or null when it is not a sign-in. Only the email and the
 * provider callback endpoints count; a password change also issues a session but is not a login.
 */
function signInDetails(context: SessionHookContext | null, oidcProviderId: string | null): SessionAuditDetails | null {
  if (context?.path === '/sign-in/email') return { method: 'email' };
  if (context?.path === '/callback/:id') {
    const provider = typeof context.params?.id === 'string' ? context.params.id : undefined;
    return { method: provider !== undefined && provider === oidcProviderId ? 'oidc' : 'oauth', provider };
  }
  return null;
}

const hookHeaders = (context: SessionHookContext | null) => context?.headers ?? context?.request?.headers ?? null;

function sanitizeLogArg(arg: unknown): string {
  if (arg instanceof Error) {
    return sanitizeErrorForLog(arg);
  }
  if (typeof arg === 'string') {
    return sanitizeErrorForLog(new Error(arg)).replace(/^Error:\s*/, '');
  }
  if (arg && typeof arg === 'object') {
    const obj = arg as Record<string, unknown>;
    if (typeof obj.message === 'string') {
      const synthetic = Object.assign(new Error(obj.message), {
        name: typeof obj.name === 'string' ? obj.name : 'Error',
        code: typeof obj.code === 'string' ? obj.code : undefined,
      });
      return sanitizeErrorForLog(synthetic);
    }
    const safePairs: string[] = [];
    for (const [k, v] of Object.entries(obj)) {
      if (SENSITIVE_LOG_KEY_RE.test(k)) {
        safePairs.push(`${k}=[REDACTED]`);
      } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        safePairs.push(`${k}=${String(v).slice(0, 80)}`);
      }
      if (safePairs.length >= 6) break;
    }
    return safePairs.length > 0 ? `{${safePairs.join(', ')}}` : '[object]';
  }
  return String(arg);
}

/**
 * Custom Better Auth logger that sanitizes every message and error argument via
 * `sanitizeErrorForLog` so raw Drizzle SQL `params:` (tokens, password hashes) never reach logs.
 */
export function createSanitizedAuthLogger() {
  return {
    log(level: 'info' | 'warn' | 'error' | 'debug', message: string, ...args: unknown[]) {
      const safeMessage = sanitizeLogArg(message);
      const safeArgs = args.map(sanitizeLogArg);
      const line = `[Better Auth] ${safeMessage}${safeArgs.length > 0 ? ` ${safeArgs.join(' ')}` : ''}`;
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else if (level === 'debug') console.debug(line);
      else console.info(line);
    },
  };
}

const activeSignInReservations = new WeakMap<Request, RateLimitReservation>();
const activePasswordChangeReservations = new WeakMap<Request, RateLimitReservation>();

function tooManyRequests(retryAfter: number): APIError {
  return new APIError(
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

/**
 * Refuses an OIDC callback whose token response has no ID token. Without this the profile comes
 * from the userinfo endpoint and issuer, audience and nonce are never checked. It is a plugin
 * listed after genericOAuth so that it also covers a provider added by a discovery retry.
 */
function requireIdTokenPlugin(providerId: string) {
  const guarded = new WeakSet<object>();
  return {
    id: 'nextstian-require-id-token',
    hooks: {
      before: [
        {
          matcher: (context: { path?: string }) => context.path === '/callback/:id',
          handler: createAuthMiddleware(async (ctx) => {
            const provider = ctx.context.socialProviders.find((item) => item.id === providerId);
            if (!provider || guarded.has(provider)) return;
            const getUserInfo = provider.getUserInfo.bind(provider);
            provider.getUserInfo = async (tokens) => (tokens.idToken ? getUserInfo(tokens) : null);
            guarded.add(provider);
          }),
        },
      ],
    },
  };
}

export type OAuthProviderId = 'github' | 'google' | 'oidc';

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
  try {
    if (getOidcConfig()) providers.push('oidc');
  } catch {
    // Hide the login button when the administrator has entered an incomplete or
    // unsafe OIDC configuration. The server-side auth instance still fails fast.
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
    `hdr:${process.env.NEXTSTIAN_TRUST_PROXY_HEADER?.trim().toLowerCase() ?? ''}`,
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
  const oidc = getOidcConfig();
  const trustProxy = isTrustProxyEnabled();
  const proxyHeader = trustProxy ? getTrustedProxyHeader() : null;

  return betterAuth({
    database: drizzleAdapter(db, {
      provider: 'pg',
      schema,
    }),
    logger: createSanitizedAuthLogger(),
    onAPIError: {
      throw: true,
    },
    secret: resolveAuthSecret(),
    baseURL,
    trustedOrigins: (request) => getTrustedOrigins(request?.headers, request?.url),
    emailAndPassword: {
      enabled: true,
      // Public self-registration is strictly disabled; accounts are created only via
      // token-guarded first-run setup (/api/auth/setup) or one-time invitations (/api/auth/invite).
      disableSignUp: true,
      // The same limits as first-run setup, invitations and administrator resets.
      minPasswordLength: MIN_PASSWORD_LENGTH,
      maxPasswordLength: MAX_PASSWORD_LENGTH,
    },
    disabledPaths: ['/sign-up/email'],
    socialProviders: Object.keys(socialProviders).length > 0 ? socialProviders : undefined,
    plugins: oidc
      ? [
          genericOAuth({
            config: [
              {
                providerId: oidc.providerId,
                name: oidc.name,
                discoveryUrl: oidc.discoveryUrl,
                clientId: oidc.clientId,
                clientSecret: oidc.clientSecret,
                scopes: oidc.scopes,
                pkce: true,
                requireIdTokenVerification: true,
                disableSignUp: !oidc.autoProvision,
                overrideUserInfo: true,
                mapProfileToUser: (profile) => ({
                  oidcGroups: extractOidcGroups(profile[oidc.groupsClaim]),
                }),
              },
            ],
          }),
          requireIdTokenPlugin(oidc.providerId),
        ]
      : undefined,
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
        // Limited per account in hooks.before / hooks.after; only wrong current passwords count.
        '/change-password': false,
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
        oidcGroups: {
          type: 'string[]',
          required: false,
          input: true,
          returned: false,
          // Better Auth's Drizzle schema check uses the schema property key.
          // Drizzle maps this property to the physical `oidc_groups` column.
          fieldName: 'oidcGroups',
        },
      },
    },
    advanced: {
      trustedProxyHeaders: true,
      useSecureCookies,
      ipAddress: {
        // Ignore X-Forwarded-For / X-Real-IP unless NEXTSTIAN_TRUST_PROXY=1 is explicitly set.
        // When NEXTSTIAN_TRUST_PROXY_HEADER=x-real-ip, never read X-Forwarded-For.
        ipAddressHeaders:
          trustProxy && proxyHeader !== null
            ? proxyHeader === 'x-real-ip'
              ? ['x-real-ip']
              : ['x-forwarded-for', 'x-real-ip']
            : [],
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        // The UI only uses the redirect flow. A client-submitted ID token skips state, PKCE and
        // the server-issued nonce, so a captured token could be replayed to open a session.
        if ((ctx.path === '/sign-in/social' || ctx.path === '/link-social') && ctx.body?.idToken !== undefined) {
          throw new APIError('FORBIDDEN', { message: 'ID token sign-in is not supported' });
        }

        // Group claims are written by the identity provider callback only.
        if (ctx.path === '/update-user' && ctx.body && Object.hasOwn(ctx.body, 'oidcGroups')) {
          throw new APIError('BAD_REQUEST', { message: 'oidcGroups is not allowed to be set' });
        }

        if (ctx.path === '/sign-in/email') {
          const rawEmail = typeof ctx.body?.email === 'string' ? ctx.body.email : '';
          const rawPassword = typeof ctx.body?.password === 'string' ? ctx.body.password : '';
          if (rawEmail.includes('\0') || rawPassword.includes('\0')) {
            throw new APIError('BAD_REQUEST', {
              message: 'Input must not contain NUL bytes',
            });
          }
          // Atomically reserve 1 quota slot synchronously before password verification
          // so concurrent burst requests cannot bypass the rate limit.
          if (ctx.request) {
            const normalized = rawEmail.trim().toLowerCase();
            const reservation = reserveRateLimit({
              scope: 'login',
              headers: ctx.request.headers,
              targetKey: normalized || undefined,
            });
            if (!reservation.allowed) {
              throw tooManyRequests(reservation.retryAfterSeconds);
            }
            activeSignInReservations.set(ctx.request, reservation);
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
          // A changed password always ends the other sessions; the caller cannot opt out.
          if (ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body)) {
            ctx.body.revokeOtherSessions = true;
          }
          if (ctx.request) {
            const token = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret);
            const found = token ? await ctx.context.internalAdapter.findSession(token) : null;
            // Without a session the endpoint answers 401 before it looks at any password.
            if (found) {
              const reservation = reserveRateLimit({
                scope: 'change_password',
                headers: ctx.request.headers,
                targetKey: found.user.id,
              });
              if (!reservation.allowed) throw tooManyRequests(reservation.retryAfterSeconds);
              activePasswordChangeReservations.set(ctx.request, reservation);
            }
          }
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path === '/sign-in/email' && ctx.request) {
          const reservation = activeSignInReservations.get(ctx.request);
          activeSignInReservations.delete(ctx.request);
          const result = isErrorResult(ctx.context.returned);
          if (!result.isError) {
            reservation?.resetSuccess();
          } else if (result.statusCode === 429) {
            reservation?.release();
          }
          // All other errors (401/403/etc.): keep the reserved slot consumed as a failure.
        }
        if (ctx.path === '/change-password') {
          const reservation = ctx.request ? activePasswordChangeReservations.get(ctx.request) : undefined;
          if (ctx.request) activePasswordChangeReservations.delete(ctx.request);
          const result = isErrorResult(ctx.context.returned);
          if (!result.isError) reservation?.resetSuccess();
          else if (result.statusCode === 429) reservation?.release();
          const kept = ctx.context.newSession;
          if (!result.isError && kept) {
            await recordSessionAuditEvent(db, {
              eventType: 'auth.password_changed',
              userId: kept.user.id,
              sessionId: kept.session.id,
              headers: ctx.request?.headers ?? ctx.headers ?? null,
              details: { method: 'change_password', otherSessionsRevoked: true },
            });
          }
        }
        /* Ended sessions leave realtime rooms at once instead of at the next recheck. */
        if (SESSION_ENDING_PATHS.has(ctx.path) && !isErrorResult(ctx.context.returned).isError) {
          await realtimeAccessChanged();
        }
      }),
    },
    databaseHooks: {
      user: {
        create: {
          // Keep invite-only local login by default. OIDC auto-provisioning is an explicit
          // administrator opt-in and still requires a verified discovery document.
          before: async (_user, context) => {
            const activeOidc = getOidcConfig();
            if (activeOidc?.autoProvision && context?.path === '/callback/:id') return;
            return false;
          },
          after: async (userData, context) => {
            if (context?.path !== '/callback/:id') return;
            const activeOidc = getOidcConfig();
            if (!activeOidc) return;
            await syncOidcGroupMemberships(
              db,
              userData.id,
              extractOidcGroups(userData.oidcGroups),
              activeOidc,
            );
          },
        },
        update: {
          before: async (userData, context) => {
            const normalized = validateUserUpdateInput({
              name: userData.name,
              email: userData.email,
              image: userData.image,
            });
            return {
              data: {
                ...userData,
                ...normalized,
                // Better Auth merges this result over the original input, so a field can only be
                // dropped by overriding it with undefined.
                ...(context?.path === '/callback/:id' ? {} : { oidcGroups: undefined }),
              },
            };
          },
          after: async (userData, context) => {
            if (context?.path !== '/callback/:id') return;
            const activeOidc = getOidcConfig();
            if (!activeOidc) return;
            await syncOidcGroupMemberships(
              db,
              userData.id,
              extractOidcGroups(userData.oidcGroups),
              activeOidc,
            );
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
          after: async (session, context) => {
            const details = signInDetails(context as SessionHookContext | null, oidc?.providerId ?? null);
            if (!details) return;
            await recordSessionAuditEvent(db, {
              eventType: 'auth.signed_in',
              userId: session.userId,
              sessionId: session.id,
              headers: hookHeaders(context as SessionHookContext | null),
              details,
            });
          },
        },
        delete: {
          after: async (session, context) => {
            const method = context?.path ? SIGN_OUT_METHODS.get(context.path) : undefined;
            if (!method) return;
            await recordSessionAuditEvent(db, {
              eventType: 'auth.signed_out',
              userId: session.userId,
              sessionId: session.id,
              headers: hookHeaders(context as SessionHookContext | null),
              details: { method },
            });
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
