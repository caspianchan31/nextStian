export type RateLimitScope =
  | 'login'
  | 'change_password'
  | 'setup'
  | 'invite_verify'
  | 'invite_accept'
  | 'oauth_register'
  | 'device_request'
  | 'device_poll'
  | 'device_verify';

export type TrustProxyHeader = 'x-forwarded-for' | 'x-real-ip';

export interface RateLimitRule {
  ipMax: number;
  ipWindowSec: number;
  pairMax: number;
  pairWindowSec: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfter: number;
}

export interface RateLimitReservation extends RateLimitResult {
  retryAfterSeconds: number;
  /** Refunds this reservation (e.g. when a request succeeds without failure). Idempotent. */
  release: () => void;
  /** Refunds this reservation AND clears the per-(source, target) failure bucket. Idempotent. */
  resetSuccess: () => void;
}

export interface RateLimitInput {
  scope: RateLimitScope;
  headers: Headers;
  targetKey?: string;
}

interface BucketEntry {
  count: number;
  resetAt: number;
}

const MAX_BUCKETS = 50_000;

const DEFAULT_RULES: Record<RateLimitScope, RateLimitRule> = {
  login: {
    ipMax: 10,
    ipWindowSec: 60,
    pairMax: 5,
    pairWindowSec: 60,
  },
  // Only wrong current passwords count. The pair bucket is per account.
  change_password: {
    ipMax: 10,
    ipWindowSec: 60,
    pairMax: 5,
    pairWindowSec: 60,
  },
  setup: {
    ipMax: 5,
    ipWindowSec: 60,
    pairMax: 5,
    pairWindowSec: 60,
  },
  invite_verify: {
    ipMax: 15,
    ipWindowSec: 60,
    pairMax: 8,
    pairWindowSec: 60,
  },
  invite_accept: {
    ipMax: 10,
    ipWindowSec: 60,
    pairMax: 5,
    pairWindowSec: 60,
  },
  oauth_register: {
    ipMax: 10,
    ipWindowSec: 600,
    pairMax: 30,
    pairWindowSec: 600,
  },
  device_request: {
    ipMax: 10,
    ipWindowSec: 600,
    pairMax: 30,
    pairWindowSec: 600,
  },
  // Counts polls with unknown device codes only; real codes are paced one by one with slow_down.
  device_poll: {
    ipMax: 60,
    ipWindowSec: 60,
    pairMax: 600,
    pairWindowSec: 60,
  },
  // Only wrong codes count. Without a trusted proxy the pair bucket is per account.
  device_verify: {
    ipMax: 20,
    ipWindowSec: 600,
    pairMax: 10,
    pairWindowSec: 600,
  },
};

export const OAUTH_REGISTER_GLOBAL_MAX = 100;
export const DEVICE_REQUEST_GLOBAL_MAX = 100;

const globalRateLimit = globalThis as typeof globalThis & {
  __nextstianRateLimitStore?: Map<string, BucketEntry>;
  __nextstianRateLimitWarnings?: Set<string>;
};

function getStore(): Map<string, BucketEntry> {
  return (globalRateLimit.__nextstianRateLimitStore ??= new Map());
}

function getWarnedKeys(): Set<string> {
  return (globalRateLimit.__nextstianRateLimitWarnings ??= new Set());
}

function warnOnce(key: string, message: string): void {
  const warned = getWarnedKeys();
  if (warned.has(key)) return;
  warned.add(key);
  console.warn(message);
}

function pruneStore(store: Map<string, BucketEntry>, now: number): void {
  if (store.size < MAX_BUCKETS) return;
  for (const [key, entry] of store) {
    if (now >= entry.resetAt) {
      store.delete(key);
    }
  }
  if (store.size < MAX_BUCKETS) return;
  const overflow = store.size - Math.floor(MAX_BUCKETS * 0.8);
  let removed = 0;
  for (const key of store.keys()) {
    store.delete(key);
    removed += 1;
    if (removed >= overflow) break;
  }
}

/**
 * Reverse-proxy IP headers (`X-Forwarded-For`, `X-Real-IP`) are ONLY trusted when
 * `NEXTSTIAN_TRUST_PROXY=1` is explicitly configured. By default, spoofable proxy
 * headers are completely ignored.
 */
export function isTrustProxyEnabled(): boolean {
  return process.env.NEXTSTIAN_TRUST_PROXY?.trim() === '1';
}

