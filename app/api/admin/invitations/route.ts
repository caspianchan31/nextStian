import { asAdmin, assertNoNul, readBody, str } from '@/lib/auth/guard';
import { createInvitation, listInvitations, revokeInvitation } from '@/lib/auth/invitations';
import { DocsError } from '@/lib/errors';

export async function GET(request: Request) {
  return asAdmin(request, async (user) => ({
    invitations: await listInvitations(user),
  }));
}

export async function POST(request: Request) {
  return asAdmin(request, async (user) => {
    const body = await readBody(request);
    const email =
      body.email === undefined || body.email === null
        ? null
        : typeof body.email === 'string'
          ? assertNoNul(body.email, 'email')
          : (() => {
              throw new DocsError('bad_request', '"email" must be a string or null');
            })();
    const role =
      body.role === undefined
        ? 'member'
        : typeof body.role === 'string'
          ? assertNoNul(body.role, 'role')
          : (() => {
              throw new DocsError('bad_request', '"role" must be a string');
            })();
    const expiresInDays =
      body.expiresInDays === undefined
        ? undefined
        : typeof body.expiresInDays === 'number'
          ? body.expiresInDays
          : (() => {
              throw new DocsError('bad_request', '"expiresInDays" must be a number');
            })();

    const spaceRole =
      body.spaceRole === undefined
        ? undefined
        : typeof body.spaceRole === 'string'
          ? assertNoNul(body.spaceRole, 'spaceRole')
          : (() => {
              throw new DocsError('bad_request', '"spaceRole" must be a string');
            })();

    return createInvitation(user, { email, role, spaceRole, expiresInDays });
  });
}

export async function DELETE(request: Request) {
  return asAdmin(request, async (user) => ({
    invitation: await revokeInvitation(user, str(await readBody(request), 'id')),
  }));
}
