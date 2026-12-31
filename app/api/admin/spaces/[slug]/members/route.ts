import { errorResponse, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, resolvePrincipal } from '@/lib/auth/principal';
import type { SpaceRole } from '@/lib/auth/types';
import { DocsError } from '@/lib/errors';
import {
  addSpaceMember,
  assertSpaceReadableForPrincipal,
  listSpaceMembers,
  removeSpaceMember,
  updateSpaceMemberRole,
} from '@/lib/spaces/service';

type SpaceMembersRouteContext = {
  params: Promise<{ slug: string }>;
};

export async function GET(request: Request, context: SpaceMembersRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug } = await context.params;

    await assertSpaceReadableForPrincipal(principal, slug);
    if (principal.kind !== 'user') {
      throw new DocsError('unauthorized', 'Sign in with your account first');
    }

    const result = await listSpaceMembers(principal, slug);
    return Response.json(result, {
      headers: {
        'Cache-Control': cacheControlFor(principal),
        Vary: 'Authorization, Cookie',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request, context: SpaceMembersRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug } = await context.params;

    await assertSpaceReadableForPrincipal(principal, slug);
    if (principal.kind !== 'user') {
      throw new DocsError('unauthorized', 'Sign in with your account first');
    }

    const body = await readBody(request);
    const userId = body.userId !== undefined ? str(body, 'userId') : undefined;
    const email = body.email !== undefined ? str(body, 'email') : undefined;
    const role = str(body, 'role') as SpaceRole;

    const member = await addSpaceMember(principal, slug, {
      userId,
      email,
      role,
      expiresAt: body.expiresAt as string | null | undefined,
    });
    return Response.json(
      { member },
      { status: 201, headers: { 'Cache-Control': cacheControlFor(principal) } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PATCH(request: Request, context: SpaceMembersRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug } = await context.params;

    await assertSpaceReadableForPrincipal(principal, slug);
    if (principal.kind !== 'user') {
      throw new DocsError('unauthorized', 'Sign in with your account first');
    }

    const body = await readBody(request);
    const userId = str(body, 'userId');
    const role = str(body, 'role') as SpaceRole;

    const member = await updateSpaceMemberRole(principal, slug, userId, role, {
      expiresAt: body.expiresAt as string | null | undefined,
      source: body.source as 'oidc' | undefined,
    });
    return Response.json(
      { member },
      { headers: { 'Cache-Control': cacheControlFor(principal) } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request, context: SpaceMembersRouteContext) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const { slug } = await context.params;

    await assertSpaceReadableForPrincipal(principal, slug);
    if (principal.kind !== 'user') {
      throw new DocsError('unauthorized', 'Sign in with your account first');
    }

    const body = await readBody(request);
    const userId = str(body, 'userId');

    const result = await removeSpaceMember(principal, slug, userId);
    return Response.json(result, {
      headers: { 'Cache-Control': cacheControlFor(principal) },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
