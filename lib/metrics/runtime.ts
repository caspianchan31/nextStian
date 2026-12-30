import { subscribe } from 'node:diagnostics_channel';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { incrementCounter, metricsStore, observeDuration } from './registry';

const EVENT_LOOP_WINDOW_MS = 60_000;
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

const ROUTE_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['/_next', 'static'],
  ['/api/mcp', 'api_mcp'],
  ['/api/oauth', 'oauth'],
  ['/.well-known', 'oauth'],
  ['/api/auth', 'api_auth'],
  ['/api/admin/metrics', 'api_metrics'],
  ['/api/admin', 'api_admin'],
  ['/api/v1', 'api_v1'],
  ['/api/search', 'api_search'],
  ['/api/health', 'api_health'],
  ['/api/spaces', 'api_assets'],
  ['/api/assets', 'api_assets'],
  ['/api', 'api_other'],
  ['/llms.txt', 'llms'],
  ['/llms-full.txt', 'llms'],
  ['/llms.mdx', 'llms'],
  ['/docs.md', 'llms'],
  ['/docs', 'docs'],
];

/** Maps a request URL to a fixed route group. Paths carry tokens and page titles, so never label with them. */
export function routeGroup(url: string): string {
  const path = url.split('?', 1)[0];
  if (path.startsWith('/docs/') && path.endsWith('.md')) return 'llms';
  const match = ROUTE_PREFIXES.find(([prefix]) => path === prefix || path.startsWith(`${prefix}/`));
  return match ? match[1] : 'page_other';
}

function onRequestStart(message: unknown): void {
  const { request, response } = message as { request: IncomingMessage; response: ServerResponse };
  const started = performance.now();
  const method = METHODS.has(request.method ?? '') ? request.method! : 'OTHER';
  const route = routeGroup(request.url ?? '/');
  const { inFlight } = metricsStore();
  inFlight.http += 1;
  response.once('close', () => {
    inFlight.http -= 1;
    if (!response.writableFinished) {
      incrementCounter('nextstian_http_requests_aborted_total', { method, route });
      return;
    }
    const statusClass = Math.floor(response.statusCode / 100);
    observeDuration(
      'nextstian_http_request_duration_seconds',
      { method, route, status: statusClass >= 1 && statusClass <= 5 ? `${statusClass}xx` : 'other' },
      (performance.now() - started) / 1000,
    );
  });
}

interface EventLoopDelay {
  p50: number;
  p99: number;
  max: number;
}

const globalRuntime = globalThis as typeof globalThis & {
  __nextstianMetricsRuntime?: { eventLoopDelay: () => EventLoopDelay };
};

export function startRuntimeMetrics(): void {
  if (globalRuntime.__nextstianMetricsRuntime) return;
  subscribe('http.server.request.start', onRequestStart);

  const monitor = monitorEventLoopDelay({ resolution: 20 });
  monitor.enable();
  const read = (): EventLoopDelay => ({
    p50: monitor.count ? monitor.percentile(50) / 1e9 : 0,
    p99: monitor.count ? monitor.percentile(99) / 1e9 : 0,
    max: monitor.count ? monitor.max / 1e9 : 0,
  });
  let completed: EventLoopDelay | null = null;
  setInterval(() => {
    completed = read();
    monitor.reset();
  }, EVENT_LOOP_WINDOW_MS).unref();
  globalRuntime.__nextstianMetricsRuntime = { eventLoopDelay: () => completed ?? read() };
}

export function eventLoopDelay(): EventLoopDelay | null {
  return globalRuntime.__nextstianMetricsRuntime?.eventLoopDelay() ?? null;
}
