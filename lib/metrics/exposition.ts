import { getHeapStatistics } from 'node:v8';
import { pgPoolStats } from './db';
import { COUNTERS, DURATION_BUCKETS, HISTOGRAMS, metricsStore } from './registry';
import { eventLoopDelay } from './runtime';

const START_TIME_SECONDS = Math.round(Date.now() / 1000 - process.uptime());

/** Renders the Prometheus text exposition format (version 0.0.4). */
export function renderMetrics(): string {
  const store = metricsStore();
  const lines: string[] = [];
  const header = (name: string, type: 'gauge' | 'counter' | 'histogram', help: string) => {
    lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
  };
  const gauge = (name: string, help: string, value: number) => {
    header(name, 'gauge', help);
    lines.push(`${name} ${value}`);
  };

  for (const [name, help] of Object.entries(HISTOGRAMS)) {
    header(name, 'histogram', help);
    for (const [labels, series] of store.histograms.get(name) ?? []) {
      DURATION_BUCKETS.forEach((bound, index) => {
        lines.push(`${name}_bucket{${labels},le="${bound}"} ${series.buckets[index]}`);
      });
      lines.push(
        `${name}_bucket{${labels},le="+Inf"} ${series.count}`,
        `${name}_sum{${labels}} ${series.sum}`,
        `${name}_count{${labels}} ${series.count}`,
      );
    }
  }
  for (const [name, help] of Object.entries(COUNTERS)) {
    header(name, 'counter', help);
    for (const [labels, value] of store.counters.get(name) ?? []) lines.push(`${name}{${labels}} ${value}`);
  }

  gauge('nextstian_http_requests_in_flight', 'HTTP requests currently open.', store.inFlight.http);
  gauge('nextstian_renders_in_flight', 'Markdown/MDX pipelines currently running.', store.inFlight.render);

  const pool = pgPoolStats();
  if (pool) {
    header('nextstian_db_pool_connections', 'gauge', 'PostgreSQL pool connections and waiting acquirers.');
    for (const [state, value] of Object.entries(pool)) {
      lines.push(`nextstian_db_pool_connections{state="${state}"} ${value}`);
    }
  }

  const memory = process.memoryUsage();
  gauge('nextstian_process_resident_memory_bytes', 'Resident set size.', memory.rss);
  gauge(
    'nextstian_process_max_resident_memory_bytes',
    'Peak resident set size since process start.',
    process.resourceUsage().maxRSS * 1024,
  );
  gauge('nextstian_nodejs_heap_used_bytes', 'V8 heap in use.', memory.heapUsed);
  gauge('nextstian_nodejs_heap_total_bytes', 'V8 heap allocated.', memory.heapTotal);
  gauge('nextstian_nodejs_heap_size_limit_bytes', 'V8 heap size limit.', getHeapStatistics().heap_size_limit);
  gauge('nextstian_nodejs_external_memory_bytes', 'Memory held by native objects bound to V8.', memory.external);
  gauge('nextstian_nodejs_array_buffers_bytes', 'ArrayBuffer and Buffer memory.', memory.arrayBuffers);
  gauge(
    'nextstian_process_start_time_seconds',
    'Process start time in unix seconds. A change means the process restarted.',
    START_TIME_SECONDS,
  );

  const delay = eventLoopDelay();
  if (delay) {
    header('nextstian_nodejs_eventloop_delay_seconds', 'gauge', 'Event loop delay over the last 60s window.');
    for (const [stat, value] of Object.entries(delay)) {
      lines.push(`nextstian_nodejs_eventloop_delay_seconds{stat="${stat}"} ${value}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