/**
 * Which reverse-proxy header carries the trusted client IP when `NEXTSTIAN_TRUST_PROXY=1`.
 * - `'x-forwarded-for'` (default when unset/empty): extracts the rightmost `NEXTSTIAN_TRUST_PROXY_HOPS`-th
 *   entry from `X-Forwarded-For`, falling back to `X-Real-IP` only when `X-Forwarded-For` is absent.
 * - `'x-real-ip'`: reads ONLY `X-Real-IP` and completely ignores `X-Forwarded-For` so
 *   client-supplied `X-Forwarded-For` headers can never override an Nginx/Caddy `X-Real-IP`.
 * - Any other non-empty value is rejected (logs a deduplicated warning and returns `null`) so
 *   typos like `x_real_ip` never silently fall back to trusting `X-Forwarded-For`.
 */
export function getTrustedProxyHeader(): TrustProxyHeader | null {
  const raw = process.env.NEXTSTIAN_TRUST_PROXY_HEADER?.trim().toLowerCase();
  if (!raw) return 'x-forwarded-for';
  if (raw === 'x-forwarded-for' || raw === 'x-real-ip') return raw;
  warnOnce(
    `invalid-proxy-header:${raw}`,
    `[Rate Limit] Invalid NEXTSTIAN_TRUST_PROXY_HEADER="${raw}". Expected "x-forwarded-for" or "x-real-ip"; ignoring proxy IP headers.`,
  );
  return null;
}

/**
 * Number of trusted reverse-proxy hops appending to `X-Forwarded-For` from the right.
 * Defaults to `1` (the rightmost entry is the client IP observed by the edge proxy).
 */
export function getTrustedProxyHops(): number {
  const raw = process.env.NEXTSTIAN_TRUST_PROXY_HOPS?.trim();
  if (!raw) return 1;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return 1;
  return parsed;
}

function sanitizeIpToken(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const token = raw.trim().toLowerCase();
  if (!token || token.length > 64) return null;
  if (/[\s\u0000-\u001f]/.test(token)) return null;
  if (!/^[a-f0-9:.\-[\]]+$/i.test(token)) return null;
  return token;
}

/**
 * Resolves the client IP bucket key.
 * - When `NEXTSTIAN_TRUST_PROXY` is not `'1'`, ignores proxy headers and returns `'direct'`.
 * - When `NEXTSTIAN_TRUST_PROXY=1` and `NEXTSTIAN_TRUST_PROXY_HEADER=x-real-ip`, reads ONLY
 *   `X-Real-IP` and ignores `X-Forwarded-For` completely.
 * - Otherwise (`x-forwarded-for`, default), extracts the rightmost `NEXTSTIAN_TRUST_PROXY_HOPS`-th
 *   entry from `X-Forwarded-For`, falling back to `X-Real-IP`, then `'direct'`.
 */
export function resolveClientIp(headers: Headers): string {
  if (!isTrustProxyEnabled()) {
    return 'direct';
  }

  const proxyHeader = getTrustedProxyHeader();
  if (proxyHeader === null) {
    return 'direct';
  }

  if (proxyHeader === 'x-real-ip') {
    const realIp = sanitizeIpToken(headers.get('x-real-ip'));
    if (realIp) return realIp;
    warnOnce(
      'missing-proxy-header:x-real-ip',
      '[Rate Limit] NEXTSTIAN_TRUST_PROXY=1 is enabled with NEXTSTIAN_TRUST_PROXY_HEADER=x-real-ip, but the request is missing a valid "x-real-ip" header; falling back to direct bucket.',
    );
    return 'direct';
  }

  const forwardedHeader = headers.get('x-forwarded-for');
  if (forwardedHeader) {
    const parts = forwardedHeader
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length > 0) {
      const hops = getTrustedProxyHops();
      const targetIndex = Math.max(0, parts.length - hops);
      const selected = sanitizeIpToken(parts[targetIndex]);
      if (selected) return selected;
    }
  }

  const realIp = sanitizeIpToken(headers.get('x-real-ip'));
  if (realIp) return realIp;
  warnOnce(
    'missing-proxy-header:x-forwarded-for',
    '[Rate Limit] NEXTSTIAN_TRUST_PROXY=1 is enabled, but the request is missing a valid "x-forwarded-for" (or fallback "x-real-ip") header; falling back to direct bucket.',
  );
  return 'direct';
}

export function hasDistinctClientIp(ip: string): boolean {
  return ip !== 'direct';
}

/**
 * Read-only check against a rate-limit bucket without incrementing its counter.
 */
export function peekRateLimitBucket(
  key: string,
  max: number,
  windowSec: number,
  now = Date.now(),
): RateLimitResult {
  const store = getStore();
  const existing = store.get(key);

  if (!existing || now >= existing.resetAt) {
    if (existing) store.delete(key);
    return {
      allowed: true,
      remaining: Math.max(0, max),
      retryAfter: 0,
    };
  }

  if (existing.count >= max) {
    return {
      allowed: false,
      remaining: 0,
      retryAfter: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }

  return {
    allowed: true,
    remaining: Math.max(0, max - existing.count),
    retryAfter: 0,
  };
}

export function consumeRateLimitBucket(
  key: string,
  max: number,
  windowSec: number,
  now = Date.now(),
): RateLimitResult {
  const store = getStore();
  pruneStore(store, now);

  const windowMs = Math.max(1, windowSec) * 1000;
  const existing = store.get(key);

  if (!existing || now >= existing.resetAt) {
    store.set(key, { count: 1, resetAt: now + windowMs });
    return {
      allowed: true,
      remaining: Math.max(0, max - 1),
      retryAfter: 0,
    };
  }

  if (existing.count >= max) {
    return {
      allowed: false,
      remaining: 0,
      retryAfter: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }

  existing.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, max - existing.count),
    retryAfter: 0,
  };
}

