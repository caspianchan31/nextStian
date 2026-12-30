/**
 * OpenTelemetry SDK setup. No exporter exists unless `NEXTSTIAN_OTEL_ENABLED=1` and
 * `OTEL_EXPORTER_OTLP_ENDPOINT` are both set. Nothing is registered globally, because that would
 * switch on the built-in Next.js spans, which carry raw URLs.
 */
import { randomUUID } from 'node:crypto';
import { ValueType, type Tracer } from '@opentelemetry/api';
import { ExportResultCode, getNumberFromEnv, millisToHrTime, type ExportResult } from '@opentelemetry/core';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-http';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes, type Resource } from '@opentelemetry/resources';
import {
  AggregationTemporality,
  DataPointType,
  MeterProvider,
  PeriodicExportingMetricReader,
  type MetricData,
  type MetricProducer,
} from '@opentelemetry/sdk-metrics';
import { BasicTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { COUNTERS, DURATION_BUCKETS, HISTOGRAMS, incrementCounter, metricsStore } from '../metrics/registry';
import { PLATFORM_RELEASE } from '../platform/contract';

const DEFAULT_METRIC_INTERVAL_MS = 60_000;
const FAILURE_LOG_INTERVAL_MS = 60_000;

interface Pipeline {
  tracers: BasicTracerProvider;
  meters: MeterProvider;
  tracer: Tracer;
}

interface TelemetryState {
  instanceId: string;
  pipeline?: Pipeline;
  lastFailureLog?: number;
}

/** Shared through `globalThis` because Next bundles instrumentation and routes into separate chunks. */
const globalTelemetry = globalThis as typeof globalThis & { __nextstianTelemetry?: TelemetryState };
const state = (globalTelemetry.__nextstianTelemetry ??= { instanceId: randomUUID() });

export function telemetryEnabled(): boolean {
  return process.env.NEXTSTIAN_OTEL_ENABLED === '1' && Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim());
}

function logFailure(signal: string, reason: string): void {
  const now = Date.now();
  if (state.lastFailureLog !== undefined && now - state.lastFailureLog < FAILURE_LOG_INTERVAL_MS) return;
  state.lastFailureLog = now;
  console.warn(`[telemetry] ${signal} export failed: ${reason}`);
}

/** Only a status or error class: messages can quote the endpoint, a header value or the response. */
function failureReason(error: unknown): string {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  if (typeof code === 'number') return `HTTP ${code}`;
  if (typeof code === 'string' && /^[A-Z_]+$/.test(code)) return code;
  return typeof name === 'string' ? name : 'Error';
}

interface Exporter {
  export(items: any, done: (result: ExportResult) => void): void;
}

/** Swaps in a fixed error on failure, so the SDK never hands the original one to its diagnostics. */
function guard<E extends Exporter>(
  signal: 'traces' | 'metrics',
  exporter: E,
  onFailure?: (items: Parameters<E['export']>[0]) => void,
): E {
  const send = exporter.export.bind(exporter);
  exporter.export = (items: Parameters<E['export']>[0], done: (result: ExportResult) => void) =>
    send(items, (result) => {
      if (result.code === ExportResultCode.SUCCESS) return done(result);
      onFailure?.(items);
      logFailure(signal, failureReason(result.error));
      done({ code: ExportResultCode.FAILED, error: new Error('OTLP export failed') });
    });
  return exporter;
}

