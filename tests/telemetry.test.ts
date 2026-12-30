import { EventEmitter, once } from 'node:events';
import { Agent, createServer, request as httpRequest, type Server } from 'node:http';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema } from '@/lib/db';
import { createDocsMcpServer } from '@/lib/mcp/server';
import { instrumentPgPool } from '@/lib/metrics/db';
import { renderMetrics } from '@/lib/metrics/exposition';
import { incrementCounter, observeDuration, resetMetricsForTests } from '@/lib/metrics/registry';
import { startRuntimeMetrics } from '@/lib/metrics/runtime';
import {
  flushMetrics,
  flushSpans,
  instrumentSearch,
  resetTelemetryForTests,
  startTelemetry,
  withSpan,
} from '@/lib/telemetry';
import { activeSpanContext } from '@/lib/telemetry/trace';
import { deliverWebhook, setWebhookTestTransportForTests } from '@/lib/webhooks/dispatcher';

const ENV_KEYS = [
  'NEXTSTIAN_OTEL_ENABLED',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_METRICS_ENDPOINT',
  'OTEL_EXPORTER_OTLP_HEADERS',
  'OTEL_SERVICE_NAME',
  'OTEL_TRACES_SAMPLER',
  'OTEL_BSP_SCHEDULE_DELAY',
  'OTEL_METRIC_EXPORT_INTERVAL',
  'NEXTSTIAN_SKIP_STARTER_SEED',
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const BODY_MARKER = 'tm-body-7f3a';
const QUERY_MARKER = 'tm-query-9b1c';
const PATH_MARKER = 'tm-path-2d4e';
const HEADER_SECRET = 'tm-collector-secret-5a6b';

interface Received {
  url: string;
  authorization?: string;
  body: string;
}

interface ExportedSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Record<string, unknown>;
  status: { code?: number };
}

let collector: Server;
let endpoint: string;
let received: Received[];
let collectorStatus: number;

function enable(): void {
  process.env.NEXTSTIAN_OTEL_ENABLED = '1';
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT = endpoint;
}

function exportedSpans(): ExportedSpan[] {
  return received
    .filter((entry) => entry.url.endsWith('/v1/traces'))
    .flatMap((entry) => JSON.parse(entry.body).resourceSpans[0].scopeSpans[0].spans)
    .map((span) => ({
      ...span,
      attributes: Object.fromEntries(
        span.attributes.map(({ key, value }: { key: string; value: Record<string, unknown> }) => [
          key,
          Object.values(value)[0],
        ]),
      ),
    }));
}

beforeEach(async () => {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  process.env.OTEL_BSP_SCHEDULE_DELAY = '600000';
  received = [];
  collectorStatus = 200;
  collector = createServer((incoming, response) => {
    let body = '';
    incoming.setEncoding('utf8');
    incoming.on('data', (chunk) => (body += chunk));
    incoming.on('end', () => {
      received.push({ url: incoming.url!, authorization: incoming.headers.authorization, body });
      response.writeHead(collectorStatus, collectorStatus === 302 ? { location: '/elsewhere' } : {});
      response.end('{}');
    });
  });
  collector.listen(0, '127.0.0.1');
  await once(collector, 'listening');
  endpoint = `http://127.0.0.1:${(collector.address() as { port: number }).port}/otlp/`;
  resetMetricsForTests();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await resetTelemetryForTests();
  collector.closeAllConnections();
  collector.close();
});

afterAll(async () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  await closeDb();
});

describe('telemetry export switch', () => {
  it('sends nothing unless both the opt-in flag and a valid endpoint are set', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = `${endpoint}v1/traces`;
    process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT = `${endpoint}v1/metrics`;
    const settings: Array<Record<string, string>> = [
      {},
      { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint },
      { NEXTSTIAN_OTEL_ENABLED: '1' },
      { NEXTSTIAN_OTEL_ENABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: endpoint },
      { NEXTSTIAN_OTEL_ENABLED: '1', OTEL_EXPORTER_OTLP_ENDPOINT: 'collector:4318' },
    ];
    for (const setting of settings) {
      delete process.env.NEXTSTIAN_OTEL_ENABLED;
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      Object.assign(process.env, setting);
      startTelemetry();
      await instrumentSearch(
        'http',
        async () => {
          expect(activeSpanContext()).toBeUndefined();
          return 1;
        },
        (count) => count,
      );
      await flushSpans();
      await flushMetrics();
    }
    expect(received).toEqual([]);
    expect(renderMetrics()).toContain('nextstian_search_duration_seconds_count{surface="http",outcome="ok"} 5');
  });
});

