import type { ActorType, WebhookEvent } from '../auth/types';

/** Schema version of the webhook body. Adding fields keeps it; removing or changing one bumps it. */
export const WEBHOOK_ENVELOPE_VERSION = '1';

export type WebhookEventName = WebhookEvent | 'webhook.ping';

/** What one event says, independent of any delivery attempt. */
export interface WebhookMessage {
  version: typeof WEBHOOK_ENVELOPE_VERSION;
  /** Message ID per subscription. Retries repeat it, so receivers deduplicate on it. */
  id: string;
  event: WebhookEventName;
  /** ISO 8601 time of the event. Retries repeat it. */
  occurredAt: string;
  space: { id: string; slug: string };
  actor: { type: ActorType; name: string };
  data: Record<string, unknown>;
}

/** The signed HTTP body: the message plus fields that change on every attempt. */
export interface WebhookEnvelope extends WebhookMessage {
  deliveryId: string;
  /** Unix seconds of this attempt, also sent as `X-NextStian-Timestamp` and covered by the signature. */
  timestamp: number;
}
