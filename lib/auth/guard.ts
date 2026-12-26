import { DocsError } from '../errors';
import { assertTrustedRequest } from './network';
import { cacheControlFor, requireAdmin, requireUser, resolvePrincipal } from './principal';
import { isAdminPrincipal, type UserPrincipal } from './types';

export async function isAdminSession(request?: Request | Headers): Promise<boolean> {
  const principal = await resolvePrincipal(request);
  return isAdminPrincipal(principal);
}

export function errorResponse(error: unknown): Response {
  if (error instanceof DocsError) return Response.json(error.toJSON(), { status: error.status });
  console.error('Request failed:', error);
  return Response.json(
    { error: 'internal_error', message: 'Request failed, see the server log' },
    { status: 500 },
  );
}

export async function readBody(request: Request): Promise<Record<string, unknown>> {
  if (!request.headers.get('content-type')?.startsWith('application/json')) {
    throw new DocsError('bad_request', 'Send application/json');
  }
  const text = await request.text();
  if (text.length > 1024 * 1024) throw new DocsError('bad_request', 'Request body is too large');
  try {
    const body = JSON.parse(text);
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch {
    throw new DocsError('bad_request', 'Body is not valid JSON');
  }
  throw new DocsError('bad_request', 'Body must be a JSON object');
}

export function str(body: Record<string, unknown>, key: string): string {
  if (typeof body[key] !== 'string') throw new DocsError('bad_request', `"${key}" must be a string`);
  return body[key] as string;
}

export function int(body: Record<string, unknown>, key: string): number {
  if (!Number.isSafeInteger(body[key])) throw new DocsError('bad_request', `"${key}" must be an integer`);
  return body[key] as number;
}

/** Wraps a route requiring any signed-in user session (`owner`, `admin`, or `member`). */
export async function asUser(
  request: Request,
  task: (user: UserPrincipal) => Promise<unknown>,
): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const user = await requireUser(request);
    return Response.json(await task(user), {
      headers: { 'Cache-Control': cacheControlFor(user) },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

/** Wraps a management route: trusted origin first, then a live owner/admin session. */
export async function asAdmin(
  request: Request,
  task: (user: UserPrincipal) => Promise<unknown>,
): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    const user = await requireAdmin(request);
    return Response.json(await task(user), {
      headers: { 'Cache-Control': cacheControlFor(user) },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
