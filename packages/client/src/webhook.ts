import { Webhook, WebhookVerificationError } from 'standardwebhooks';
import type { WebhookEnvelope } from './generated/webhook.js';

export const DEFAULT_WEBHOOK_REPLAY_TTL_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_WEBHOOK_PROCESSING_LEASE_SECONDS = 5 * 60;
const MEMORY_STORE_LIMIT = 100_000;

/**
 * `new`: this request now holds the message. `in_progress`: another request holds it and has
 * not finished. `processed`: it was handled.
 */
export type WebhookMessageStatus = 'new' | 'in_progress' | 'processed';

/** Remembers message IDs. Back it with shared storage when more than one process receives. */
export interface WebhookReplayStore {
  /** Records an unknown `id` as in progress for `leaseSeconds` and returns `new`. Must be atomic. */
  claim(id: string, leaseSeconds: number): WebhookMessageStatus | Promise<WebhookMessageStatus>;
  /** Records `id` as processed for `ttlSeconds`. */
  complete(id: string, ttlSeconds: number): void | Promise<void>;
  /** Forgets `id`, so that a retry of a message that failed to process is handled again. */
  release(id: string): void | Promise<void>;
}

/** Lives in one process and forgets on restart. */
export function createMemoryReplayStore(now: () => number = Date.now): WebhookReplayStore {
  const entries = new Map<string, { expiry: number; processed: boolean }>();
  const record = (id: string, seconds: number, processed: boolean) => {
    entries.delete(id);
    entries.set(id, { expiry: now() + seconds * 1000, processed });
  };
  return {
    claim(id, leaseSeconds) {
      const time = now();
      for (const [known, entry] of entries) {
        if (entry.expiry > time && entries.size < MEMORY_STORE_LIMIT) break;
        entries.delete(known);
      }
      const entry = entries.get(id);
      if (entry && entry.expiry > time) return entry.processed ? 'processed' : 'in_progress';
      record(id, leaseSeconds, false);
      return 'new';
    },
    complete(id, ttlSeconds) {
      record(id, ttlSeconds, true);
    },
    release(id) {
      entries.delete(id);
    },
  };
}

const defaultStore = createMemoryReplayStore();

export type WebhookErrorCode =
  | 'missing_header'
  | 'invalid_signature'
  | 'stale_timestamp'
  | 'invalid_body'
  | 'unsupported_version';

export class NextStianWebhookError extends Error {
  readonly code: WebhookErrorCode;

  constructor(code: WebhookErrorCode, message: string) {
    super(message);
    this.name = 'NextStianWebhookError';
    this.code = code;
  }
}

export interface VerifyWebhookInput {
  /** Signing secret of the subscription, as entered or generated in NextStian. */
  secret: string;
  /** Request headers, as `Headers` or as Node's `IncomingMessage.headers`. */
  headers: Headers | Record<string, string | string[] | undefined>;
  /** The request body exactly as received, before any JSON parsing. */
  rawBody: string | Uint8Array;
  /** How long a processed message ID stays recorded. */
  replayTtlSeconds?: number;
  /** How long an unfinished message is held before a retry may take it over. */
  processingLeaseSeconds?: number;
  store?: WebhookReplayStore;
}

export interface VerifiedWebhook {
  envelope: WebhookEnvelope;
  /**
   * Handle the message only when `new`. Answer 2xx for `processed`. Answer non-2xx for
   * `in_progress`: the request holding it can still fail, and a 2xx would stop the retries.
   */
  status: WebhookMessageStatus;
  /** Call after handling a `new` message, then answer 2xx. Does nothing otherwise. */
  complete(): Promise<void>;
  /** Call when handling a `new` message failed, then answer non-2xx. Does nothing otherwise. */
  release(): Promise<void>;
}

const SIGNED_HEADERS = ['webhook-id', 'webhook-timestamp', 'webhook-signature'] as const;

function signedHeaders(headers: VerifyWebhookInput['headers']): Record<(typeof SIGNED_HEADERS)[number], string> {
  const entries = typeof (headers as Headers).get === 'function' ? [...(headers as Headers)] : Object.entries(headers);
  const byName = new Map(entries.map(([name, value]) => [name.toLowerCase(), value]));
  return Object.fromEntries(
    SIGNED_HEADERS.map((name) => {
      const value = byName.get(name);
      if (typeof value !== 'string' || value === '') {
        throw new NextStianWebhookError('missing_header', `Header ${name} is missing`);
      }
      return [name, value];
    }),
  ) as Record<(typeof SIGNED_HEADERS)[number], string>;
}

/**
 * A `whsec_<base64>` secret that the library can decode is used as it is. Any other secret is
 * wrapped as `whsec_` plus the base64 of its UTF-8 bytes, which is how the server signs with it.
 */
function standardVerifier(secret: string): Webhook {
  const encoded = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret)?.[1];
  if (encoded && encoded.length % 4 === 0) {
    try {
      return new Webhook(secret);
    } catch {
      // The library decodes strictly; a custom secret can look like base64 without being it.
    }
  }
  return new Webhook(`whsec_${btoa(String.fromCharCode(...new TextEncoder().encode(secret)))}`);
}

function checkSignature(secret: string, body: string | Uint8Array, headers: Record<string, string>): void {
  const verifier = standardVerifier(secret);
  try {
    verifier.verify(body, headers, { jsonParse: false });
  } catch (error) {
    if (!(error instanceof WebhookVerificationError)) throw error;
    const stale = /timestamp too (old|new)/i.test(error.message);
    throw new NextStianWebhookError(stale ? 'stale_timestamp' : 'invalid_signature', error.message);
  }
}

function parseEnvelope(body: string | Uint8Array): Partial<WebhookEnvelope> {
  let value: unknown;
  try {
    value = JSON.parse(typeof body === 'string' ? body : new TextDecoder().decode(body));
  } catch {
    value = undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new NextStianWebhookError('invalid_body', 'The body is not a JSON object');
  }
  return value as Partial<WebhookEnvelope>;
}

/**
 * Verifies the Standard Webhooks headers with the `standardwebhooks` library, which accepts
 * timestamps up to 300 seconds old or ahead, then checks the envelope version and claims the
 * message ID in the replay store. Throws `NextStianWebhookError`.
 * Read the event from the returned envelope: the `X-NextStian-Event` header is not signed.
 */
export async function verifyWebhook(input: VerifyWebhookInput): Promise<VerifiedWebhook> {
  if (!input.secret) throw new TypeError('A webhook secret is required');
  const headers = signedHeaders(input.headers);
  checkSignature(input.secret, input.rawBody, headers);

  const envelope = parseEnvelope(input.rawBody);
  if (envelope.version !== '1') {
    throw new NextStianWebhookError('unsupported_version', 'Unsupported webhook envelope version');
  }
  const id = headers['webhook-id'];
  if (
    envelope.id !== id ||
    typeof envelope.event !== 'string' ||
    envelope.timestamp !== Number(headers['webhook-timestamp'])
  ) {
    throw new NextStianWebhookError('invalid_body', 'The envelope is incomplete or does not match the headers');
  }

  const store = input.store ?? defaultStore;
  const status = await store.claim(id, input.processingLeaseSeconds ?? DEFAULT_WEBHOOK_PROCESSING_LEASE_SECONDS);
  return {
    envelope: envelope as WebhookEnvelope,
    status,
    complete: async () => {
      if (status === 'new') await store.complete(id, input.replayTtlSeconds ?? DEFAULT_WEBHOOK_REPLAY_TTL_SECONDS);
    },
    release: async () => {
      if (status === 'new') await store.release(id);
    },
  };
}
