import { copySetCookieHeaders, getAuth } from '@/lib/auth/better-auth';
import { errorResponse, readBody, str } from '@/lib/auth/guard';
import { acceptInvitation, inspectInvitation } from '@/lib/auth/invitations';
import { assertTrustedRequest } from '@/lib/auth/network';
import { DocsError } from '@/lib/errors';

export async function GET(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const token = new URL(request.url).searchParams.get('token') ?? '';
    if (!token.trim()) {
      throw new DocsError('bad_request', 'Missing invitation token');
    }
    const info = await inspectInvitation(token);
    return Response.json(info, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const body = await readBody(request);
    const token = str(body, 'token');
    const email = str(body, 'email');
    const name = str(body, 'name');
    const password = str(body, 'password');

    const createdUser = await acceptInvitation({
      token,
      email,
      name,
      password,
    });

    const auth = await getAuth(request);
    const signInResponse = await auth.api.signInEmail({
      body: { email: createdUser.email, password },
      headers: request.headers,
      asResponse: true,
    });

    const headers = new Headers({ 'Cache-Control': 'private, no-store' });
    copySetCookieHeaders(signInResponse.headers, headers);

    return Response.json(
      {
        ok: true,
        user: {
          id: createdUser.userId,
          email: createdUser.email,
          name: createdUser.name,
          role: createdUser.role,
        },
      },
      { status: 201, headers },
    );
  } catch (error) {
    return errorResponse(error);
  }
}
