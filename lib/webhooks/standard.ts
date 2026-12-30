import { Webhook } from 'standardwebhooks';

/**
 * Signer for the Standard Webhooks headers. A `whsec_<base64>` secret (which every generated
 * secret is) works unchanged in any Standard Webhooks library. For any other secret, the
 * receiver passes `whsec_` followed by the base64 of the secret.
 */
function standardSigner(secret: string): Webhook {
  const encoded = /^whsec_([A-Za-z0-9+/]+={0,2})$/.exec(secret)?.[1];
  return encoded && encoded.length % 4 === 0
    ? new Webhook(secret)
    : new Webhook(Buffer.from(secret, 'utf8'), { format: 'raw' });
}

/** `webhook-id` stays the same across retries; timestamp and signature belong to one attempt. */
export function standardWebhookHeaders(
  secret: string,
  messageId: string,
  timestampSeconds: number,
  rawBody: string,
): Record<'webhook-id' | 'webhook-timestamp' | 'webhook-signature', string> {
  return {
    'webhook-id': messageId,
    'webhook-timestamp': String(timestampSeconds),
    'webhook-signature': standardSigner(secret).sign(messageId, new Date(timestampSeconds * 1000), rawBody),
  };
}
