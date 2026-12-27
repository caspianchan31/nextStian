import {
  AssetStatusError,
  assertContentLengthWithin,
  readBoundedRequestBytes,
} from '@/lib/assets/magic';
import { assertNoNul, errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';
import {
  consumeRateLimitBucket,
  rateLimitResponse,
  resolveClientIp,
} from '@/lib/auth/rate-limit';
import { DocsError } from '@/lib/errors';
import { requireWebhookRouteUser, testSpaceWebhook } from '@/lib/webhooks/service';

export const dynamic = 'force-dynamic';

type SpaceWebhookTestRouteContext = {
  params: Promise<{ slug: string; id: string }>;
};

const MAX_TEST_BODY_BYTES = 64 * 1024; // 64 KiB
const WEBHOOK_TEST_RATE_LIMIT_MAX = 10;
const WEBHOOK_TEST_RATE_LIMIT_WINDOW_SEC = 60;

const RESPONSE_HEADERS = {
  'Cache-Control': 'private, no-store',
  Vary: 'Authorization, Cookie',
};

function withVaryError(error: unknown): Response {
  const res = errorResponse(error);
  res.headers.set('Vary', 'Authorization, Cookie');
  return res;
}

async function consumeOptionalJsonObject(request: Request): Promise<void> {
  let rawBytes: Uint8Array;
  try {
    assertContentLengthWithin(request.headers, MAX_TEST_BODY_BYTES, MAX_TEST_BODY_BYTES);
    rawBytes = await readBoundedRequestBytes(request, MAX_TEST_BODY_BYTES, MAX_TEST_BODY_BYTES);
  } catch (error) {
    if (error instanceof AssetStatusError && error.httpStatus === 413) {
      throw new AssetStatusError(
        413,
        'payload_too_large',
        'bad_request',
        'Request body exceeds the 64 KiB size limit',
        { maxBytes: MAX_TEST_BODY_BYTES },
      );
    }
    throw error;
  }

  if (rawBytes.byteLength === 0) return;
  const text = new TextDecoder('utf-8').decode(rawBytes);
  if (text.trim() === '') return;

  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().startsWith('application/json')) {
    throw new DocsError('bad_request', 'Send application/json');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DocsError('bad_request', 'Body is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DocsError('bad_request', 'Body must be a JSON object');
  }
}

export async function POST(request: Request, context: SpaceWebhookTestRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug, id } = await context.params;
    const user = await requireWebhookRouteUser(principal, slug);

    const clientIp = resolveClientIp(request.headers);
    const rateLimit = consumeRateLimitBucket(
      `webhook-test:${user.userId}:${clientIp}`,
      WEBHOOK_TEST_RATE_LIMIT_MAX,
      WEBHOOK_TEST_RATE_LIMIT_WINDOW_SEC,
    );
    if (!rateLimit.allowed) {
      const limited = rateLimitResponse(rateLimit.retryAfter);
      limited.headers.set('Vary', 'Authorization, Cookie');
      return limited;
    }

    await consumeOptionalJsonObject(request);
    const delivery = await testSpaceWebhook(user, slug, assertNoNul(id, 'id'));

    return Response.json(
      { delivery },
      {
        status: 200,
        headers: RESPONSE_HEADERS,
      },
    );
  } catch (error) {
    return withVaryError(error);
  }
}
