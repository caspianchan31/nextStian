import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { and, desc, eq, isNull, lte, lt, notInArray, or } from 'drizzle-orm';
import { sanitizeErrorForLog } from '@/lib/auth/guard';
import { isValidWebhookEvent, type ActorType, type WebhookEvent } from '@/lib/auth/types';
import { ensureDbReady, getActiveDbIfReady, schema } from '@/lib/db';
import type { WebhookDeliveryRow } from '@/lib/db/schema';
import { DocsError } from '@/lib/errors';
import { notifyWebhookFailure } from '@/lib/collab/events';
import { hasWebhookSinks, runWebhookSinks } from '@/lib/extensions/sinks';
import { observeDuration } from '@/lib/metrics/registry';
import { withSpan } from '@/lib/telemetry';
import {
  WEBHOOK_ENVELOPE_VERSION,
  type WebhookEnvelope,
  type WebhookEventName,
  type WebhookMessage,
} from './envelope';
import { createSafeDnsLookup, validateWebhookUrlSyntax } from './ssrf';
import { standardWebhookHeaders } from './standard';

export const WEBHOOK_TIMEOUT_MS = 10_000;
export const WEBHOOK_MAX_RESPONSE_BYTES = 4096;
export const WEBHOOK_MAX_DELIVERIES_PER_SPACE = 100;
export const WEBHOOK_DISPATCH_CONCURRENCY = 5;
export const WEBHOOK_OUTBOX_MAX_ATTEMPTS = 5;
export const WEBHOOK_OUTBOX_BATCH_SIZE = 20;
export const WEBHOOK_USER_AGENT = 'NextStian-Webhook/0.5';
export const WEBHOOK_REDIRECT_ERROR = 'Redirect responses are not allowed for webhooks';

export interface WebhookDeliveryItem {
  id: string;
  webhookId: string;
  spaceId: string;
  event: string;
  requestId: string;
  statusCode: number | null;
  ok: boolean;
  durationMs: number;
  error: string | null;
  createdAt: string;
}

export interface SpaceWebhookEventPayload {
  spaceId: string;
  spaceSlug: string;
  event: WebhookEvent;
  actor: { type: ActorType; id: string | null; name: string };
  data: Record<string, unknown>;
}

export interface DeliverWebhookInput {
  webhookId: string;
  spaceId: string;
  spaceSlug: string;
  url: string;
  secret: string;
  event: WebhookEventName;
  actor: { type: ActorType; id?: string | null; name: string };
  data: Record<string, unknown>;
  timeoutMs?: number;
  /** Message ID and event time. Omit for a new message; the retry worker repeats both. */
  messageId?: string;
  occurredAt?: string;
  /** Internal retry worker flag. Failed retries must not recursively enqueue themselves. */
  suppressOutbox?: boolean;
}

export interface WebhookTransportRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}

export interface WebhookTransportResponse {
  statusCode: number | null;
  ok: boolean;
  error: string | null;
  bytesRead?: number;
}

export interface WebhookSendOverrides {
  /** Override target URL for local unit-test HTTP server routing. */
  targetUrl?: string;
  /**
   * Allows loopback/HTTP ONLY when explicitly called via the in-process
   * `setWebhookTestTransportForTests` hook during unit tests.
   */
  bypassSsrfForTestServer?: boolean;
}

export type WebhookTestTransportFn = (
  request: WebhookTransportRequest,
  defaultSend: (overrides?: WebhookSendOverrides) => Promise<WebhookTransportResponse>,
) => Promise<WebhookTransportResponse>;

let testTransportOverride: WebhookTestTransportFn | null = null;

/**
 * In-process unit-test hook to intercept or route outbound webhook requests
 * (for example, to a local ephemeral test server) without ever loosening
 * production SSRF guards via environment variables.
 */
export function setWebhookTestTransportForTests(fn: WebhookTestTransportFn | null): void {
  testTransportOverride = fn;
}

/**
 * Computes the webhook signature header value:
 * `sha256=<HMAC_SHA256_HEX(secret, `${timestamp}.${rawBody}`)>`.
 */
export function signWebhookPayload(
  secret: string,
  timestamp: string,
  rawBody: string,
): string {
  const digest = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
  return `sha256=${digest}`;
}

