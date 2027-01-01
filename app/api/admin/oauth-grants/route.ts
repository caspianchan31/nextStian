import { asUser, readBody, str } from '@/lib/auth/guard';
import { listUserOAuthGrants, revokeOAuthGrant, updateOAuthGrant } from '@/lib/auth/oauth';
import { DocsError } from '@/lib/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const strings = (body: Record<string, unknown>, key: string): string[] | undefined => {
  const value = body[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new DocsError('bad_request', `"${key}" must be a list of strings`);
  }
  return value as string[];
};

/** The signed-in user's own app authorizations. Bearer tokens never resolve to a user here. */
export async function GET(request: Request) {
  return asUser(request, (user) => listUserOAuthGrants(user));
}

export async function PATCH(request: Request) {
  return asUser(request, async (user) => {
    const body = await readBody(request);
    if (body.expiresInDays !== undefined && !Number.isSafeInteger(body.expiresInDays)) {
      throw new DocsError('bad_request', '"expiresInDays" must be an integer');
    }
    if (body.writeMode !== undefined && typeof body.writeMode !== 'string') {
      throw new DocsError('bad_request', '"writeMode" must be a string');
    }
    return {
      grant: await updateOAuthGrant(user, str(body, 'id'), {
        spaceIds: strings(body, 'spaceIds'),
        scopes: strings(body, 'scopes'),
        writeMode: body.writeMode as string | undefined,
        pathPrefixes: strings(body, 'pathPrefixes'),
        expiresInDays: body.expiresInDays as number | undefined,
      }),
    };
  });
}

export async function DELETE(request: Request) {
  return asUser(request, async (user) => ({ grant: await revokeOAuthGrant(user, str(await readBody(request), 'id')) }));
}
