import { randomBytes, timingSafeEqual } from 'node:crypto';
import { requireUser } from '@/lib/auth/principal';
import { createAuthorizationCode, getOAuthClient, parseOAuthScopes } from '@/lib/auth/oauth';
import { assertTrustedRequest, resolveConfiguredOrigin, resolveRequestOrigin } from '@/lib/auth/network';
import { sanitizeErrorForLog } from '@/lib/auth/guard';
import { DocsError } from '@/lib/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const CONSENT_COOKIE = 'nextstian_oauth_consent';
const CONSENT_TTL_SECONDS = 300;

function escapeHtml(value: string): string {
  return value.replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char] ?? char);
}

function oauthError(error: unknown): Response {
  const headers = { 'Cache-Control': 'no-store' };
  if (error instanceof DocsError) {
    return Response.json({ error: error.code, error_description: error.message }, { status: 400, headers });
  }
  console.error('[oauth] authorization_request_failed:', sanitizeErrorForLog(error));
  return Response.json({ error: 'server_error', error_description: 'OAuth request failed' }, { status: 500, headers });
}

function readCookie(request: Request, name: string): string | null {
  const raw = request.headers.get('cookie') ?? '';
  for (const part of raw.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=') || null;
  }
  return null;
}

function sameSecret(left: string | null, right: string | null): boolean {
  if (!left || !right) return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function consentCookie(value: string, request: Request, maxAge = CONSENT_TTL_SECONDS): string {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${CONSENT_COOKIE}=${value}; Max-Age=${maxAge}; Path=/api/oauth/authorize; HttpOnly; SameSite=Lax${secure}`;
}

function parseRequest(url: URL) {
  const clientId = url.searchParams.get('client_id') ?? '';
  const redirectUri = url.searchParams.get('redirect_uri') ?? '';
  const responseType = url.searchParams.get('response_type') ?? '';
  const challenge = url.searchParams.get('code_challenge') ?? '';
  const challengeMethod = url.searchParams.get('code_challenge_method') ?? '';
  const state = url.searchParams.get('state') ?? '';
  const scopes = parseOAuthScopes(url.searchParams.get('scope') ?? 'read');
  const pathPrefixes = url.searchParams.getAll('path_prefix').filter(Boolean);
  const writeMode = url.searchParams.get('write_mode') === 'propose' ? 'propose' : 'direct';
  if (!clientId || !redirectUri || responseType !== 'code' || challengeMethod !== 'S256' || !challenge) {
    throw new DocsError('bad_request', 'OAuth authorization requires response_type=code and PKCE S256');
  }
  return { clientId, redirectUri, challenge, state, scopes, pathPrefixes, writeMode };
}

async function handleGet(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const input = parseRequest(url);
    const client = await getOAuthClient(input.clientId);
    if (!client) throw new DocsError('bad_request', 'Unknown or revoked OAuth client');
    if (!client.redirectUris.includes(input.redirectUri)) throw new DocsError('bad_request', 'redirect_uri does not match the registered client');
    await requireUser(request);
    const consentToken = randomBytes(32).toString('base64url');
    const hidden = Object.entries({
      client_id: input.clientId,
      redirect_uri: input.redirectUri,
      response_type: 'code',
      code_challenge: input.challenge,
      code_challenge_method: 'S256',
      state: input.state,
      scope: input.scopes.join(' '),
      path_prefix: input.pathPrefixes,
      write_mode: input.writeMode,
      consent_token: consentToken,
    }).flatMap(([key, value]) => (Array.isArray(value) ? value.map((item) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(String(item))}">`) : [`<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(String(value))}">`])).join('');
    const html = `<!doctype html><meta charset="utf-8"><title>授权 NextStian</title><style>body{font-family:system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem}button{padding:.6rem 1rem;margin-right:.5rem}code{background:#eee;padding:.15rem .3rem}</style><h1>授权 ${escapeHtml(client.name)}</h1><p>该客户端请求访问 NextStian API。</p><p>权限范围 <code>${escapeHtml(input.scopes.join(' '))}</code></p><p>授权会继续受到当前账号、空间成员关系、页面 ACL 和路径前缀限制。</p><form method="post">${hidden}<button name="decision" value="approve" type="submit">允许访问</button><button name="decision" value="deny" type="submit">拒绝</button></form>`;
    return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Set-Cookie': consentCookie(consentToken, request) } });
  } catch (error) {
    if (error instanceof DocsError && error.code === 'unauthorized') {
      const origin = resolveConfiguredOrigin() ?? resolveRequestOrigin(request.headers, request.url) ?? new URL(request.url).origin;
      const login = new URL('/login', origin);
      const oauthReturn = new URL(request.url);
      const publicOrigin = new URL(origin);
      oauthReturn.protocol = publicOrigin.protocol;
      oauthReturn.hostname = publicOrigin.hostname;
      oauthReturn.port = publicOrigin.port;
      login.searchParams.set('oauth_return', oauthReturn.toString());
      return Response.redirect(login, 302);
    }
    return oauthError(error);
  }
}

export async function GET(request: Request) {
  return handleGet(request);
}

export async function POST(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const form = await request.formData().catch(() => {
      throw new DocsError('bad_request', 'Consent request must be form encoded');
    });
    if (!sameSecret(String(form.get('consent_token') ?? ''), readCookie(request, CONSENT_COOKIE))) {
      throw new DocsError('forbidden', 'OAuth consent confirmation expired or invalid');
    }
    const base = new URL(request.url);
    for (const [key, value] of form.entries()) {
      if (key === 'path_prefix') base.searchParams.append(key, String(value));
      else if (key !== 'decision') base.searchParams.set(key, String(value));
    }
    const input = parseRequest(base);
    const client = await getOAuthClient(input.clientId);
    if (!client || !client.redirectUris.includes(input.redirectUri)) throw new DocsError('bad_request', 'Invalid OAuth client or redirect_uri');
    const target = new URL(input.redirectUri);
    const state = input.state;
    if (form.get('decision') !== 'approve') {
      target.searchParams.set('error', 'access_denied');
      if (state) target.searchParams.set('state', state);
      return new Response(null, { status: 302, headers: { Location: target.toString(), 'Set-Cookie': consentCookie('', request, 0) } });
    }
    const user = await requireUser(request);
    const code = await createAuthorizationCode({ clientId: input.clientId, user, redirectUri: input.redirectUri, codeChallenge: input.challenge, scopes: input.scopes, pathPrefixes: input.pathPrefixes, writeMode: input.writeMode as 'direct' | 'propose' });
    target.searchParams.set('code', code);
    if (state) target.searchParams.set('state', state);
    return new Response(null, { status: 302, headers: { Location: target.toString(), 'Set-Cookie': consentCookie('', request, 0) } });
  } catch (error) {
    return oauthError(error);
  }
}
