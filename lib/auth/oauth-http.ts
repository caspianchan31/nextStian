import { timingSafeEqual } from 'node:crypto';
import { SKY_THEME, SKY_THEME_COOKIE } from '@/lib/client/theme';
import { resolveConfiguredOrigin, resolveRequestOrigin } from './network';

/** Helpers shared by the server-rendered OAuth consent and pairing pages. */

export function htmlResponse(html: string, status: number, headers: Record<string, string> = {}): Response {
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });
}

export function readCookie(request: Request, name: string): string | null {
  const raw = request.headers.get('cookie') ?? '';
  for (const part of raw.split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=') || null;
  }
  return null;
}

export function prefersSky(request: Request): boolean {
  return readCookie(request, SKY_THEME_COOKIE) === SKY_THEME;
}

export function sameSecret(left: string | null, right: string | null): boolean {
  if (!left || !right) return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A short-lived cookie that ties a consent form to the browser it was shown in. */
export function consentCookie(name: string, path: string, value: string, request: Request, maxAge: number): string {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${name}=${value}; Max-Age=${maxAge}; Path=${path}; HttpOnly; SameSite=Lax${secure}`;
}

/** `/login` on the public origin, returning to `returnUrl` (moved to the public origin) afterwards. */
export function loginUrl(request: Request, returnUrl: URL): URL {
  const origin = resolveConfiguredOrigin() ?? resolveRequestOrigin(request.headers, request.url) ?? new URL(request.url).origin;
  const login = new URL('/login', origin);
  const back = new URL(returnUrl);
  const publicOrigin = new URL(origin);
  back.protocol = publicOrigin.protocol;
  back.hostname = publicOrigin.hostname;
  back.port = publicOrigin.port;
  login.searchParams.set('oauth_return', back.toString());
  return login;
}
