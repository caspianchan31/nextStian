import { errorResponse, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';
import type { WebhookEvent } from '@/lib/auth/types';
import { DocsError } from '@/lib/errors';
import {
  createSpaceWebhook,
  listSpaceWebhooks,
  requireWebhookRouteUser,
} from '@/lib/webhooks/service';

export const dynamic = 'force-dynamic';

type SpaceWebhooksRouteContext = {
  params: Promise<{ slug: string }>;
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

function optionalBool(body: Record<string, unknown>, key: string): boolean | undefined {
  if (body[key] === undefined) return undefined;
  if (typeof body[key] !== 'boolean') {
    throw new DocsError('bad_request', `"${key}" must be a boolean`);
  }
  return body[key] as boolean;
}

export async function GET(request: Request, context: SpaceWebhooksRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug } = await context.params;
    const user = await requireWebhookRouteUser(principal, slug);

    const result = await listSpaceWebhooks(user, slug);
    return Response.json(result, {
      status: 200,
      headers: RESPONSE_HEADERS,
    });
  } catch (error) {
    return withVaryError(error);
  }
}

export async function POST(request: Request, context: SpaceWebhooksRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug } = await context.params;
    const user = await requireWebhookRouteUser(principal, slug);

    const body = await readBody(request);
    const name = str(body, 'name');
    const url = str(body, 'url');
    const secret = body.secret !== undefined ? str(body, 'secret') : undefined;
    const enabled = optionalBool(body, 'enabled');
    const events = body.events as WebhookEvent[];

    const created = await createSpaceWebhook(user, slug, {
      name,
      url,
      events,
      secret,
      enabled,
    });

    return Response.json(
      {
        webhook: created.webhook,
        signingSecret: created.signingSecret,
      },
      {
        status: 201,
        headers: RESPONSE_HEADERS,
      },
    );
  } catch (error) {
    return withVaryError(error);
  }
}