export function clearRateLimitBucket(key: string): void {
  getStore().delete(key);
}

function resolveBucketKeys(input: RateLimitInput): {
  ipKey: string | null;
  pairKey: string | null;
} {
  const ip = resolveClientIp(input.headers);
  const distinctIp = hasDistinctClientIp(ip);
  const ipKey = distinctIp ? `${input.scope}:ip:${ip}` : null;
  const normalizedTarget = input.targetKey?.trim();
  const pairKey = normalizedTarget
    ? `${input.scope}:pair:${ip}:${normalizedTarget}`
    : !distinctIp
      ? `${input.scope}:pair:${ip}:__default__`
      : null;
  return { ipKey, pairKey };
}

/**
 * Synchronously checks and atomically reserves 1 quota slot across all applicable buckets
 * BEFORE any async credential/token verification runs, preventing concurrent burst bypasses
 * (e.g. 24+ parallel `Promise.all` requests racing past scrypt/DB checks).
 *
 * - On verification **success**: call `release()` to refund the reserved slot (or
 *   `resetSuccess()` to refund AND clear prior failures on the `(source, target)` bucket).
 * - On verification **failure** (or error): do not release — the reserved slot remains
 *   recorded as a failure.
 */
export function reserveRateLimit(input: RateLimitInput): RateLimitReservation {
  const rule = DEFAULT_RULES[input.scope];
  const now = Date.now();
  const store = getStore();
  pruneStore(store, now);

  const { ipKey, pairKey } = resolveBucketKeys(input);
  const buckets: Array<{ key: string; max: number; windowSec: number }> = [];
  if (ipKey) {
    buckets.push({ key: ipKey, max: rule.ipMax, windowSec: rule.ipWindowSec });
  }
  if (pairKey) {
    buckets.push({ key: pairKey, max: rule.pairMax, windowSec: rule.pairWindowSec });
  }

  const noop = () => {};
  if (buckets.length === 0) {
    return {
      allowed: true,
      remaining: rule.pairMax,
      retryAfter: 0,
      retryAfterSeconds: 0,
      release: noop,
      resetSuccess: noop,
    };
  }

  // Phase 1: check every bucket synchronously before mutating any counter.
  const peeks = buckets.map((bucket) =>
    peekRateLimitBucket(bucket.key, bucket.max, bucket.windowSec, now),
  );
  if (peeks.some((p) => !p.allowed)) {
    const retryAfter = Math.max(...peeks.filter((p) => !p.allowed).map((p) => p.retryAfter));
    return {
      allowed: false,
      remaining: 0,
      retryAfter,
      retryAfterSeconds: retryAfter,
      release: noop,
      resetSuccess: noop,
    };
  }

  // Phase 2: atomically increment each bucket and keep exact entry references for safe rollback.
  const reservedEntries: Array<{ key: string; entry: BucketEntry }> = [];
  const remainingValues: number[] = [];

  for (const bucket of buckets) {
    const windowMs = Math.max(1, bucket.windowSec) * 1000;
    const existing = store.get(bucket.key);
    if (!existing || now >= existing.resetAt) {
      const created: BucketEntry = { count: 1, resetAt: now + windowMs };
      store.set(bucket.key, created);
      reservedEntries.push({ key: bucket.key, entry: created });
      remainingValues.push(Math.max(0, bucket.max - 1));
    } else {
      existing.count += 1;
      reservedEntries.push({ key: bucket.key, entry: existing });
      remainingValues.push(Math.max(0, bucket.max - existing.count));
    }
  }

  let settled = false;
  const release = () => {
    if (settled) return;
    settled = true;
    const activeStore = getStore();
    for (const { key, entry } of reservedEntries) {
      if (activeStore.get(key) !== entry) continue;
      if (entry.count > 1) {
        entry.count -= 1;
      } else {
        activeStore.delete(key);
      }
    }
  };

  const resetSuccess = () => {
    release();
    if (pairKey) {
      clearRateLimitBucket(pairKey);
    }
  };

  return {
    allowed: true,
    remaining: Math.min(...remainingValues),
    retryAfter: 0,
    retryAfterSeconds: 0,
    release,
    resetSuccess,
  };
}

