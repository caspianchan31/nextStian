import { AsyncLocalStorage } from 'node:async_hooks';
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, type SpanContext, type Tracer } from '@opentelemetry/api';
import { parseTraceParent } from '@opentelemetry/core';
import { DocsError } from '../errors';
import { ERROR_TYPES, isAllowedAttribute, OTHER, type Attributes, type AttributeValue } from './attributes';
import { activeTracer, telemetryEnabled } from './export';

export type { SpanContext };

export type SpanName =
  | 'nextstian.http.request'
  | 'nextstian.db.query'
  | 'nextstian.search'
  | 'nextstian.mcp.call'
  | 'nextstian.webhook.delivery';

export interface Span {
  /** Keys and values outside the fixed allowlist are discarded. */
  setAttribute(key: string, value: AttributeValue): void;
  /** Marks the span as failed. The first call wins; unknown types become `_OTHER`. */
  fail(errorType: string): void;
}

const KINDS: Record<SpanName, SpanKind> = {
  'nextstian.http.request': SpanKind.SERVER,
  'nextstian.db.query': SpanKind.CLIENT,
  'nextstian.search': SpanKind.INTERNAL,
  'nextstian.mcp.call': SpanKind.INTERNAL,
  'nextstian.webhook.delivery': SpanKind.CLIENT,
};

const NOOP_SPAN: Span = { setAttribute: () => undefined, fail: () => undefined };

/**
 * Parent tracking without a global OpenTelemetry context manager. Shared through `globalThis`
 * because Next bundles instrumentation and routes into separate chunks.
 */
const globalContext = globalThis as typeof globalThis & {
  __nextstianTraceContext?: AsyncLocalStorage<SpanContext | undefined>;
};
const storage = (globalContext.__nextstianTraceContext ??= new AsyncLocalStorage<SpanContext | undefined>());

export function activeSpanContext(): SpanContext | undefined {
  return telemetryEnabled() ? storage.getStore() : undefined;
}

function beginSpan(
  tracer: Tracer,
  name: SpanName,
  parent: SpanContext | undefined,
  attributes: Attributes,
  startTime?: number,
) {
  const recorded = tracer.startSpan(
    name,
    { kind: KINDS[name], startTime },
    parent ? trace.setSpanContext(ROOT_CONTEXT, parent) : ROOT_CONTEXT,
  );
  let failed = false;
  const span: Span = {
    setAttribute(key, value) {
      if (isAllowedAttribute(key, value)) recorded.setAttribute(key, value);
    },
    fail(errorType) {
      if (failed) return;
      failed = true;
      span.setAttribute('error.type', ERROR_TYPES.has(errorType) ? errorType : OTHER);
      recorded.setStatus({ code: SpanStatusCode.ERROR });
    },
  };
  for (const [key, value] of Object.entries(attributes)) span.setAttribute(key, value);
  return {
    context: recorded.spanContext(),
    span,
    end(endTime?: number) {
      span.setAttribute('nextstian.outcome', failed ? 'error' : 'ok');
      recorded.end(endTime);
    },
  };
}

function errorTypeOf(error: unknown): string {
  if (error instanceof DocsError) return error.code;
  if (error instanceof Error && error.name === 'ProtocolError') return 'protocol_error';
  return 'exception';
}

/** Runs `task` inside a child of the current span. A thrown error marks the span and is rethrown. */
export async function withSpan<T>(
  name: SpanName,
  attributes: Attributes,
  task: (span: Span) => Promise<T>,
): Promise<T> {
  const tracer = activeTracer();
  if (!tracer) return task(NOOP_SPAN);
  const active = beginSpan(tracer, name, storage.getStore(), attributes);
  try {
    return await storage.run(active.context, () => task(active.span));
  } catch (error) {
    active.span.fail(errorTypeOf(error));
    throw error;
  } finally {
    active.end();
  }
}

/**
 * Opens the server span for an incoming request and makes it the context of everything the
 * request goes on to do. Must be called synchronously from the request-start hook.
 */
export function startRequestSpan(
  method: string,
  route: string,
  traceparent: string | undefined,
): { end(statusCode: number | null): void } | null {
  const tracer = activeTracer();
  if (!tracer) return null;
  if (route === 'static') {
    storage.enterWith(undefined);
    return null;
  }
  const remote = parseTraceParent(traceparent ?? '');
  const active = beginSpan(tracer, 'nextstian.http.request', remote ? { ...remote, isRemote: true } : undefined, {
    'http.request.method': method,
    'nextstian.route_group': route,
  });
  storage.enterWith(active.context);
  return {
    end(statusCode) {
      if (statusCode === null) active.span.fail('aborted');
      else {
        active.span.setAttribute('http.response.status_code', statusCode);
        if (statusCode >= 500) active.span.fail('http_error');
      }
      active.end();
    },
  };
}

/** Records a finished query. `started` is the `performance.now()` value taken before it ran. */
export function recordDbSpan(
  parent: SpanContext,
  driver: 'postgres' | 'pglite',
  started: number,
  outcome: 'ok' | 'error',
): void {
  const tracer = activeTracer();
  if (!tracer) return;
  const active = beginSpan(
    tracer,
    'nextstian.db.query',
    parent,
    { 'db.system.name': 'postgresql', 'nextstian.db.driver': driver },
    started,
  );
  if (outcome === 'error') active.span.fail('exception');
  active.end(performance.now());
}
