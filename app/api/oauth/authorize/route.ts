import { randomBytes } from 'node:crypto';
import { requireUser } from '@/lib/auth/principal';
import {
  createAuthorizationCode,
  describeAuthorization,
  getOAuthClient,
  parseOAuthScopes,
  resolveAuthorization,
} from '@/lib/auth/oauth';
import { copySetCookieHeaders, getAuth } from '@/lib/auth/better-auth';
import { assertTrustedRequest } from '@/lib/auth/network';
import { consentCookie as makeConsentCookie, htmlResponse, loginUrl, prefersSky, readCookie, sameSecret } from '@/lib/auth/oauth-http';
import { sanitizeErrorForLog } from '@/lib/auth/guard';
import type { UserPrincipal } from '@/lib/auth/types';
import { DocsError } from '@/lib/errors';
import {
  choiceErrorMessage,
  defaultSelection,
  parseConsentChoice,
  renderConsentPage,
  renderErrorPage,
  renderNoAccessPage,
  type HiddenFields,
  type ConsentSelection,
} from './consent-page';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const CONSENT_COOKIE = 'nextstian_oauth_consent';
const CONSENT_TTL_SECONDS = 300;

function prefersHtml(request: Request): boolean {
  return request.headers.get('accept')?.includes('text/html') ?? false;
}

function oauthError(error: unknown, request: Request): Response {
  const headers = { 'Cache-Control': 'no-store' };
  const known = error instanceof DocsError ? error : null;
  if (!known) console.error('[oauth] authorization_request_failed:', sanitizeErrorForLog(error));
  const code = known?.code ?? 'server_error';
  const status = known ? 400 : 500;
  if (prefersHtml(request)) {
    const url = new URL(request.url);
    const retryHref = url.searchParams.has('client_id') ? `${url.pathname}${url.search}` : null;
    return htmlResponse(renderErrorPage({ code, message: known?.message ?? null, retryHref, sky: prefersSky(request) }), status);
  }
  return Response.json({ error: code, error_description: known?.message ?? 'OAuth request failed' }, { status, headers });
}

function consentCookie(value: string, request: Request, maxAge = CONSENT_TTL_SECONDS): string {
  return makeConsentCookie(CONSENT_COOKIE, '/api/oauth/authorize', value, request, maxAge);
}

function parseRequest(url: URL) {
  const clientId = url.searchParams.get('client_id') ?? '';
  const redirectUri = url.searchParams.get('redirect_uri') ?? '';
  const responseType = url.searchParams.get('response_type') ?? '';
  const challenge = url.searchParams.get('code_challenge') ?? '';
  const challengeMethod = url.searchParams.get('code_challenge_method') ?? '';
  const state = url.searchParams.get('state') ?? '';
  const scopes = parseOAuthScopes(url.searchParams.get('scope') ?? 'read');
  // The consent form posts to the request URL, so each prefix arrives from both.
  const pathPrefixes = [...new Set(url.searchParams.getAll('path_prefix').filter(Boolean))];
  const writeMode = url.searchParams.get('write_mode') === 'propose' ? 'propose' : 'direct';
  if (!clientId || !redirectUri || responseType !== 'code' || challengeMethod !== 'S256' || !challenge) {
    throw new DocsError('bad_request', 'OAuth authorization requires response_type=code and PKCE S256');
  }
  return { clientId, redirectUri, challenge, state, scopes, pathPrefixes, writeMode };
}

function requestFields(input: ReturnType<typeof parseRequest>): HiddenFields {
  return [
    ['client_id', input.clientId],
    ['redirect_uri', input.redirectUri],
    ['response_type', 'code'],
    ['code_challenge', input.challenge],
    ['code_challenge_method', 'S256'],
    ['state', input.state],
    ['scope', input.scopes.join(' ')],
    ...input.pathPrefixes.map((prefix): [string, string] => ['path_prefix', prefix]),
    ['write_mode', input.writeMode],
  ];
}

async function consentPage(
  request: Request,
  user: UserPrincipal,
  input: ReturnType<typeof parseRequest>,
  hidden: HiddenFields,
  headers: Record<string, string>,
  picked?: { selection: ConsentSelection; error: string },
): Promise<Response> {
  const sky = prefersSky(request);
  const account = { name: user.name, email: user.email };
  let resolved: Awaited<ReturnType<typeof resolveAuthorization>>;
  try {
    resolved = await resolveAuthorization({ clientId: input.clientId, user, redirectUri: input.redirectUri, scopes: input.scopes, pathPrefixes: input.pathPrefixes, writeMode: input.writeMode as 'direct' | 'propose' });
  } catch (error) {
    if (!(error instanceof DocsError && error.code === 'forbidden')) throw error;
    return htmlResponse(renderNoAccessPage({ account, hidden, sky }), 403, headers);
  }
  const offer = describeAuthorization(user, resolved);
  return htmlResponse(
    renderConsentPage({
      clientName: resolved.client.name,
      target: { kind: 'redirect', redirectUri: input.redirectUri },
      account,
      offer,
      selection: picked?.selection ?? defaultSelection(offer),
      error: picked?.error,
      hidden,
      sky,
    }),
    picked ? 400 : 200,
    headers,
  );
}