describe('trace export', () => {
  it('continues an inbound traceparent and nests search and query spans under the request', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    enable();
    startRuntimeMetrics();
    const app = createServer((incoming, response) => {
      void instrumentSearch(
        'http',
        async () => {
          await db.execute(sql`SELECT ${BODY_MARKER}::text`);
          return [1, 2];
        },
        (hits) => hits.length,
      ).then(() => response.end('ok'));
    });
    app.listen(0, '127.0.0.1');
    await once(app, 'listening');
    const { port } = app.address() as { port: number };
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const get = (headers: Record<string, string>) =>
      new Promise<void>((resolve, reject) => {
        httpRequest(
          { host: '127.0.0.1', port, path: `/api/search?query=${QUERY_MARKER}`, headers, agent },
          (response) => response.resume().on('end', resolve),
        )
          .on('error', reject)
          .end();
      });
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const began = BigInt(Date.now() - 1_000) * 1_000_000n;
    try {
      await get({ traceparent: `00-${traceId}-00f067aa0ba902b7-01` });
      await get({});
      await get({ traceparent: `00-${'0'.repeat(32)}-00f067aa0ba902b7-01` });
      await get({ traceparent: `00-${traceId}-b7ad6b7169203331-00` });
    } finally {
      agent.destroy();
      app.closeAllConnections();
      app.close();
    }
    await flushSpans();

    const spans = exportedSpans();
    const finished = BigInt(Date.now() + 1_000) * 1_000_000n;
    expect(received[0].url).toBe('/otlp/v1/traces');
    const [{ resource }] = JSON.parse(received[0].body).resourceSpans;
    expect(resource.attributes.map((attribute: { key: string }) => attribute.key).sort()).toEqual([
      'service.instance.id',
      'service.name',
      'service.version',
    ]);
    for (const span of spans) {
      expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(BigInt(span.startTimeUnixNano)).toBeGreaterThan(began);
      expect(BigInt(span.endTimeUnixNano)).toBeLessThan(finished);
      expect(BigInt(span.endTimeUnixNano)).toBeGreaterThanOrEqual(BigInt(span.startTimeUnixNano));
    }
    const servers = spans.filter((span) => span.attributes['nextstian.route_group'] === 'api_search');
    expect(servers).toHaveLength(3);
    expect(spans.filter((span) => span.name === 'nextstian.search')).toHaveLength(3);
    expect(servers[0]).toMatchObject({
      name: 'nextstian.http.request',
      kind: 2,
      traceId,
      parentSpanId: '00f067aa0ba902b7',
      attributes: { 'http.request.method': 'GET', 'http.response.status_code': 200, 'nextstian.outcome': 'ok' },
    });
    for (const fresh of servers.slice(1)) {
      expect(fresh.traceId).not.toBe(traceId);
      expect(fresh.parentSpanId).toBeUndefined();
    }

    for (const server of servers) {
      const search = spans.find((span) => span.name === 'nextstian.search' && span.parentSpanId === server.spanId)!;
      expect(search.traceId).toBe(server.traceId);
      expect(search.attributes['nextstian.search.result_count']).toBe(2);
      const query = spans.find((span) => span.name === 'nextstian.db.query' && span.parentSpanId === search.spanId)!;
      expect(query.traceId).toBe(server.traceId);
      expect(query.attributes).toMatchObject({ 'db.system.name': 'postgresql', 'nextstian.db.driver': 'pglite' });
    }
    const sent = received.map((entry) => entry.body).join('\n');
    expect(sent).not.toContain(BODY_MARKER);
    expect(sent).not.toContain(QUERY_MARKER);
    expect(sent).not.toContain('SELECT');
  });

  it('keeps document text, paths, queries and tokens out of MCP spans and metrics', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    const owner = createUserPrincipal({ id: 'u_tm', email: 'tm@example.com', name: 'Tm Owner', role: 'owner' });
    await db
      .insert(schema.user)
      .values({ id: 'u_tm', name: 'Tm Owner', email: 'tm@example.com', emailVerified: true, role: 'owner' });
    await db.insert(schema.spaceMembers).values({ spaceId: DEFAULT_SPACE_ID, userId: 'u_tm', role: 'owner' });
    enable();
    process.env.OTEL_EXPORTER_OTLP_HEADERS = `authorization=Bearer%20${HEADER_SECRET}`;

    const mcp = createDocsMcpServer(owner);
    const client = new Client({ name: 'telemetry-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcp.connect(serverTransport);
    await client.connect(clientTransport);
    const path = `${PATH_MARKER}.mdx`;
    const token = `sk_doc_${BODY_MARKER}`;
    const created = await client.callTool({
      name: 'create_doc',
      arguments: { space: 'main', path, title: `Title ${BODY_MARKER}`, content: `## Section\n\n${BODY_MARKER} ${token}` },
    });
    expect(created.isError).toBeFalsy();
    await client.callTool({ name: 'search_docs', arguments: { query: QUERY_MARKER, space: 'main' } });
    await client.callTool({ name: 'read_doc', arguments: { space: 'main', path: `missing-${PATH_MARKER}.mdx` } });
    await client.callTool({ name: QUERY_MARKER, arguments: {} }).catch(() => undefined);
    await client.readResource({ uri: `nextstian://main/missing-${PATH_MARKER}.mdx` }).catch(() => undefined);
    await client.getPrompt({ name: 'review_document', arguments: { path } });
    await client.close();
    await withSpan('nextstian.webhook.delivery', { 'nextstian.webhook.event': 'doc.updated' }, async (span) => {
      span.setAttribute('url.full', `https://hooks.example/${token}`);
      span.setAttribute('nextstian.webhook.event', token);
      span.fail(`connect refused ${token}`);
    });
    await expect(
      withSpan('nextstian.search', {}, async () => {
        throw new Error(token);
      }),
    ).rejects.toThrow(token);
    await flushSpans();
    await flushMetrics();

    const spans = exportedSpans();
    const calls = spans.filter((span) => span.name === 'nextstian.mcp.call');
    const tool = (name: string) => calls.find((span) => span.attributes['gen_ai.tool.name'] === name)!;
    expect(tool('create_doc').attributes['nextstian.outcome']).toBe('ok');
    expect(tool('read_doc')).toMatchObject({ attributes: { 'error.type': 'tool_error' }, status: { code: 2 } });
    expect(tool('_OTHER').attributes['nextstian.outcome']).toBe('error');
    expect(calls.find((span) => span.attributes['mcp.method.name'] === 'resources/read')!.status.code).toBe(2);
    expect(calls.some((span) => span.attributes['gen_ai.prompt.name'] === 'review_document')).toBe(true);
    const search = spans.find((span) => span.name === 'nextstian.search' && span.parentSpanId === tool('search_docs').spanId);
    expect(search?.attributes['nextstian.search.surface']).toBe('mcp');
    expect(spans.some((span) => span.name === 'nextstian.db.query' && span.parentSpanId === tool('create_doc').spanId)).toBe(true);
    expect(spans.find((span) => span.name === 'nextstian.webhook.delivery' && span.attributes['error.type'])!.attributes).toEqual({
      'nextstian.webhook.event': 'doc.updated',
      'error.type': '_OTHER',
      'nextstian.outcome': 'error',
    });

    expect(received.every((entry) => entry.authorization === `Bearer ${HEADER_SECRET}`)).toBe(true);
    expect(received.some((entry) => entry.url === '/otlp/v1/metrics')).toBe(true);
    const sent = received.map((entry) => entry.body).join('\n');
    for (const forbidden of [BODY_MARKER, QUERY_MARKER, PATH_MARKER, HEADER_SECRET, 'sk_doc_', 'SELECT', 'hooks.example']) {
      expect(sent).not.toContain(forbidden);
    }
    expect(renderMetrics()).not.toContain('tm-');
  });

  it('traces a real webhook delivery without its secret, URL or payload', async () => {
    const db = await resetDbForTests({ dataDir: 'memory://', forcePglite: true });
    const secret = `whsec_${'0123456789abcdef'.repeat(4)}`;
    const target = { webhookId: 'wh_tm', spaceId: DEFAULT_SPACE_ID, url: 'https://hooks.example/tm', secret };
    await db.insert(schema.webhooks).values({
      id: target.webhookId,
      spaceId: target.spaceId,
      name: 'Telemetry',
      url: target.url,
      secret,
      events: ['doc.updated'],
    });
    let delivered = '';
    const receiver = createServer((incoming, response) => {
      incoming.setEncoding('utf8');
      incoming.on('data', (chunk) => (delivered += chunk));
      incoming.on('end', () => response.writeHead(204).end());
    });
    receiver.listen(0, '127.0.0.1');
    await once(receiver, 'listening');
    const { port } = receiver.address() as { port: number };
    setWebhookTestTransportForTests((_request, send) =>
      send({ targetUrl: `http://127.0.0.1:${port}/hooks`, bypassSsrfForTestServer: true }),
    );
    enable();
    try {
      const delivery = await deliverWebhook({
        ...target,
        spaceSlug: 'main',
        event: 'doc.updated',
        actor: { type: 'system', id: null, name: 'system' },
        data: { title: BODY_MARKER },
      });
      expect(delivery.ok).toBe(true);
    } finally {
      setWebhookTestTransportForTests(null);
      receiver.closeAllConnections();
      receiver.close();
    }
    await flushSpans();
    await flushMetrics();

    expect(delivered).toContain(BODY_MARKER);
    const span = exportedSpans().find((entry) => entry.name === 'nextstian.webhook.delivery')!;
    expect(span.attributes).toEqual({
      'nextstian.webhook.event': 'doc.updated',
      'http.response.status_code': 204,
      'nextstian.outcome': 'ok',
    });
    const sent = received.map((entry) => entry.body).join('\n');
    for (const forbidden of [BODY_MARKER, 'whsec_', 'hooks.example', '/hooks']) {
      expect(sent).not.toContain(forbidden);
    }
  });

  it('keeps the caller context when a saturated pool hands a client over from another request', async () => {
    enable();
    const queued: Array<() => void> = [];
    const pool = Object.assign(new EventEmitter(), {
      totalCount: 0,
      idleCount: 0,
      waitingCount: 0,
      ended: true,
      connect(callback: () => void) {
        queued.push(callback);
      },
    });
    instrumentPgPool(pool as unknown as Pool);
    let expected: unknown;
    let actual: unknown;
    await withSpan('nextstian.search', {}, async () => {
      expected = activeSpanContext();
      pool.connect(() => {
        actual = activeSpanContext();
      });
    });
    await withSpan('nextstian.search', {}, async () => queued[0]());
    expect(actual).toBe(expected);
  });

  it('does not follow redirects and reports failures without the endpoint or headers', async () => {
    enable();
    process.env.OTEL_EXPORTER_OTLP_HEADERS = `authorization=Bearer%20${HEADER_SECRET}`;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (let index = 0; index < 3; index += 1) {
      await withSpan('nextstian.search', {}, async () => undefined);
    }

    collectorStatus = 302;
    await flushSpans();
    await flushMetrics();
    expect(received.map((entry) => entry.url)).toEqual(expect.arrayContaining(['/otlp/v1/traces', '/otlp/v1/metrics']));
    expect(received.map((entry) => entry.url)).not.toContain('/elsewhere');
    expect(renderMetrics()).toContain('nextstian_telemetry_spans_dropped_total{reason="export_failed"} 3');
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0]);
    expect(logged).toContain('HTTP 302');
    expect(logged).not.toContain(HEADER_SECRET);
    expect(logged).not.toContain('127.0.0.1');
  });
});

