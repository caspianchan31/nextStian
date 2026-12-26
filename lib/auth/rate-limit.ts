export type RateLimitScope = 'login' | 'setup' | 'invite_verify' | 'invite_accept';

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
};

const globalRateLimit = globalThis as typeof globalThis & {
  __nextstianRateLimitStore?: Map<string, BucketEntry>;
};

function getStore(): Map<string, BucketEntry> {
  return (globalRateLimit.__nextstianRateLimitStore ??= new Map());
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
 * - When `NEXTSTIAN_TRUST_PROXY=1`, extracts the rightmost `NEXTSTIAN_TRUST_PROXY_HOPS`-th
 *   entry from `X-Forwarded-For` (preventing left-side spoofing like `<fake>, <real>`),
 *   falling back to `X-Real-IP`, then `'direct'`.
 */
export function resolveClientIp(headers: Headers): string {
  if (!isTrustProxyEnabled()) {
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
 * Checks whether the caller is currently rate-limited without incrementing counters.
 *
 * Strategy:
 * - Strict per-IP bucket (`ipMax`) is ONLY enforced when a distinct trusted client IP
 *   is available (`NEXTSTIAN_TRUST_PROXY=1`), so random-email floods in default direct
 *   mode never exhaust a shared `'direct'` bucket and lock out legitimate administrators.
 * - Per-`(source, target)` bucket (`pairMax`) protects each target against brute-force
 *   from that source without letting one attacker IP lock out an owner on a different IP.
 * - Call `recordRateLimitFailure()` ONLY on failed attempts and `clearRateLimitFailure()`
 *   on successful authentication so valid requests never accumulate rate-limit debt.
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

/** Clears all rate limit buckets (for unit/integration tests). */
export function resetRateLimitsForTests(): void {
  getStore().clear();
}