/**
 * Constant-time verification helper for webhook receivers and unit tests.
 */
export function verifyWebhookSignature(
  secret: string,
  timestamp: string,
  rawBody: string,
  signatureHeader: string,
): boolean {
  const expected = signWebhookPayload(secret, timestamp, rawBody);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signatureHeader, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function serializeDeliveryRow(row: WebhookDeliveryRow): WebhookDeliveryItem {
  return {
    id: row.id,
    webhookId: row.webhookId,
    spaceId: row.spaceId,
    event: row.event,
    requestId: row.requestId,
    statusCode: row.statusCode ?? null,
    ok: row.ok,
    durationMs: row.durationMs,
    error: row.error ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

const REDACTED_DATA_KEYS = new Set([
  'content',
  'proposedcontent',
  'rawcontent',
  'body',
  'secret',
  'signingsecret',
  'token',
  'password',
  'authorization',
  'cookie',
  'apikey',
  'keyhash',
]);

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    return value.replace(/\0/g, '').slice(0, 512);
  }
  if (depth >= 4) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 50)
      .map((item) => sanitizeValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (REDACTED_DATA_KEYS.has(key.toLowerCase())) continue;
      const sanitized = sanitizeValue(entry, depth + 1);
      if (sanitized !== undefined) {
        out[key] = sanitized;
      }
    }
    return out;
  }
  return undefined;
}

export function sanitizeWebhookData(data: Record<string, unknown>): Record<string, unknown> {
  const result = sanitizeValue(data, 0);
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return result as Record<string, unknown>;
  }
  return {};
}

function newMessageId(): string {
  return `msg_${randomBytes(12).toString('hex')}`;
}

function sanitizeDeliveryErrorMessage(error: unknown, secret?: string): string {
  let message: string;
  if (error instanceof DocsError) {
    message = error.message;
  } else if (error instanceof Error) {
    message = error.message || error.name || 'Webhook delivery failed';
  } else {
    message = String(error || 'Webhook delivery failed');
  }

  if (secret && secret.length > 0 && message.includes(secret)) {
    message = message.split(secret).join('[redacted]');
  }

  return (
    message
      .replace(/(https?:\/\/)([^@\s/]+)@/gi, '$1***@')
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim()
      .slice(0, 240) || 'Webhook delivery failed'
  );
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

async function sendWebhookHttpRequest(
  request: WebhookTransportRequest,
  overrides?: WebhookSendOverrides,
): Promise<WebhookTransportResponse> {
  const effectiveUrlStr = overrides?.targetUrl ?? request.url;
  const bypassSsrf = overrides?.bypassSsrfForTestServer === true;

  let parsedUrl: URL;
  try {
    parsedUrl = bypassSsrf
      ? new URL(effectiveUrlStr)
      : validateWebhookUrlSyntax(effectiveUrlStr);
  } catch (error) {
    return {
      statusCode: null,
      ok: false,
      error: sanitizeDeliveryErrorMessage(error),
      bytesRead: 0,
    };
  }

  const isHttps = parsedUrl.protocol === 'https:';
  const unbracketedHost = stripBrackets(parsedUrl.hostname);
  const effectiveTimeoutMs = Math.max(
    50,
    Math.min(WEBHOOK_TIMEOUT_MS, Math.floor(request.timeoutMs || WEBHOOK_TIMEOUT_MS)),
  );

  const outboundHeaders: Record<string, string> = {
    ...request.headers,
    Host: parsedUrl.host,
  };

  return await new Promise<WebhookTransportResponse>((resolve) => {
    let settled = false;
    let activeRes: http.IncomingMessage | null = null;
    let bytesRead = 0;

    const finish = (result: WebhookTransportResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      resolve(result);
    };

    const sniServername = unbracketedHost.replace(/\.+$/, '');
    const reqOptions: https.RequestOptions = {
      protocol: parsedUrl.protocol,
      hostname: unbracketedHost,
      port: parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'POST',
      headers: outboundHeaders,
      agent: false,
      ...(bypassSsrf ? {} : { lookup: createSafeDnsLookup() }),
      ...(isHttps && net.isIP(unbracketedHost) === 0 && sniServername.length > 0
        ? { servername: sniServername }
        : {}),
    };

    const transport = isHttps ? https : http;
    const req = transport.request(reqOptions, (res) => {
      activeRes = res;
      const statusCode = typeof res.statusCode === 'number' ? res.statusCode : 0;

      // Never follow 3xx redirects (blocks SSRF pivot via 301/302/307/308 Location headers).
      if (statusCode >= 300 && statusCode < 400) {
        finish({
          statusCode,
          ok: false,
          error: WEBHOOK_REDIRECT_ERROR,
          bytesRead: 0,
        });
        res.destroy();
        return;
      }

      const ok = statusCode >= 200 && statusCode < 300;
      const statusError = ok ? null : `HTTP ${statusCode || 'unknown'}`;

      // Read at most WEBHOOK_MAX_RESPONSE_BYTES (4 KiB), discard body, and destroy stream.
      res.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const chunkBytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
        bytesRead += chunkBytes;
        if (bytesRead >= WEBHOOK_MAX_RESPONSE_BYTES) {
          finish({
            statusCode,
            ok,
            error: statusError,
            bytesRead: WEBHOOK_MAX_RESPONSE_BYTES,
          });
          res.destroy();
        }
      });

      res.on('end', () => {
        finish({
          statusCode,
          ok,
          error: statusError,
          bytesRead,
        });
      });

      res.on('close', () => {
        finish({
          statusCode,
          ok,
          error: statusError,
          bytesRead,
        });
      });

      res.on('error', (resError) => {
        finish({
          statusCode,
          ok: false,
          error: sanitizeDeliveryErrorMessage(resError),
          bytesRead,
        });
      });
    });

    const deadlineTimer = setTimeout(() => {
      finish({
        statusCode: null,
        ok: false,
        error: `Webhook request timed out after ${effectiveTimeoutMs}ms`,
        bytesRead,
      });
      activeRes?.destroy();
      req.destroy();
    }, effectiveTimeoutMs);

    req.on('error', (reqError) => {
      finish({
        statusCode: null,
        ok: false,
        error: sanitizeDeliveryErrorMessage(reqError),
        bytesRead,
      });
    });

    req.write(request.body, 'utf8');
    req.end();
  });
}

