export type RateLimitScope = 'login' | 'setup' | 'invite_verify' | 'invite_accept';

export interface RateLimitRule {
  ipMax: number;
  ipWindowSec: number;
  targetMax: number;
  targetWindowSec: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfter: number;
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
    targetMax: 5,
    targetWindowSec: 60,
  },
  setup: {
    ipMax: 5,
    ipWindowSec: 60,
    targetMax: 5,
    targetWindowSec: 60,
  },
  invite_verify: {
    ipMax: 15,
    ipWindowSec: 60,
    targetMax: 8,
    targetWindowSec: 60,
  },
  invite_accept: {
    ipMax: 10,
    ipWindowSec: 60,
    targetMax: 5,
    targetWindowSec: 60,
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

function sanitizeIpToken(raw: string | null): string | null {
  if (!raw) return null;
  const first = raw.split(',')[0]?.trim().toLowerCase() ?? '';
  if (!first || first.length > 64) return null;
  if (/[\s\u0000-\u001f]/.test(first)) return null;
  if (!/^[a-f0-9:.\-[\]]+$/i.test(first)) return null;
  return first;
}

/**
 * Resolves the client IP bucket key.
 * When `NEXTSTIAN_TRUST_PROXY` is not `'1'`, always returns `'direct'` so attackers
 * cannot bypass rate limits by rotating `X-Forwarded-For` or `X-Real-IP`.
 */
export function resolveClientIp(headers: Headers): string {
  if (!isTrustProxyEnabled()) {
    return 'direct';
  }
  const forwarded = sanitizeIpToken(headers.get('x-forwarded-for'));
  if (forwarded) return forwarded;
  const realIp = sanitizeIpToken(headers.get('x-real-ip'));
  if (realIp) return realIp;
  return 'direct';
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

/**
 * Enforces independent dual-dimension rate limiting:
 * 1. Trusted client IP dimension (ignores `X-Forwarded-For` unless `NEXTSTIAN_TRUST_PROXY=1`).
 * 2. Target/account dimension (normalized email, `setup:global`, or invitation token hash).
 *
 * Even if an attacker rotates IPs behind a proxy, the target dimension still trips `429`.
 * Even if an attacker rotates target emails without a proxy, the `'direct'` IP bucket still trips `429`.
 */
export function checkRateLimit(input: {
  scope: RateLimitScope;
  headers: Headers;
  targetKey?: string;
}): RateLimitResult {
  const rule = DEFAULT_RULES[input.scope];
  const now = Date.now();
  const ip = resolveClientIp(input.headers);

  const ipResult = consumeRateLimitBucket(`${input.scope}:ip:${ip}`, rule.ipMax, rule.ipWindowSec, now);

  if (!input.targetKey) {
    return ipResult;
  }

  const targetResult = consumeRateLimitBucket(
    `${input.scope}:target:${input.targetKey}`,
    rule.targetMax,
    rule.targetWindowSec,
    now,
  );

  const allowed = ipResult.allowed && targetResult.allowed;
  return {
    allowed,
    remaining: Math.min(ipResult.remaining, targetResult.remaining),
    retryAfter: allowed ? 0 : Math.max(ipResult.retryAfter, targetResult.retryAfter),
  };
}

export function rateLimitResponse(retryAfter: number): Response {
  const safeRetryAfter = Math.max(1, Math.ceil(retryAfter));
  return Response.json(
    {
      error: 'too_many_requests',
      message: 'Too many requests. Please try again later.',
      retryAfter: safeRetryAfter,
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
