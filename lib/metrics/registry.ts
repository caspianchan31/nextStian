/**
 * In-process metrics store. It lives on `globalThis` because `instrumentation.ts`
 * and route handlers are bundled into separate chunks with separate module scopes.
 * Label values must come from fixed sets: never pass paths, SQL, ids or content.
 */
export const HISTOGRAMS = {
  nextstian_http_request_duration_seconds: 'HTTP request duration until the response is closed.',
  nextstian_db_query_duration_seconds: 'Database query duration as seen by the application, including queueing.',
  nextstian_render_duration_seconds: 'Server-side Markdown/MDX pipeline duration.',
  nextstian_search_duration_seconds: 'Search duration at the HTTP and MCP search boundary.',
  nextstian_mcp_call_duration_seconds: 'MCP tool, resource and prompt request duration.',
  nextstian_webhook_delivery_duration_seconds: 'Duration of one webhook delivery attempt.',
} as const;

export const COUNTERS = {
  nextstian_http_requests_aborted_total: 'HTTP requests whose connection closed before the response finished.',
  nextstian_telemetry_spans_dropped_total: 'Trace spans lost because an OTLP export failed.',
} as const;

export const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

interface Series {
  buckets: number[];
  sum: number;
  count: number;
}

interface MetricsStore {
  histograms: Map<string, Map<string, Series>>;
  counters: Map<string, Map<string, number>>;
  inFlight: { http: number; render: number };
}

const globalMetrics = globalThis as typeof globalThis & { __nextstianMetrics?: MetricsStore };

export function metricsStore(): MetricsStore {
  return (globalMetrics.__nextstianMetrics ??= {
    histograms: new Map(),
    counters: new Map(),
    inFlight: { http: 0, render: 0 },
  });
}

function formatLabels(labels: Record<string, string>): string {
  return Object.entries(labels)
    .map(([key, value]) => `${key}="${value}"`)
    .join(',');
}

export function observeDuration(
  name: keyof typeof HISTOGRAMS,
  labels: Record<string, string>,
  seconds: number,
): void {
  const { histograms } = metricsStore();
  let family = histograms.get(name);
  if (!family) histograms.set(name, (family = new Map()));
  const key = formatLabels(labels);
  let series = family.get(key);
  if (!series) family.set(key, (series = { buckets: DURATION_BUCKETS.map(() => 0), sum: 0, count: 0 }));
  for (let index = 0; index < DURATION_BUCKETS.length; index += 1) {
    if (seconds <= DURATION_BUCKETS[index]) series.buckets[index] += 1;
  }
  series.sum += seconds;
  series.count += 1;
}

export function incrementCounter(name: keyof typeof COUNTERS, labels: Record<string, string>, by = 1): void {
  const { counters } = metricsStore();
  let family = counters.get(name);
  if (!family) counters.set(name, (family = new Map()));
  const key = formatLabels(labels);
  family.set(key, (family.get(key) ?? 0) + by);
}

export async function timeRender<T>(format: 'md' | 'mdx', task: () => Promise<T>): Promise<T> {
  const store = metricsStore();
  const started = performance.now();
  let outcome: 'ok' | 'error' = 'error';
  store.inFlight.render += 1;
  try {
    const result = await task();
    outcome = 'ok';
    return result;
  } finally {
    store.inFlight.render -= 1;
    observeDuration(
      'nextstian_render_duration_seconds',
      { format: format === 'mdx' ? 'mdx' : 'md', outcome },
      (performance.now() - started) / 1000,
    );
  }
}

export function resetMetricsForTests(): void {
  const store = metricsStore();
  store.histograms.clear();
  store.counters.clear();
}
