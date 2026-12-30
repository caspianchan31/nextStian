import { subscribe } from 'node:diagnostics_channel';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { startRequestSpan } from '../telemetry/trace';
import { incrementCounter, metricsStore, observeDuration } from './registry';
import { HTTP_METHODS, routeGroup } from './routes';

export { routeGroup };

const EVENT_LOOP_WINDOW_MS = 60_000;

function onRequestStart(message: unknown): void {
  const { request, response } = message as { request: IncomingMessage; response: ServerResponse };
  const started = performance.now();
  const method = HTTP_METHODS.has(request.method ?? '') ? request.method! : 'OTHER';
  const route = routeGroup(request.url ?? '/');
  const traceparent = request.headers.traceparent;
  const span = startRequestSpan(method, route, typeof traceparent === 'string' ? traceparent : undefined);
  const { inFlight } = metricsStore();
  inFlight.http += 1;
  response.once('close', () => {
    inFlight.http -= 1;
    span?.end(response.writableFinished ? response.statusCode : null);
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