async function handleGet(request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const input = parseRequest(url);
    const client = await getOAuthClient(input.clientId);
    if (!client) throw new DocsError('bad_request', 'Unknown or revoked OAuth client');
    if (!client.redirectUris.includes(input.redirectUri)) throw new DocsError('bad_request', 'redirect_uri does not match the registered client');
    const user = await requireUser(request);
    const consentToken = randomBytes(32).toString('base64url');
    const hidden: HiddenFields = [...requestFields(input), ['consent_token', consentToken], ['account', user.userId]];
    return await consentPage(request, user, input, hidden, { 'Set-Cookie': consentCookie(consentToken, request) });
  } catch (error) {
    if (error instanceof DocsError && error.code === 'unauthorized') {
      return Response.redirect(loginUrl(request, new URL(request.url)), 302);
    }
    return oauthError(error, request);
  }
}

/** Signs the current browser out and sends it back to this authorization request via the login page. */
async function switchAccount(request: Request, input: ReturnType<typeof parseRequest>): Promise<Response> {
  const authorizeUrl = new URL(request.url);
  authorizeUrl.search = new URLSearchParams(requestFields(input)).toString();
  const auth = await getAuth(request);
  const signedOut = await auth.api.signOut({ headers: request.headers, asResponse: true });
  const headers = new Headers({ 'Cache-Control': 'no-store', Location: loginUrl(request, authorizeUrl).toString() });
  copySetCookieHeaders(signedOut.headers, headers);
  headers.append('set-cookie', consentCookie('', request, 0));
  return new Response(null, { status: 303, headers });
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
      if (key.startsWith('grant_')) continue;
      if (key === 'path_prefix') base.searchParams.append(key, String(value));
      else if (key !== 'decision') base.searchParams.set(key, String(value));
    }
    const input = parseRequest(base);
    const client = await getOAuthClient(input.clientId);
    if (!client || !client.redirectUris.includes(input.redirectUri)) throw new DocsError('bad_request', 'Invalid OAuth client or redirect_uri');
    if (form.get('decision') === 'switch') return await switchAccount(request, input);
    const target = new URL(input.redirectUri);
    const state = input.state;
    if (form.get('decision') !== 'approve') {
      target.searchParams.set('error', 'access_denied');
      if (state) target.searchParams.set('state', state);
      return new Response(null, { status: 302, headers: { Location: target.toString(), 'Set-Cookie': consentCookie('', request, 0) } });
    }
    const user = await requireUser(request);
    const shownAccount = form.get('account');
    if (shownAccount !== null && shownAccount !== user.userId) throw new DocsError('forbidden', 'OAuth account changed since the consent page was shown');
    const { choice, selection } = parseConsentChoice(form);
    let code: string;
    try {
      code = await createAuthorizationCode({ clientId: input.clientId, user, redirectUri: input.redirectUri, codeChallenge: input.challenge, scopes: input.scopes, pathPrefixes: input.pathPrefixes, writeMode: input.writeMode as 'direct' | 'propose', choice });
    } catch (error) {
      const field = error instanceof DocsError ? error.details?.field : undefined;
      if (!(error instanceof DocsError) || typeof field !== 'string') throw error;
      const hidden: HiddenFields = [...requestFields(input), ['consent_token', String(form.get('consent_token'))], ['account', user.userId]];
      return await consentPage(request, user, input, hidden, {}, { selection, error: choiceErrorMessage(field, error.code) });
    }
    target.searchParams.set('code', code);
    if (state) target.searchParams.set('state', state);
    return new Response(null, { status: 302, headers: { Location: target.toString(), 'Set-Cookie': consentCookie('', request, 0) } });
  } catch (error) {
    if (error instanceof DocsError && error.code === 'unauthorized' && prefersHtml(request)) {
      return new Response(null, { status: 303, headers: { 'Cache-Control': 'no-store', Location: loginUrl(request, new URL(request.url)).toString() } });
    }
    return oauthError(error, request);
  }
}
