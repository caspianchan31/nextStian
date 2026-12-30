import { EventEmitter, once } from 'node:events';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { GET as metricsRoute } from '@/app/api/admin/metrics/route';
import { POST as setupRoute } from '@/app/api/auth/setup/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { issueKey } from '@/lib/auth/keys';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { createUserPrincipal } from '@/lib/auth/types';
import { closeDb, createPgPool, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { instrumentPgPool, pgPoolStats } from '@/lib/metrics/db';
import { renderMetrics } from '@/lib/metrics/exposition';
import { resetMetricsForTests, timeRender } from '@/lib/metrics/registry';
import { routeGroup, startRuntimeMetrics } from '@/lib/metrics/runtime';

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'NEXTSTIAN_SETUP_TOKEN',
  'NEXTSTIAN_SKIP_STARTER_SEED',
  'NEXTSTIAN_METRICS_TOKEN',
] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
const METRICS_TOKEN = 'metrics-scrape-token-0123456789abcdef';

function metricsRequest(headers: Record<string, string> = {}) {
  return new Request('http://127.0.0.1:3000/api/admin/metrics', {
    headers: { host: '127.0.0.1:3000', ...headers },
  });
}

async function createOwner(): Promise<{ cookie: string; id: string }> {
  const response = await setupRoute(
    new Request('http://127.0.0.1:3000/api/auth/setup', {
      method: 'POST',
      headers: { host: '127.0.0.1:3000', 'content-type': 'application/json' },
      body: JSON.stringify({
        setupToken: 'metrics-test-setup-token-20261229',
        email: 'metrics-owner@example.com',
        name: 'Metrics Owner',
        password: 'OwnerPassword123!',
      }),
    }),
  );
  expect(response.status).toBe(201);
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const db = await ensureDbReady();
  const [owner] = await db.select({ id: schema.user.id }).from(schema.user);
  return { cookie, id: owner.id };
}

function sampleValue(output: string, series: string): number {
  const line = output.split('\n').find((candidate) => candidate.startsWith(`${series} `));
  return line ? Number(line.slice(series.length + 1)) : 0;
}

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] ??= process.env[key];
    delete process.env[key];
  }
  process.env.BETTER_AUTH_SECRET = 'metrics-test-secret-nextstian-v12-20261229';
  process.env.NEXTSTIAN_SETUP_TOKEN = 'metrics-test-setup-token-20261229';
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  resetAuthCache();
  resetRateLimitsForTests();
  await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
  resetMetricsForTests();
}, 30_000);

afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await closeDb();
});

describe('metrics endpoint access', () => {
  it('rejects anonymous callers and any bearer token while no scrape token is configured', async () => {
    expect((await metricsRoute(metricsRequest())).status).toBe(401);
    expect((await metricsRoute(metricsRequest({ authorization: `Bearer ${METRICS_TOKEN}` }))).status).toBe(401);
    process.env.NEXTSTIAN_METRICS_TOKEN = 'too-short';
    expect((await metricsRoute(metricsRequest({ authorization: 'Bearer too-short' }))).status).toBe(401);
  });

  it('accepts only the exact configured scrape token', async () => {
    process.env.NEXTSTIAN_METRICS_TOKEN = METRICS_TOKEN;
    const response = await metricsRoute(metricsRequest({ authorization: `Bearer ${METRICS_TOKEN}` }));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('content-type')).toContain('text/plain; version=0.0.4');
    const body = await response.text();
    expect(body).toContain('nextstian_nodejs_heap_size_limit_bytes ');
    expect(body).not.toContain(METRICS_TOKEN);
    expect((await metricsRoute(metricsRequest({ authorization: `Bearer ${METRICS_TOKEN}x` }))).status).toBe(401);
    expect((await metricsRoute(metricsRequest())).status).toBe(401);
  });

  it('applies the host and cross-site guard before the scrape token', async () => {
    process.env.NEXTSTIAN_METRICS_TOKEN = METRICS_TOKEN;
    const authorization = `Bearer ${METRICS_TOKEN}`;
    expect((await metricsRoute(metricsRequest({ authorization, host: 'evil.example' }))).status).toBe(403);
    expect((await metricsRoute(metricsRequest({ authorization, origin: 'https://evil.example' }))).status).toBe(403);
  });

  it('allows owner sessions and rejects members and API keys', async () => {
    const owner = await createOwner();
    expect((await metricsRoute(metricsRequest({ cookie: owner.cookie }))).status).toBe(200);

    const issued = await issueKey(
      createUserPrincipal({ id: owner.id, email: 'metrics-owner@example.com', name: 'Metrics Owner', role: 'owner' }),
      { name: 'scraper', scopes: ['read'], pathPrefixes: ['*'] },
    );
    expect((await metricsRoute(metricsRequest({ authorization: `Bearer ${issued.token}` }))).status).toBe(401);

    const db = await ensureDbReady();
    await db.update(schema.user).set({ role: 'member' });
    expect((await metricsRoute(metricsRequest({ cookie: owner.cookie }))).status).toBe(403);
  });
});

