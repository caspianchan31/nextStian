import { errorResponse, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { cacheControlFor, requireAdmin, resolvePrincipal } from '@/lib/auth/principal';
import type { SpaceVisibility } from '@/lib/auth/types';
import { DocsError } from '@/lib/errors';
import { createSpace, listSpacesForPrincipal } from '@/lib/spaces/service';

function optionalBool(body: Record<string, unknown>, key: string): boolean | undefined {
  if (body[key] === undefined) return undefined;
  if (typeof body[key] !== 'boolean') {
    throw new DocsError('bad_request', `"${key}" must be a boolean`);
  }
  return body[key] as boolean;
}

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const principal = await resolvePrincipal(request);
    const spaces = await listSpacesForPrincipal(principal);
    return Response.json(
      { spaces },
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

export async function POST(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const user = await requireAdmin(request);
    const body = await readBody(request);
    const space = await createSpace(user, {
      slug: str(body, 'slug'),
      name: str(body, 'name'),
      description: body.description !== undefined ? str(body, 'description') : undefined,
      visibility:
        body.visibility !== undefined ? (str(body, 'visibility') as SpaceVisibility) : undefined,
      allowMcpWrite: optionalBool(body, 'allowMcpWrite'),
    });
    return Response.json(
      { space },
      { status: 201, headers: { 'Cache-Control': cacheControlFor(user) } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
