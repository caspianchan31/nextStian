import { asAdmin } from '@/lib/auth/guard';
import { processWebhookOutbox } from '@/lib/webhooks/dispatcher';

/** Runs one bounded batch of due outbox rows now, without waiting for the built-in worker. */
export async function POST(request: Request) {
  return asAdmin(request, async () => processWebhookOutbox());
}
