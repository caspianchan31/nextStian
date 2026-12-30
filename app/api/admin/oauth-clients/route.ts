import { asAdmin, readBody, str } from '@/lib/auth/guard';
import { listOAuthClients, revokeOAuthClient } from '@/lib/auth/oauth-admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  return asAdmin(request, async () => {
    const offset = new URL(request.url).searchParams.get('offset');
    return listOAuthClients({ offset: offset === null ? 0 : Number(offset) });
  });
}

export async function DELETE(request: Request) {
  return asAdmin(request, async (user) => ({
    client: await revokeOAuthClient(user, str(await readBody(request), 'id')),
  }));
}
