import { cookies } from 'next/headers';
import { DocsError } from '../errors';
import { isValidSession, SESSION_COOKIE } from './admin';
import { assertTrustedRequest } from './network';

export async function isAdminSession() {
  return isValidSession((await cookies()).get(SESSION_COOKIE)?.value);
}

export function errorResponse(error: unknown): Response {
  if (error instanceof DocsError) return Response.json(error.toJSON(), { status: error.status });
  console.error('Request failed:', error);
  return Response.json({ error: 'internal_error', message: 'Request failed, see the server log' }, { status: 500 });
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

/** Wraps a management route: trusted origin first, then a live admin session. */
export async function asAdmin(request: Request, task: () => Promise<unknown>): Promise<Response> {
  try {
    assertTrustedRequest(request.headers);
    if (!(await isAdminSession())) throw new DocsError('unauthorized', 'Sign in with the admin key first');
    return Response.json(await task(), { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    return errorResponse(error);
  }
}
