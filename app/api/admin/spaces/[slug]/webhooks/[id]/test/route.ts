import { assertNoNul, errorResponse } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';
import { DocsError } from '@/lib/errors';
import { requireWebhookRouteUser, testSpaceWebhook } from '@/lib/webhooks/service';

export const dynamic = 'force-dynamic';

type SpaceWebhookTestRouteContext = {
  params: Promise<{ slug: string; id: string }>;
};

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
  const text = await request.text();
  if (text.trim() === '') return;
  const contentType = request.headers.get('content-type') ?? '';
  if (!contentType.startsWith('application/json')) {
    throw new DocsError('bad_request', 'Send application/json');
  }
  if (text.length > 64 * 1024) {
    throw new DocsError('bad_request', 'Request body is too large');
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
