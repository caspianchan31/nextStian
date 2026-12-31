import { errorResponse, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, resolvePrincipal } from '@/lib/auth/principal';
import type { SpaceVisibility } from '@/lib/auth/types';
import { DocsError } from '@/lib/errors';
import {
  assertSpaceReadableForPrincipal,
  deleteSpace,
  getSpaceForPrincipal,
  updateSpace,
} from '@/lib/spaces/service';

type SpaceRouteContext = {
  params: Promise<{ slug: string }>;
};

function optionalBool(body: Record<string, unknown>, key: string): boolean | undefined {
  if (body[key] === undefined) return undefined;
  if (typeof body[key] !== 'boolean') {
    throw new DocsError('bad_request', `"${key}" must be a boolean`);
  }
  return body[key] as boolean;
}

export async function GET(request: Request, context: SpaceRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug } = await context.params;
    const space = await getSpaceForPrincipal(principal, slug);
    return Response.json(
      { space },
      {
        headers: {
          'Cache-Control': cacheControlFor(principal),
          Vary: 'Authorization, Cookie',
        },
      },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PATCH(request: Request, context: SpaceRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug } = await context.params;

    // Enforce unified 404 before auth/body validation so private spaces never leak existence.
    await assertSpaceReadableForPrincipal(principal, slug);
    if (principal.kind !== 'user') {
      throw new DocsError('unauthorized', 'Sign in with your account first');
    }

    const body = await readBody(request);
    const space = await updateSpace(principal, slug, {
      name: body.name !== undefined ? str(body, 'name') : undefined,
      description: body.description !== undefined ? str(body, 'description') : undefined,
      visibility:
        body.visibility !== undefined ? (str(body, 'visibility') as SpaceVisibility) : undefined,
      allowMcpWrite: optionalBool(body, 'allowMcpWrite'),
      blockEditor: optionalBool(body, 'blockEditor'),
    });
    return Response.json(
      { space },
      { headers: { 'Cache-Control': cacheControlFor(principal) } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request, context: SpaceRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug } = await context.params;

    // Enforce unified 404 before auth check so private spaces never leak existence.
    await assertSpaceReadableForPrincipal(principal, slug);
    if (principal.kind !== 'user') {
      throw new DocsError('unauthorized', 'Sign in with your account first');
    }

    const result = await deleteSpace(principal, slug);
    return Response.json(result, {
      headers: { 'Cache-Control': cacheControlFor(principal) },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
