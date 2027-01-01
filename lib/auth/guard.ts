import { DocsError } from '../errors';
import { assertTrustedRequest } from './network';
import { cacheControlFor, requireAdmin, requireUser, resolvePrincipal } from './principal';
import { isAdminPrincipal, type UserPrincipal } from './types';

export async function isAdminSession(request?: Request | Headers): Promise<boolean> {
  const principal = await resolvePrincipal(request);
  return isAdminPrincipal(principal);
}

export function assertNoNul(value: string, fieldName?: string): string {
  if (value.includes('\0')) {
    throw new DocsError(
      'bad_request',
      fieldName ? `"${fieldName}" must not contain NUL bytes` : 'Input must not contain NUL bytes',
    );
  }
  return value;
}

/**
 * Safely formats an unexpected error for server logs without leaking Drizzle/PG
 * query parameters (`params`), SQL text, passwords, tokens, or connection credentials.
 */
export function sanitizeErrorForLog(error: unknown, secrets: readonly string[] = []): string {
  const redact = (text: string) =>
    secrets.reduce((out, secret) => (secret.length >= 8 ? out.split(secret).join('***') : out), text);
  if (!(error instanceof Error)) {
    return redact(String(error)).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200) || 'Unknown error';
  }

  const errObj = error as Error & { code?: unknown; cause?: unknown };
  const cause =
    errObj.cause && typeof errObj.cause === 'object'
      ? (errObj.cause as { code?: unknown; name?: unknown })
      : null;

  const name = typeof errObj.name === 'string' && errObj.name ? errObj.name : 'Error';
  const code =
    typeof errObj.code === 'string' && errObj.code
      ? errObj.code
      : typeof cause?.code === 'string' && cause.code
        ? cause.code
        : undefined;

  const rawMessage = typeof errObj.message === 'string' ? errObj.message : '';
  const withoutParams = rawMessage.split(/\r?\nparams:/i)[0] ?? '';
  const withoutSql = /^Failed query:/i.test(withoutParams.trim())
    ? 'Database query failed'
    : withoutParams;

  const sanitized = redact(withoutSql)
    .replace(/(postgres(?:ql)?:\/\/)([^@\s/]+)@/gi, '$1***@')
    .replace(/(password\s*=\s*)([^\s;]+)/gi, '$1***')
    .replace(/[\u0000-\u001f]/g, ' ')
    .trim()
    .slice(0, 200);

  const codeSuffix = code ? ` [${code}]` : '';
  return `${name}${codeSuffix}: ${sanitized || 'Unexpected error'}`;
}

export function errorResponse(error: unknown): Response {
  const headers = { 'Cache-Control': 'private, no-store' };
  if (error instanceof DocsError) {
    return Response.json(error.toJSON(), { status: error.status, headers: { ...headers, ...error.responseHeaders } });
  }
  console.error('Request failed:', sanitizeErrorForLog(error));
  return Response.json(
    { error: 'internal_error', message: 'Request failed, see the server log' },
    { status: 500, headers },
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
  return assertNoNul(body[key] as string, key);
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
