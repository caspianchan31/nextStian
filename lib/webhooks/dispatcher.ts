import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { and, desc, eq, gt, isNull, lte, lt, notInArray, or, sql } from 'drizzle-orm';
import { sanitizeErrorForLog } from '@/lib/auth/guard';
import { isValidWebhookEvent, type ActorType, type WebhookEvent } from '@/lib/auth/types';
import { ensureDbReady, getActiveDbIfReady, schema, type AppDb, type AppTx } from '@/lib/db';
import type { WebhookDeliveryRow, WebhookOutboxRow } from '@/lib/db/schema';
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
export const WEBHOOK_OUTBOX_MAX_AGE_MS = 24 * 3_600_000;
export const WEBHOOK_WORKER_INTERVAL_MS = 5_000;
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
    return value.replace(/\0/g, '').slice(0, 512).replace(/\p{Surrogate}/gu, '');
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

type OutboxOutcome = 'delivered' | 'retried' | 'deadLettered';

/**
 * Leases one due row, attempts it and records the outcome. Returns `null` when another
 * worker holds the row or it is not due. A row whose first attempt succeeds is removed;
 * a row that needed retries or gave up is kept with `completedAt` set.
 */
async function deliverOutboxRow(
  db: AppDb,
  id: string,
  clock: () => Date,
): Promise<OutboxOutcome | null> {
  const now = clock();
  const [claimed]: WebhookOutboxRow[] = await db
    .update(schema.webhookOutbox)
    .set({ lockedUntil: new Date(now.getTime() + WEBHOOK_TIMEOUT_MS * 2) })
    .where(
      and(
        eq(schema.webhookOutbox.id, id),
        isNull(schema.webhookOutbox.completedAt),
        lte(schema.webhookOutbox.nextAttemptAt, now),
        or(isNull(schema.webhookOutbox.lockedUntil), lt(schema.webhookOutbox.lockedUntil, now)),
      ),
    )
    .returning();
  if (!claimed) return null;
  const byId = eq(schema.webhookOutbox.id, claimed.id);

  const [hook] = await db
    .select()
    .from(schema.webhooks)
    .where(eq(schema.webhooks.id, claimed.webhookId))
    .limit(1);
  if (!hook || !hook.enabled) {
    await db
      .update(schema.webhookOutbox)
      .set({ completedAt: now, lockedUntil: null, lastError: hook ? 'Webhook is disabled' : 'Webhook was deleted' })
      .where(byId);
    return 'deadLettered';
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
    if (claimed.attempts === 0) {
      await db.delete(schema.webhookOutbox).where(byId);
    } else {
      await db.update(schema.webhookOutbox).set({ completedAt: now, lockedUntil: null, lastError: null }).where(byId);
    }
    return 'delivered';
  }

  const attempts = claimed.attempts + 1;
  const terminal = attempts >= WEBHOOK_OUTBOX_MAX_ATTEMPTS;
  await db
    .update(schema.webhookOutbox)
    .set({
      attempts,
      nextAttemptAt: new Date(now.getTime() + webhookRetryDelayMs(attempts)),
      lockedUntil: null,
      lastError: delivery.error,
      ...(terminal ? { completedAt: now } : {}),
    })
    .where(byId);
  if (terminal) {
    await notifyWebhookFailure({
      spaceId: claimed.spaceId,
      webhookId: claimed.webhookId,
      deadLetterId: claimed.id,
    });
    return 'deadLettered';
  }
  if (attempts === 1 && claimed.event !== 'webhook.ping') {
    await notifyWebhookFailure({ spaceId: claimed.spaceId, webhookId: claimed.webhookId });
  }
  return 'retried';
}

/**
 * Closes rows that are too old to be worth sending, without delivering or notifying. This covers
 * rows left behind by releases that had no built-in worker.
 */
async function expireWebhookOutbox(db: AppDb, now: Date): Promise<void> {
  const expired = await db
    .update(schema.webhookOutbox)
    .set({ completedAt: now, lockedUntil: null, lastError: 'Expired: not delivered within 24 hours' })
    .where(
      and(
        isNull(schema.webhookOutbox.completedAt),
        lt(schema.webhookOutbox.createdAt, new Date(now.getTime() - WEBHOOK_OUTBOX_MAX_AGE_MS)),
        or(isNull(schema.webhookOutbox.lockedUntil), lt(schema.webhookOutbox.lockedUntil, now)),
      ),
    )
    .returning({ id: schema.webhookOutbox.id });
  if (expired.length > 0) console.warn(`[webhooks] outbox_rows_expired count=${expired.length}`);
}