describe('metrics collection', () => {
  it('counts queries, including failures and transactions, without recording SQL or parameters', async () => {
    const db = await ensureDbReady();
    resetMetricsForTests();
    await db.execute(sql`SELECT ${'secret-query-parameter'}::text`);
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 2`);
    });
    await expect(db.execute(sql`SELECT * FROM secret_missing_table`)).rejects.toThrow();

    const output = renderMetrics();
    const count = 'nextstian_db_query_duration_seconds_count';
    expect(sampleValue(output, `${count}{driver="pglite",outcome="ok"}`)).toBeGreaterThanOrEqual(2);
    expect(sampleValue(output, `${count}{driver="pglite",outcome="error"}`)).toBe(1);
    expect(output).not.toMatch(/secret|SELECT/);
  });

  it('times pg clients in promise and callback form and reports pool saturation', async () => {
    const pool = Object.assign(new EventEmitter(), { totalCount: 5, idleCount: 1, waitingCount: 3, ended: false });
    instrumentPgPool(pool as unknown as Pool);
    const client = {
      query(text: string, callback?: (error: Error | null, result?: string) => void) {
        const failure = text === 'fail' ? new Error('secret-driver-detail') : null;
        if (callback) return void callback(failure, 'rows');
        return failure ? Promise.reject(failure) : Promise.resolve('rows');
      },
    };
    pool.emit('connect', client);

    await expect(client.query('ok')).resolves.toBe('rows');
    await expect(client.query('fail')).rejects.toThrow('secret-driver-detail');
    const callbackResult = await new Promise((resolve) => client.query('ok', (_error, result) => resolve(result)));
    expect(callbackResult).toBe('rows');

    const output = renderMetrics();
    const count = 'nextstian_db_query_duration_seconds_count';
    expect(sampleValue(output, `${count}{driver="postgres",outcome="ok"}`)).toBe(2);
    expect(sampleValue(output, `${count}{driver="postgres",outcome="error"}`)).toBe(1);
    expect(output).toContain('nextstian_db_pool_connections{state="waiting"} 3');
    expect(output).not.toContain('secret-driver-detail');
    pool.ended = true;
    expect(pgPoolStats()).toBeNull();
  });

  it.skipIf(!process.env.DATABASE_URL)('counts queries issued through a real PostgreSQL pool', async () => {
    const pool = createPgPool(process.env.DATABASE_URL!, { max: 1 });
    try {
      resetMetricsForTests();
      await pool.query('SELECT 1');
      const client = await pool.connect();
      try {
        await client.query('SELECT 2');
      } finally {
        client.release();
      }
      expect(renderMetrics()).toContain('nextstian_db_pool_connections{state="total"} 1');
      await expect(pool.query('SELECT * FROM metrics_missing_table')).rejects.toThrow();

      const output = renderMetrics();
      const count = 'nextstian_db_query_duration_seconds_count';
      expect(sampleValue(output, `${count}{driver="postgres",outcome="ok"}`)).toBe(2);
      expect(sampleValue(output, `${count}{driver="postgres",outcome="error"}`)).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it('times renders and keeps source and error text out of the output', async () => {
    await timeRender('md', async () => 'secret document body');
    await expect(
      timeRender('mdx', async () => {
        throw new Error('secret parse failure');
      }),
    ).rejects.toThrow('secret parse failure');

    const output = renderMetrics();
    expect(output).toContain('nextstian_render_duration_seconds_count{format="md",outcome="ok"} 1');
    expect(output).toContain('nextstian_render_duration_seconds_count{format="mdx",outcome="error"} 1');
    expect(output).toContain('nextstian_renders_in_flight 0');
    expect(output).not.toContain('secret');
  });

  it('observes real HTTP requests by route group only and counts client aborts', async () => {
    startRuntimeMetrics();
    startRuntimeMetrics();
    let server: Server | undefined;
    try {
      let hangingReceived: (closed: { done: Promise<unknown> }) => void;
      const hanging = new Promise<{ done: Promise<unknown> }>((resolve) => {
        hangingReceived = resolve;
      });
      server = createServer((incoming, response) => {
        if (incoming.url?.startsWith('/api/search')) {
          hangingReceived({ done: once(response, 'close') });
          return;
        }
        response.statusCode = incoming.url?.startsWith('/invite') ? 404 : 200;
        response.end('ok');
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as { port: number };
      const origin = `http://127.0.0.1:${port}`;

      for (const path of [
        '/invite/secret-invite-token',
        '/api/assets/upload/secret-upload-token',
        '/docs/main/secret-page-title?code=secret-code',
      ]) {
        await (await fetch(`${origin}${path}`)).text();
      }

      const aborted = httpRequest(`${origin}/api/search?q=secret-search`);
      aborted.on('error', () => undefined);
      aborted.end();
      const { done } = await hanging;
      expect(renderMetrics()).toContain('nextstian_http_requests_in_flight 1');
      aborted.destroy();
      await done;

      const output = renderMetrics();
      const count = 'nextstian_http_request_duration_seconds_count';
      expect(sampleValue(output, `${count}{method="GET",route="page_other",status="4xx"}`)).toBe(1);
      expect(sampleValue(output, `${count}{method="GET",route="api_assets",status="2xx"}`)).toBe(1);
      expect(sampleValue(output, `${count}{method="GET",route="docs",status="2xx"}`)).toBe(1);
      expect(output).toContain('nextstian_http_requests_aborted_total{method="GET",route="api_search"} 1');
      expect(output).toContain('nextstian_http_requests_in_flight 0');
      expect(output).toContain('nextstian_nodejs_eventloop_delay_seconds{stat="p99"}');
      expect(output).not.toContain('secret');
    } finally {
      server?.closeAllConnections();
      server?.close();
    }
  });

  it('maps unknown paths to a fixed group', () => {
    expect(routeGroup('/docs/main/a.md')).toBe('llms');
    expect(routeGroup('/llms.mdx/docs/main/a.md')).toBe('llms');
    expect(routeGroup('/.well-known/oauth-protected-resource')).toBe('oauth');
    expect(routeGroup('/api/admin/metrics')).toBe('api_metrics');
    expect(routeGroup('/anything/at/all')).toBe('page_other');
  });
});
