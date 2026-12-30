import type { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import { observeDuration } from './registry';

type Driver = 'postgres' | 'pglite';
type AnyFunction = (this: unknown, ...args: any[]) => any;

const globalPools = globalThis as typeof globalThis & { __nextstianMetricsPools?: Set<Pool> };

function record(driver: Driver, started: number, outcome: 'ok' | 'error'): void {
  observeDuration(
    'nextstian_db_query_duration_seconds',
    { driver, outcome },
    (performance.now() - started) / 1000,
  );
}

/** Times `target[method]` in both promise and callback form without reading its arguments. */
function timeMethod(target: object, method: 'query' | 'exec', driver: Driver): void {
  const holder = target as Record<string, unknown>;
  const original = holder[method];
  if (typeof original !== 'function') return;
  holder[method] = function timed(this: unknown, ...args: any[]) {
    const started = performance.now();
    const callback = args[args.length - 1];
    if (typeof callback === 'function') {
      args[args.length - 1] = function (this: unknown, error: unknown, ...rest: unknown[]) {
        record(driver, started, error ? 'error' : 'ok');
        return (callback as AnyFunction).call(this, error, ...rest);
      };
      return (original as AnyFunction).apply(this, args);
    }
    const result = (original as AnyFunction).apply(this, args);
    if (typeof result?.then !== 'function') return result;
    return result.then(
      (value: unknown) => {
        record(driver, started, 'ok');
        return value;
      },
      (error: unknown) => {
        record(driver, started, 'error');
        throw error;
      },
    );
  };
}

/** `pool.query` and transactions both go through `client.query`, so wrap each new client once. */
export function instrumentPgPool(pool: Pool): Pool {
  (globalPools.__nextstianMetricsPools ??= new Set()).add(pool);
  pool.on('connect', (client) => timeMethod(client, 'query', 'postgres'));
  return pool;
}

export function instrumentPglite(pglite: PGlite): PGlite {
  timeMethod(pglite, 'query', 'pglite');
  timeMethod(pglite, 'exec', 'pglite');
  const transaction = pglite.transaction.bind(pglite);
  pglite.transaction = ((callback: Parameters<PGlite['transaction']>[0]) =>
    transaction((tx) => {
      timeMethod(tx, 'query', 'pglite');
      timeMethod(tx, 'exec', 'pglite');
      return callback(tx);
    })) as PGlite['transaction'];
  return pglite;
}

export function pgPoolStats(): { total: number; idle: number; waiting: number } | null {
  const pools = globalPools.__nextstianMetricsPools;
  if (!pools) return null;
  const stats = { total: 0, idle: 0, waiting: 0 };
  for (const pool of pools) {
    if (pool.ended) {
      pools.delete(pool);
      continue;
    }
    stats.total += pool.totalCount;
    stats.idle += pool.idleCount;
    stats.waiting += pool.waitingCount;
  }
  return pools.size > 0 ? stats : null;
}