async function trimSpaceDeliveries(spaceId: string): Promise<void> {
  try {
    const db = await ensureDbReady();
    const keepSubquery = db
      .select({ id: schema.webhookDeliveries.id })
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.spaceId, spaceId))
      .orderBy(desc(schema.webhookDeliveries.createdAt), desc(schema.webhookDeliveries.id))
      .limit(WEBHOOK_MAX_DELIVERIES_PER_SPACE);

    await db
      .delete(schema.webhookDeliveries)
      .where(
        and(
          eq(schema.webhookDeliveries.spaceId, spaceId),
          notInArray(schema.webhookDeliveries.id, keepSubquery),
        ),
      );
  } catch (error) {
    console.error('Failed to trim webhook deliveries:', sanitizeErrorForLog(error));
  }
}

function webhookRetryDelayMs(attempts: number): number {
  const exponent = Math.max(0, Math.min(5, attempts - 1));
  return Math.min(15 * 60_000, 30_000 * 2 ** exponent);
}

async function enqueueWebhookRetry(
  input: DeliverWebhookInput,
  message: WebhookMessage,
  error: string | null,
): Promise<void> {
  try {
    const db = await ensureDbReady();
    const now = new Date();
    await db.insert(schema.webhookOutbox).values({
      id: message.id,
      webhookId: input.webhookId,
      spaceId: input.spaceId,
      event: input.event,
      spaceSlug: input.spaceSlug,
      actorType: input.actor.type,
      actorId: input.actor.id ?? null,
      actorName: input.actor.name,
      data: message.data,
      attempts: 1,
      nextAttemptAt: new Date(now.getTime() + webhookRetryDelayMs(1)),
      lastError: error,
      createdAt: new Date(message.occurredAt),
    });
  } catch (error) {
    console.error('Failed to enqueue webhook retry:', sanitizeErrorForLog(error));
  }
}

