import { asAdmin } from '@/lib/auth/guard';
import { processWebhookOutbox } from '@/lib/webhooks/dispatcher';

/** Runs one bounded batch of durable webhook retries. Intended for a cron job. */
export async function POST(request: Request) {
  return asAdmin(request, async () => processWebhookOutbox());
}
