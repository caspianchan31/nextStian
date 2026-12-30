import type { WebhookMessage } from '../webhooks/envelope';
import { getExtensions } from './registry';
import { describeFailure, runWithTimeout } from './run';

export const WEBHOOK_SINK_TIMEOUT_MS = 5_000;

export function hasWebhookSinks(): boolean {
  return getExtensions().webhookSinks.length > 0;
}

/** Hands every sink its own copy of the message. Never throws. */
export async function runWebhookSinks(message: WebhookMessage): Promise<void> {
  await Promise.all(
    getExtensions().webhookSinks.map(async (sink) => {
      try {
        const copy = structuredClone(message);
        await runWithTimeout(WEBHOOK_SINK_TIMEOUT_MS, (signal) => sink.receive(copy, { signal }));
      } catch (error) {
        console.error(`[extensions] webhook sink "${sink.id}" failed: ${describeFailure(error)}`);
      }
    }),
  );
}
