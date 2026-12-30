import { asUser, readBody, str } from '@/lib/auth/guard';
import { revealKeySecret, storeKeySecret } from '@/lib/auth/keys';

/** Session only: `asUser` rejects API keys and OAuth tokens. POST keeps the reply out of caches and URLs. */
export async function POST(request: Request) {
  return asUser(request, async (user) => ({
    token: await revealKeySecret(user, str(await readBody(request), 'id')),
  }));
}

export async function PUT(request: Request) {
  return asUser(request, async (user) => {
    const body = await readBody(request);
    await storeKeySecret(user, str(body, 'id'), str(body, 'token'));
    return { ok: true };
  });
}