/** Registry label strings are built from fixed values that contain no quotes. */
function parseLabels(labels: string): Record<string, string> {
  return Object.fromEntries([...labels.matchAll(/(\w+)="([^"]*)"/g)].map((match) => [match[1], match[2]]));
}

/** Converts the in-process registry, so every observation is recorded in one place only. */
function registryMetrics(): MetricData[] {
  const store = metricsStore();
  const startTime = millisToHrTime(performance.timeOrigin);
  const endTime = millisToHrTime(Date.now());
  const metrics: MetricData[] = [];
  for (const [name, description] of Object.entries(HISTOGRAMS)) {
    const family = store.histograms.get(name);
    if (!family?.size) continue;
    metrics.push({
      descriptor: { name, description, unit: 's', valueType: ValueType.DOUBLE },
      aggregationTemporality: AggregationTemporality.CUMULATIVE,
      dataPointType: DataPointType.HISTOGRAM,
      dataPoints: [...family].map(([labels, series]) => ({
        startTime,
        endTime,
        attributes: parseLabels(labels),
        value: {
          buckets: {
            boundaries: DURATION_BUCKETS,
            counts: [...series.buckets, series.count].map((total, index, totals) => total - (totals[index - 1] ?? 0)),
          },
          sum: series.sum,
          count: series.count,
        },
      })),
    });
  }
  for (const [name, description] of Object.entries(COUNTERS)) {
    const family = store.counters.get(name);
    if (!family?.size) continue;
    metrics.push({
      descriptor: { name, description, unit: '', valueType: ValueType.INT },
      aggregationTemporality: AggregationTemporality.CUMULATIVE,
      dataPointType: DataPointType.SUM,
      isMonotonic: true,
      dataPoints: [...family].map(([labels, value]) => ({
        startTime,
        endTime,
        attributes: parseLabels(labels),
        value,
      })),
    });
  }
  return metrics;
}

function registryProducer(resource: Resource): MetricProducer {
  return {
    async collect() {
      const metrics = registryMetrics();
      const scope = { name: 'nextstian', version: PLATFORM_RELEASE };
      return {
        resourceMetrics: { resource, scopeMetrics: metrics.length ? [{ scope, metrics }] : [] },
        errors: [],
      };
    },
  };
}

function createPipeline(): Pipeline {
  const resource = resourceFromAttributes({
    'service.name': process.env.OTEL_SERVICE_NAME?.trim() || 'nextstian',
    'service.version': PLATFORM_RELEASE,
    'service.instance.id': state.instanceId,
  });
  const interval = getNumberFromEnv('OTEL_METRIC_EXPORT_INTERVAL');
  const meters = new MeterProvider({
    resource,
    readers: [
      new PeriodicExportingMetricReader({
        exporter: guard('metrics', new OTLPMetricExporter()),
        exportIntervalMillis: interval && interval > 0 ? interval : DEFAULT_METRIC_INTERVAL_MS,
        metricProducers: [registryProducer(resource)],
      }),
    ],
  });
  const spanExporter = guard('traces', new OTLPTraceExporter(), (spans) =>
    incrementCounter('nextstian_telemetry_spans_dropped_total', { reason: 'export_failed' }, spans.length),
  );
  const tracers = new BasicTracerProvider({ resource, spanProcessors: [new BatchSpanProcessor(spanExporter)] });
  return { tracers, meters, tracer: tracers.getTracer('nextstian', PLATFORM_RELEASE) };
}

/** The official exporters fall back to localhost on a bad URL, so it is checked before they exist. */
function hasHttpEndpoint(): boolean {
  try {
    return /^https?:$/.test(new URL(process.env.OTEL_EXPORTER_OTLP_ENDPOINT!.trim()).protocol);
  } catch {
    return false;
  }
}

function pipeline(): Pipeline | undefined {
  if (!telemetryEnabled()) return undefined;
  if (state.pipeline) return state.pipeline;
  if (!hasHttpEndpoint()) {
    logFailure('setup', 'invalid OTEL_EXPORTER_OTLP_ENDPOINT');
    return undefined;
  }
  return (state.pipeline = createPipeline());
}

export function activeTracer(): Tracer | undefined {
  return pipeline()?.tracer;
}

export async function flushSpans(): Promise<void> {
  await pipeline()?.tracers.forceFlush().catch(() => undefined);
}

export async function flushMetrics(): Promise<void> {
  await pipeline()?.meters.forceFlush().catch(() => undefined);
}

/**
 * Starts the periodic metric export. Call once at server start: a timer created inside a request
 * would carry that request's context into every export.
 */
export function startTelemetry(): void {
  pipeline();
}

export async function resetTelemetryForTests(): Promise<void> {
  await Promise.allSettled([state.pipeline?.tracers.shutdown(), state.pipeline?.meters.shutdown()]);
  state.pipeline = undefined;
  state.lastFailureLog = undefined;
}
