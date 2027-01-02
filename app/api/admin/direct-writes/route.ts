import { asUser, readBody } from '@/lib/auth/guard';
import {
  addDirectWrite,
  approveDirectWrite,
  listDirectWrites,
  rejectDirectWrite,
  revokeDirectWrite,
} from '@/lib/docs/direct-write-requests';
import { DocsError } from '@/lib/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The direct-write allowlists of the signed-in user's own keys and app authorizations. */
export async function GET(request: Request) {
  return asUser(request, (user) => listDirectWrites(user));
}

/** The owner adds a folder or page without waiting for a request. */
export async function POST(request: Request) {
  return asUser(request, async (user) => {
    const body = await readBody(request);
    return { entry: await addDirectWrite(user, body) };
  });
}

/** Approves or rejects a pending request. */
export async function PATCH(request: Request) {
  return asUser(request, async (user) => {
    const body = await readBody(request);
    if (body.action === 'approve') return { entry: await approveDirectWrite(user, body.id, body.days) };
    if (body.action === 'reject') return { entry: await rejectDirectWrite(user, body.id) };
    throw new DocsError('bad_request', '"action" must be approve or reject');
  });
}

/** Removes an entry or withdraws a pending request. */
export async function DELETE(request: Request) {
  return asUser(request, async (user) => ({ entry: await revokeDirectWrite(user, (await readBody(request)).id) }));
}