/**
 * Signs and delivers a single webhook event, enforces connection-time SSRF/DNS
 * rebinding protection, disables 3xx redirects, enforces 10s timeout & 4 KiB
 * response cap, records the outcome in `webhook_deliveries`, and trims old logs.
 * Never throws on remote HTTP/network/SSRF errors.
 */
export async function deliverWebhook(input: DeliverWebhookInput): Promise<WebhookDeliveryItem> {
  const startedAt = Date.now();
  const requestId = randomUUID();
  const timestamp = String(Math.floor(startedAt / 1000));

  const message: WebhookMessage = {
    version: WEBHOOK_ENVELOPE_VERSION,
    id: input.messageId ?? newMessageId(),
    event: input.event,
    occurredAt: input.occurredAt ?? new Date(startedAt).toISOString(),
    space: {
      id: input.spaceId,
      slug: input.spaceSlug,
    },
    actor: {
      type: input.actor.type,
      name: input.actor.name,
    },
    data: sanitizeWebhookData(input.data),
  };
  const envelope: WebhookEnvelope = {
    ...message,
    deliveryId: requestId,
    timestamp: Number(timestamp),
  };

  const rawBody = JSON.stringify(envelope);
  const signature = signWebhookPayload(input.secret, timestamp, rawBody);
  const timeoutMs =
    input.timeoutMs !== undefined
      ? Math.max(50, Math.min(WEBHOOK_TIMEOUT_MS, Math.floor(input.timeoutMs)))
      : WEBHOOK_TIMEOUT_MS;

  const transportRequest: WebhookTransportRequest = {
    url: input.url,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'User-Agent': WEBHOOK_USER_AGENT,
      'Content-Length': String(Buffer.byteLength(rawBody, 'utf8')),
      'X-NextStian-Event': input.event,
      'X-NextStian-Event-Id': message.id,
      'X-NextStian-Webhook-Version': message.version,
      'X-NextStian-Delivery': requestId,
      'X-NextStian-Timestamp': timestamp,
      'X-NextStian-Signature': signature,
      'X-NextStian-Signature-256': signature,
    },
    body: rawBody,
    timeoutMs,
  };

  const eventLabel =
    input.event === 'webhook.ping' || isValidWebhookEvent(input.event) ? input.event : 'other';
  const outcome = await withSpan(
    'nextstian.webhook.delivery',
    { 'nextstian.webhook.event': eventLabel },
    async (span): Promise<WebhookTransportResponse> => {
      let result: WebhookTransportResponse;
      try {
        Object.assign(
          transportRequest.headers,
          standardWebhookHeaders(input.secret, message.id, Number(timestamp), rawBody),
        );
        result = testTransportOverride
          ? await testTransportOverride(transportRequest, (overrides) =>
              sendWebhookHttpRequest(transportRequest, overrides),
            )
          : await sendWebhookHttpRequest(transportRequest);
      } catch (error) {
        result = {
          statusCode: null,
          ok: false,
          error: sanitizeDeliveryErrorMessage(error, input.secret),
        };
      }
      if (result.statusCode !== null) span.setAttribute('http.response.status_code', result.statusCode);
      if (!result.ok) span.fail('delivery_failed');
      return result;
    },
  );

  const durationMs = Math.max(0, Date.now() - startedAt);
  observeDuration(
    'nextstian_webhook_delivery_duration_seconds',
    { event: eventLabel, outcome: outcome.ok ? 'ok' : 'error' },
    durationMs / 1000,
  );
  const deliveryId = `whd_${randomBytes(6).toString('hex')}`;
  const createdAt = new Date();
  const sanitizedError = outcome.error
    ? sanitizeDeliveryErrorMessage(outcome.error, input.secret)
    : null;

  const fallbackItem: WebhookDeliveryItem = {
    id: deliveryId,
    webhookId: input.webhookId,
    spaceId: input.spaceId,
    event: input.event,
    requestId,
    statusCode: outcome.statusCode,
    ok: outcome.ok,
    durationMs,
    error: sanitizedError,
    createdAt: createdAt.toISOString(),
  };

  try {
    const db = await ensureDbReady();
    const [inserted] = await db
      .insert(schema.webhookDeliveries)
      .values({
        id: deliveryId,
        webhookId: input.webhookId,
        spaceId: input.spaceId,
        event: input.event,
        requestId,
        statusCode: outcome.statusCode,
        ok: outcome.ok,
        durationMs,
        error: sanitizedError,
        createdAt,
      })
      .returning();

    await trimSpaceDeliveries(input.spaceId);
    if (!outcome.ok && !input.suppressOutbox) {
      await enqueueWebhookRetry(input, message, sanitizedError);
      if (input.event !== 'webhook.ping') {
        await notifyWebhookFailure({ spaceId: input.spaceId, webhookId: input.webhookId });
      }
    }
    return inserted ? serializeDeliveryRow(inserted) : fallbackItem;
  } catch (error) {
    console.error('Failed to persist webhook delivery:', sanitizeErrorForLog(error));
    return fallbackItem;
  }
}

