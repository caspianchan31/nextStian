import { cookies } from 'next/headers';
import { checkAdminKey, createSession, isAdminConfigured, SESSION_COOKIE } from '@/lib/auth/admin';
import { errorResponse, isAdminSession, readBody, str } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { DocsError } from '@/lib/errors';

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    return Response.json(
      { configured: isAdminConfigured(), signedIn: await isAdminSession() },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    if (!checkAdminKey(str(await readBody(request), 'key'))) {
      await new Promise((resolve) => setTimeout(resolve, 800));
      throw new DocsError('unauthorized', 'Wrong admin key');
    }
    const session = createSession();
    (await cookies()).set(SESSION_COOKIE, session.value, {
      httpOnly: true,
      sameSite: 'strict',
      secure: new URL(request.url).protocol === 'https:',
      path: '/',
      maxAge: session.maxAge,
    });
    return Response.json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    (await cookies()).delete(SESSION_COOKIE);
    return Response.json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
}