describe('metric export', () => {
  it('converts cumulative registry buckets into OTLP per-bucket counts', async () => {
    enable();
    process.env.OTEL_SERVICE_NAME = 'docs-prod';
    for (const seconds of [0.001, 0.02, 0.02, 100]) {
      observeDuration('nextstian_webhook_delivery_duration_seconds', { event: 'doc.updated', outcome: 'ok' }, seconds);
    }
    incrementCounter('nextstian_http_requests_aborted_total', { method: 'GET', route: 'docs' });
    await flushMetrics();

    const [resourceMetrics] = JSON.parse(received[0].body).resourceMetrics;
    expect(resourceMetrics.resource.attributes).toContainEqual({ key: 'service.name', value: { stringValue: 'docs-prod' } });
    expect(resourceMetrics.resource.attributes).toHaveLength(3);
    const metrics = Object.fromEntries(
      resourceMetrics.scopeMetrics[0].metrics.map((metric: { name: string }) => [metric.name, metric]),
    ) as Record<string, any>;
    const histogram = metrics.nextstian_webhook_delivery_duration_seconds.histogram;
    expect(histogram.aggregationTemporality).toBe(2);
    const [point] = histogram.dataPoints;
    expect(point.explicitBounds).toHaveLength(12);
    expect(point.bucketCounts).toEqual([1, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
    expect(point.count).toBe(4);
    expect(point.sum).toBeCloseTo(100.041);
    expect(point.attributes).toContainEqual({ key: 'event', value: { stringValue: 'doc.updated' } });
    expect(metrics.nextstian_http_requests_aborted_total.sum).toMatchObject({
      aggregationTemporality: 2,
      isMonotonic: true,
      dataPoints: [{ asInt: 1 }],
    });
  });
});