export interface ProcessWebhookOutboxResult {
  claimed: number;
  delivered: number;
  retried: number;
  deadLettered: number;
}

/**
 * Processes due durable webhook retries. Call this from a cron job or the admin
 * worker endpoint. Rows are leased briefly so multiple workers can run safely.
 */
export async function processWebhookOutbox(
  options: { limit?: number; now?: Date } = {},
): Promise<ProcessWebhookOutboxResult> {
  const db = await ensureDbReady();
  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(WEBHOOK_OUTBOX_BATCH_SIZE, Math.floor(options.limit ?? WEBHOOK_OUTBOX_BATCH_SIZE)));
  const dueRows = await db
    .select()
    .from(schema.webhookOutbox)
    .where(
      and(
        isNull(schema.webhookOutbox.completedAt),
        lte(schema.webhookOutbox.nextAttemptAt, now),
        or(isNull(schema.webhookOutbox.lockedUntil), lt(schema.webhookOutbox.lockedUntil, now)),
      ),
    )
    .orderBy(schema.webhookOutbox.nextAttemptAt, schema.webhookOutbox.createdAt)
    .limit(limit);

  const result: ProcessWebhookOutboxResult = { claimed: 0, delivered: 0, retried: 0, deadLettered: 0 };
  for (const row of dueRows) {
    const leaseUntil = new Date(now.getTime() + WEBHOOK_TIMEOUT_MS * 2);
    const [claimed] = await db
      .update(schema.webhookOutbox)
      .set({ lockedUntil: leaseUntil })
      .where(
        and(
          eq(schema.webhookOutbox.id, row.id),
          isNull(schema.webhookOutbox.completedAt),
          or(isNull(schema.webhookOutbox.lockedUntil), lt(schema.webhookOutbox.lockedUntil, now)),
        ),
      )
      .returning();
    if (!claimed) continue;
    result.claimed += 1;

    const [hook] = await db
      .select()
      .from(schema.webhooks)
      .where(eq(schema.webhooks.id, claimed.webhookId))
      .limit(1);
    if (!hook || !hook.enabled) {
      await db
        .update(schema.webhookOutbox)
        .set({ completedAt: now, lockedUntil: null, lastError: hook ? 'Webhook is disabled' : 'Webhook was deleted' })
        .where(eq(schema.webhookOutbox.id, claimed.id));
      result.deadLettered += 1;
      continue;
    }

    const delivery = await deliverWebhook({
      webhookId: hook.id,
      spaceId: claimed.spaceId,
      spaceSlug: claimed.spaceSlug,
      url: hook.url,
      secret: hook.secret,
      event: claimed.event as WebhookEvent,
      actor: { type: claimed.actorType, id: claimed.actorId, name: claimed.actorName },
      data: claimed.data,
      messageId: claimed.id,
      occurredAt: claimed.createdAt.toISOString(),
      suppressOutbox: true,
    });
    if (delivery.ok) {
      await db.update(schema.webhookOutbox).set({ completedAt: now, lockedUntil: null, lastError: null }).where(eq(schema.webhookOutbox.id, claimed.id));
      result.delivered += 1;
      continue;
    }

    const nextAttempts = claimed.attempts + 1;
    const terminal = nextAttempts >= WEBHOOK_OUTBOX_MAX_ATTEMPTS;
    await db
      .update(schema.webhookOutbox)
      .set({
        attempts: nextAttempts,
        nextAttemptAt: new Date(now.getTime() + webhookRetryDelayMs(nextAttempts)),
        lockedUntil: null,
        lastError: delivery.error,
        ...(terminal ? { completedAt: now } : {}),
      })
      .where(eq(schema.webhookOutbox.id, claimed.id));
    if (terminal) {
      result.deadLettered += 1;
      await notifyWebhookFailure({
        spaceId: claimed.spaceId,
        webhookId: claimed.webhookId,
        deadLetterId: claimed.id,
      });
    } else {
      result.retried += 1;
    }
  }
  return result;
}