/**
 * Counts every anonymous client registration, successful or not: per client IP (or one shared
 * bucket without a trusted proxy), then against a process-wide ceiling for rotating sources.
 */
export function reserveOAuthRegistration(headers: Headers): RateLimitResult {
  const perSource = reserveRateLimit({ scope: 'oauth_register', headers });
  if (!perSource.allowed) return perSource;
  const overall = consumeRateLimitBucket(
    'oauth_register:global',
    OAUTH_REGISTER_GLOBAL_MAX,
    DEFAULT_RULES.oauth_register.ipWindowSec,
  );
  if (!overall.allowed) perSource.release();
  return overall.allowed ? perSource : overall;
}

/** Counts every pairing-code request, per source and against a process-wide ceiling. */
export function reserveDeviceAuthorization(headers: Headers): RateLimitResult {
  const perSource = reserveRateLimit({ scope: 'device_request', headers });
  if (!perSource.allowed) return perSource;
  const overall = consumeRateLimitBucket(
    'device_request:global',
    DEVICE_REQUEST_GLOBAL_MAX,
    DEFAULT_RULES.device_request.ipWindowSec,
  );
  if (!overall.allowed) perSource.release();
  return overall.allowed ? perSource : overall;
}

/**
 * Checks whether the caller is currently rate-limited without incrementing counters.
 */
export function checkRateLimit(input: RateLimitInput): RateLimitResult {
  const rule = DEFAULT_RULES[input.scope];
  const now = Date.now();
  const { ipKey, pairKey } = resolveBucketKeys(input);

  const results: RateLimitResult[] = [];
  if (ipKey) {
    results.push(peekRateLimitBucket(ipKey, rule.ipMax, rule.ipWindowSec, now));
  }
  if (pairKey) {
    results.push(peekRateLimitBucket(pairKey, rule.pairMax, rule.pairWindowSec, now));
  }

  if (results.length === 0) {
    return { allowed: true, remaining: rule.pairMax, retryAfter: 0 };
  }

  const allowed = results.every((r) => r.allowed);
  return {
    allowed,
    remaining: Math.min(...results.map((r) => r.remaining)),
    retryAfter: allowed ? 0 : Math.max(...results.map((r) => r.retryAfter)),
  };
}

/**
 * Records a failed authentication/setup/invitation attempt against the applicable buckets.
 */
export function recordRateLimitFailure(input: RateLimitInput): RateLimitResult {
  const rule = DEFAULT_RULES[input.scope];
  const now = Date.now();
  const { ipKey, pairKey } = resolveBucketKeys(input);

  const results: RateLimitResult[] = [];
  if (ipKey) {
    results.push(consumeRateLimitBucket(ipKey, rule.ipMax, rule.ipWindowSec, now));
  }
  if (pairKey) {
    results.push(consumeRateLimitBucket(pairKey, rule.pairMax, rule.pairWindowSec, now));
  }

  if (results.length === 0) {
    return { allowed: true, remaining: rule.pairMax, retryAfter: 0 };
  }

  const allowed = results.every((r) => r.allowed);
  return {
    allowed,
    remaining: Math.min(...results.map((r) => r.remaining)),
    retryAfter: allowed ? 0 : Math.max(...results.map((r) => r.retryAfter)),
  };
}

/**
 * Clears the per-`(source, target)` failure counter after a successful authentication.
 */
export function clearRateLimitFailure(input: RateLimitInput): void {
  const { pairKey } = resolveBucketKeys(input);
  if (pairKey) {
    clearRateLimitBucket(pairKey);
  }
}

export function rateLimitResponse(retryAfter: number): Response {
  const safeRetryAfter = Math.max(1, Math.ceil(retryAfter));
  return Response.json(
    {
      error: 'too_many_requests',
      message: 'Too many requests. Please try again later.',
      retryAfter: safeRetryAfter,
      retryAfterSeconds: safeRetryAfter,
    },
    {
      status: 429,
      headers: {
        'Retry-After': String(safeRetryAfter),
        'Cache-Control': 'private, no-store',
      },
    },
  );
}

/**
 * Better Auth `rateLimit.customStorage` adapter backed by the shared rate-limit store
 * so `resetRateLimitsForTests()` resets Better Auth endpoints too.
 */
export function createBetterAuthRateLimitStorage() {
  return {
    async consume(key: string, rule: { window: number; max: number }) {
      const result = consumeRateLimitBucket(`ba:${key}`, rule.max, rule.window);
      return {
        allowed: result.allowed,
        retryAfter: result.allowed ? null : result.retryAfter,
      };
    },
  };
}

/** Clears all rate limit buckets and deduplicated warning state (for unit/integration tests). */
export function resetRateLimitsForTests(): void {
  getStore().clear();
  getWarnedKeys().clear();
}
