import { assertNoNul, errorResponse, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { resolvePrincipal } from '@/lib/auth/principal';
import type { WebhookEvent } from '@/lib/auth/types';
import { DocsError } from '@/lib/errors';
import {
  deleteSpaceWebhook,
  requireWebhookRouteUser,
  updateSpaceWebhook,
} from '@/lib/webhooks/service';

export const dynamic = 'force-dynamic';

type SpaceWebhookItemRouteContext = {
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

function optionalBool(body: Record<string, unknown>, key: string): boolean | undefined {
  if (body[key] === undefined) return undefined;
  if (typeof body[key] !== 'boolean') {
    throw new DocsError('bad_request', `"${key}" must be a boolean`);
  }
  return body[key] as boolean;
}

export async function PATCH(request: Request, context: SpaceWebhookItemRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug, id } = await context.params;
    const user = await requireWebhookRouteUser(principal, slug);

    const body = await readBody(request);
    const webhook = await updateSpaceWebhook(user, slug, assertNoNul(id, 'id'), {
      name: body.name !== undefined ? str(body, 'name') : undefined,
      url: body.url !== undefined ? str(body, 'url') : undefined,
      secret: body.secret !== undefined ? str(body, 'secret') : undefined,
      enabled: optionalBool(body, 'enabled'),
      events: body.events !== undefined ? (body.events as WebhookEvent[]) : undefined,
    });

    return Response.json(
      { webhook },
      {
        status: 200,
        headers: RESPONSE_HEADERS,
      },
    );
  } catch (error) {
    return withVaryError(error);
  }
}

export async function DELETE(request: Request, context: SpaceWebhookItemRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug, id } = await context.params;
    const user = await requireWebhookRouteUser(principal, slug);

    const result = await deleteSpaceWebhook(user, slug, assertNoNul(id, 'id'));
    return Response.json(result, {
      status: 200,
      headers: RESPONSE_HEADERS,
    });
  } catch (error) {
    return withVaryError(error);
  }
}