async function runBoundedAllSettled<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const current = items[nextIndex]!;
      nextIndex += 1;
      try {
        await worker(current);
      } catch {
        // Individual delivery errors are swallowed so sibling webhooks still run.
      }
    }
  });
  await Promise.allSettled(runners);
}

const pendingWebhookEmissions = new Set<Promise<void>>();

/**
 * Waits for all in-flight fire-and-forget `emitSpaceWebhookEvent` dispatches to settle.
 * Useful in integration tests to assert deterministic post-commit webhook delivery.
 */
export async function flushPendingWebhooksForTests(): Promise<void> {
  while (pendingWebhookEmissions.size > 0) {
    const batch = [...pendingWebhookEmissions];
    await Promise.allSettled(batch);
  }
}

/**
 * Emits a space-scoped webhook event to all enabled webhooks subscribed to
 * `payload.event`. Designed to be invoked after the originating DB transaction
 * commits (`void emitSpaceWebhookEvent(...)` or `await emitSpaceWebhookEvent(...)`);
 * never throws and never disrupts document or proposal mutations.
 */
export function emitSpaceWebhookEvent(payload: SpaceWebhookEventPayload): Promise<void> {
  return emitSpaceWebhookEvents([payload]);
}

/**
 * Emits one or more space-scoped webhook events sequentially in order under a single
 * tracked background task (for atomic multi-event commits like `batchWriteDocs` and
 * `approveProposal`). Installed webhook sinks receive every event, subscribed or not.
 * Never throws and never disrupts document or proposal mutations.
 */
export function emitSpaceWebhookEvents(
  payloads: readonly SpaceWebhookEventPayload[],
): Promise<void> {
  if (payloads.length === 0) return Promise.resolve();
  const occurredAt = new Date().toISOString();
  const sinks = hasWebhookSinks()
    ? payloads.map((payload) =>
        runWebhookSinks({
          version: WEBHOOK_ENVELOPE_VERSION,
          id: newMessageId(),
          event: payload.event,
          occurredAt,
          space: { id: payload.spaceId, slug: payload.spaceSlug },
          actor: { type: payload.actor.type, name: payload.actor.name },
          data: sanitizeWebhookData(payload.data),
        }),
      )
    : [];
  const task = (async () => {
    for (const payload of payloads) {
      try {
        const db = getActiveDbIfReady();
        if (!db) break;
        const candidates = await db
          .select()
          .from(schema.webhooks)
          .where(
            and(eq(schema.webhooks.spaceId, payload.spaceId), eq(schema.webhooks.enabled, true)),
          );

        const matching = candidates.filter(
          (hook) => Array.isArray(hook.events) && hook.events.includes(payload.event),
        );
        if (matching.length === 0) continue;

        await runBoundedAllSettled(matching, WEBHOOK_DISPATCH_CONCURRENCY, async (hook) => {
          await deliverWebhook({
            webhookId: hook.id,
            spaceId: payload.spaceId,
            spaceSlug: payload.spaceSlug,
            url: hook.url,
            secret: hook.secret,
            event: payload.event,
            actor: {
              type: payload.actor.type,
              name: payload.actor.name,
            },
            data: payload.data,
            occurredAt,
          });
        });
      } catch (error) {
        if (getActiveDbIfReady()) {
          console.error('Failed to emit space webhook event:', sanitizeErrorForLog(error));
        }
      }
    }
    await Promise.allSettled(sinks);
  })();

  pendingWebhookEmissions.add(task);
  void task.finally(() => {
    pendingWebhookEmissions.delete(task);
  });
  return task;
}