/**
 * Delivers one batch of due outbox rows: first attempts left behind by a stopped process
 * and retries. Rows are leased briefly so multiple workers can run safely.
 */
export async function processWebhookOutbox(
  options: { limit?: number; now?: Date } = {},
): Promise<ProcessWebhookOutboxResult> {
  const db = await ensureDbReady();
  const offset = options.now ? options.now.getTime() - Date.now() : 0;
  const clock = () => new Date(Date.now() + offset);
  const now = clock();
  const limit = Math.max(1, Math.min(WEBHOOK_OUTBOX_BATCH_SIZE, Math.floor(options.limit ?? WEBHOOK_OUTBOX_BATCH_SIZE)));
  await expireWebhookOutbox(db, now);
  const dueRows = await db
    .select({ id: schema.webhookOutbox.id })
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
  await runBoundedAllSettled(dueRows, WEBHOOK_DISPATCH_CONCURRENCY, async ({ id }) => {
    try {
      const outcome = await deliverOutboxRow(db, id, clock);
      if (!outcome) return;
      result.claimed += 1;
      result[outcome] += 1;
    } catch (error) {
      console.error('Failed to process webhook outbox row:', sanitizeErrorForLog(error));
    }
  });
  return result;
}

/** Built-in worker, started from `instrumentation.ts`. Returns a function that stops it. */
export function startWebhookOutboxWorker(intervalMs = WEBHOOK_WORKER_INTERVAL_MS): () => void {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      while ((await processWebhookOutbox()).claimed === WEBHOOK_OUTBOX_BATCH_SIZE);
    } catch (error) {
      console.error('[webhooks] outbox_worker_failed', sanitizeErrorForLog(error));
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref();
  return () => clearInterval(timer);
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

export interface QueuedWebhookEvents {
  payloads: readonly SpaceWebhookEventPayload[];
  /** Outbox row IDs, one group per payload that has subscribers, in commit order. */
  groups: string[][];
  occurredAt: Date;
}

export interface HeldWebhookOptions {
  /** Rows are sent by the worker at this time instead of right after the commit. */
  holdUntil: Date;
  /** Fold into this author's held `doc.updated` for the same page instead of queueing another. */
  merge: boolean;
  /** With `merge`: fold into the page's held event whoever wrote it, as one realtime room does. */
  anyActor?: boolean;
}

const heldDocUpdate = (spaceId: string, path: string, now: Date) =>
  and(
    eq(schema.webhookOutbox.spaceId, spaceId),
    eq(schema.webhookOutbox.event, 'doc.updated'),
    eq(schema.webhookOutbox.attempts, 0),
    isNull(schema.webhookOutbox.completedAt),
    isNull(schema.webhookOutbox.lockedUntil),
    gt(schema.webhookOutbox.nextAttemptAt, now),
    sql`${schema.webhookOutbox.data}->>'path' = ${path}`,
  );

const pagePathsOf = (data: Record<string, unknown>) =>
  [data.path, data.from, data.to].filter((value): value is string => typeof value === 'string');

/**
 * Writes one outbox row per subscribed webhook inside the transaction that changes the
 * data, so a committed change always has its events queued. Pass the result to
 * `dispatchQueuedWebhookEvents` after the commit. Held autosave events for the same page are
 * released first, so subscribers still get a page's events in the order they happened.
 */
export async function enqueueWebhookEventsTx(
  tx: AppTx,
  payloads: readonly SpaceWebhookEventPayload[],
  held?: HeldWebhookOptions,
): Promise<QueuedWebhookEvents> {
  const occurredAt = new Date();
  const groups: string[][] = [];
  /* A save folded into a held event is not announced again to the sinks. */
  const announced: SpaceWebhookEventPayload[] = [];
  for (const payload of payloads) {
    const paths = pagePathsOf(payload.data);
    if (held?.merge && typeof payload.data.path === 'string' && payload.actor.id) {
      const merged = await tx
        .update(schema.webhookOutbox)
        .set({
          data: sanitizeWebhookData(payload.data),
          actorType: payload.actor.type,
          actorId: payload.actor.id,
          actorName: payload.actor.name,
          nextAttemptAt: held.holdUntil,
          createdAt: occurredAt,
        })
        .where(
          held.anyActor
            ? heldDocUpdate(payload.spaceId, payload.data.path, occurredAt)
            : and(
                heldDocUpdate(payload.spaceId, payload.data.path, occurredAt),
                eq(schema.webhookOutbox.actorId, payload.actor.id),
              ),
        )
        .returning({ id: schema.webhookOutbox.id });
      if (merged.length > 0) continue;
    }
    announced.push(payload);
    for (const path of paths) {
      const released = await tx
        .update(schema.webhookOutbox)
        .set({ nextAttemptAt: occurredAt })
        .where(heldDocUpdate(payload.spaceId, path, occurredAt))
        .returning({ id: schema.webhookOutbox.id });
      if (released.length > 0) groups.push(released.map((row) => row.id));
    }

    const candidates = await tx
      .select({ id: schema.webhooks.id, events: schema.webhooks.events })
      .from(schema.webhooks)
      .where(and(eq(schema.webhooks.spaceId, payload.spaceId), eq(schema.webhooks.enabled, true)))
      .for('key share');
    const matching = candidates.filter(
      (hook) => Array.isArray(hook.events) && hook.events.includes(payload.event),
    );
    if (matching.length === 0) continue;

    const data = sanitizeWebhookData(payload.data);
    const rows = matching.map((hook) => ({
      id: newMessageId(),
      webhookId: hook.id,
      spaceId: payload.spaceId,
      event: payload.event,
      spaceSlug: payload.spaceSlug,
      actorType: payload.actor.type,
      actorId: payload.actor.id,
      actorName: payload.actor.name,
      data,
      attempts: 0,
      nextAttemptAt: held?.holdUntil ?? occurredAt,
      createdAt: occurredAt,
    }));
    await tx.insert(schema.webhookOutbox).values(rows);
    if (!held) groups.push(rows.map((row) => row.id));
  }
  return { payloads: announced, groups, occurredAt };
}

/**
 * Attempts the queued rows right away, one event after another in commit order, and hands
 * every event to the installed webhook sinks. Rows not finished here stay in the outbox for
 * the worker. Never throws.
 */
export function dispatchQueuedWebhookEvents(queued: QueuedWebhookEvents | undefined): Promise<void> {
  if (!queued || queued.payloads.length === 0) return Promise.resolve();
  const occurredAt = queued.occurredAt.toISOString();
  const sinks = hasWebhookSinks()
    ? queued.payloads.map((payload) =>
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
  return trackWebhookTask(async () => {
    for (const group of queued.groups) {
      try {
        const db = getActiveDbIfReady();
        if (!db) break;
        await runBoundedAllSettled(group, WEBHOOK_DISPATCH_CONCURRENCY, async (id) => {
          await deliverOutboxRow(db, id, () => new Date());
        });
      } catch (error) {
        if (getActiveDbIfReady()) {
          console.error('Failed to dispatch webhook event:', sanitizeErrorForLog(error));
        }
      }
    }
    await Promise.allSettled(sinks);
  });
}

function trackWebhookTask(run: () => Promise<void>): Promise<void> {
  const task = run();
  pendingWebhookEmissions.add(task);
  void task.finally(() => {
    pendingWebhookEmissions.delete(task);
  });
  return task;
}

/** Queues and dispatches an event that is not tied to a data change. Never throws. */
export function emitSpaceWebhookEvent(payload: SpaceWebhookEventPayload): Promise<void> {
  return trackWebhookTask(async () => {
    let queued: QueuedWebhookEvents = { payloads: [payload], groups: [], occurredAt: new Date() };
    try {
      const db = getActiveDbIfReady();
      if (db) queued = await db.transaction((tx) => enqueueWebhookEventsTx(tx, [payload]));
    } catch (error) {
      console.error('Failed to emit space webhook event:', sanitizeErrorForLog(error));
    }
    await dispatchQueuedWebhookEvents(queued);
  });
}
