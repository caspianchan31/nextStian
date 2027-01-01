import { randomBytes } from 'node:crypto';
import { renderConsentPage, renderDeviceCodePage, renderDeviceDonePage, renderNoAccessPage, choiceErrorMessage, defaultSelection, parseConsentChoice, renderErrorPage, type ConsentSelection, type HiddenFields } from '@/app/api/oauth/authorize/consent-page';
import { copySetCookieHeaders, getAuth } from '@/lib/auth/better-auth';
import { sanitizeErrorForLog } from '@/lib/auth/guard';
import { assertTrustedRequest } from '@/lib/auth/network';
import { consentCookie, htmlResponse, loginUrl, prefersSky, readCookie, sameSecret } from '@/lib/auth/oauth-http';
import { decideDeviceRequest, describeDeviceRequest, DEVICE_CODE_TTL_SECONDS, findDeviceRequest, formatUserCode, normalizeUserCode } from '@/lib/auth/oauth-device';
import { requireUser } from '@/lib/auth/principal';
import { reserveRateLimit } from '@/lib/auth/rate-limit';
import type { UserPrincipal } from '@/lib/auth/types';
import { DocsError } from '@/lib/errors';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const COOKIE = 'nextstian_device_consent';
const PATH = '/device';

const MESSAGES = {
  missing: '配对码不对。请核对 agent 给你的 8 位配对码。',
  expired: '配对码已过期（10 分钟内有效）。请让 agent 重新发起配对。',
  decided: '这个配对码已经处理过，不能再用。需要时请让 agent 重新发起配对。',
  gone: '配对码已过期或已经处理过。需要时请让 agent 重新发起配对。',
} as const;

function codePage(request: Request, status: number, error?: string, value?: string): Response {
  return htmlResponse(renderDeviceCodePage({ error, value, sky: prefersSky(request) }), status);
}

function returnUrl(request: Request, userCode?: string | null): URL {
  const url = new URL(PATH, request.url);
  if (userCode) url.searchParams.set('code', formatUserCode(userCode));
  return url;
}

async function consentPage(
  request: Request,
  user: UserPrincipal,
  userCode: string,
  consentToken: string,
  headers: Record<string, string>,
  picked?: { selection: ConsentSelection; error: string },
): Promise<Response> {
  const found = await findDeviceRequest(userCode);
  if (found.state !== 'pending') return codePage(request, 400, MESSAGES[found.state]);
  const sky = prefersSky(request);
  const account = { name: user.name, email: user.email };
  const hidden: HiddenFields = [['user_code', found.userCode], ['consent_token', consentToken], ['account', user.userId]];
  const offer = await describeDeviceRequest(user, found.limits);
  if (!offer) return htmlResponse(renderNoAccessPage({ account, hidden, sky }), 403, headers);
  return htmlResponse(
    renderConsentPage({
      clientName: found.clientName,
      target: { kind: 'device', userCode: found.userCode, requestIp: found.requestIp, createdAt: found.createdAt },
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

function failure(request: Request, error: unknown): Response {
  if (!(error instanceof DocsError)) console.error('[oauth] device_page_failed:', sanitizeErrorForLog(error));
  const known = error instanceof DocsError ? error : null;
  return htmlResponse(renderErrorPage({ code: known?.code ?? 'server_error', message: known?.message ?? null, retryHref: PATH, sky: prefersSky(request) }), known ? 400 : 500);
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const raw = url.searchParams.get('code');
  try {
    const user = await requireUser(request);
    if (raw === null || raw.trim() === '') return codePage(request, 200);
    const limit = reserveRateLimit({ scope: 'device_verify', headers: request.headers, targetKey: user.userId });
    if (!limit.allowed) {
      return codePage(request, 429, `尝试次数太多，请 ${Math.ceil(limit.retryAfter / 60)} 分钟后再试。`, raw.slice(0, 12));
    }
    const userCode = normalizeUserCode(raw);
    const found = userCode ? await findDeviceRequest(userCode) : null;
    if (found && found.state !== 'missing') limit.release();
    if (!userCode || found?.state !== 'pending') {
      const state = found && found.state !== 'pending' ? found.state : 'missing';
      return codePage(request, 400, MESSAGES[state], raw.slice(0, 12));
    }
    const token = randomBytes(32).toString('base64url');
    return await consentPage(request, user, userCode, token, { 'Set-Cookie': consentCookie(COOKIE, PATH, token, request, DEVICE_CODE_TTL_SECONDS) });
  } catch (error) {
    if (error instanceof DocsError && error.code === 'unauthorized') {
      return Response.redirect(loginUrl(request, returnUrl(request, normalizeUserCode(raw))), 302);
    }
    return failure(request, error);
  }
}

/** Signs the current browser out and sends it back to this pairing code via the login page. */
async function switchAccount(request: Request, userCode: string | null): Promise<Response> {
  const auth = await getAuth(request);
  const signedOut = await auth.api.signOut({ headers: request.headers, asResponse: true });
  const headers = new Headers({ 'Cache-Control': 'no-store', Location: loginUrl(request, returnUrl(request, userCode)).toString() });
  copySetCookieHeaders(signedOut.headers, headers);
  headers.append('set-cookie', consentCookie(COOKIE, PATH, '', request, 0));
  return new Response(null, { status: 303, headers });
}

export async function POST(request: Request) {
  try {
    assertTrustedRequest(request.headers);
    const form = await request.formData().catch(() => {
      throw new DocsError('bad_request', 'Pairing form must be form encoded');
    });
    const token = String(form.get('consent_token') ?? '');
    const userCode = normalizeUserCode(form.get('user_code'));
    if (!sameSecret(token, readCookie(request, COOKIE))) {
      return codePage(request, 403, '确认页已过期或已失效。请重新输入配对码。', userCode ? formatUserCode(userCode) : undefined);
    }
    if (!userCode) return codePage(request, 400, MESSAGES.missing);
    const decision = form.get('decision');
    if (decision === 'switch') return await switchAccount(request, userCode);
    const user = await requireUser(request);
    const shownAccount = form.get('account');
    if (shownAccount !== null && shownAccount !== user.userId) {
      return codePage(request, 403, '登录账号已经变化。请重新输入配对码，核对账号后再确认。', formatUserCode(userCode));
    }
    const clear = { 'Set-Cookie': consentCookie(COOKIE, PATH, '', request, 0) };
    const sky = prefersSky(request);
    if (decision !== 'approve') {
      await decideDeviceRequest(user, userCode, { approve: false });
      return htmlResponse(renderDeviceDonePage({ approved: false, sky }), 200, clear);
    }
    const { choice, selection } = parseConsentChoice(form);
    try {
      await decideDeviceRequest(user, userCode, { approve: true, choice });
    } catch (error) {
      const field = error instanceof DocsError ? error.details?.field : undefined;
      if (!(error instanceof DocsError) || typeof field !== 'string') throw error;
      return await consentPage(request, user, userCode, token, {}, { selection, error: choiceErrorMessage(field, error.code) });
    }
    return htmlResponse(renderDeviceDonePage({ approved: true, sky }), 200, clear);
  } catch (error) {
    if (error instanceof DocsError && error.code === 'not_found') return codePage(request, 400, MESSAGES.gone);
    if (error instanceof DocsError && error.code === 'unauthorized') {
      return new Response(null, { status: 303, headers: { 'Cache-Control': 'no-store', Location: loginUrl(request, returnUrl(request)).toString() } });
    }
    return failure(request, error);
  }
}
