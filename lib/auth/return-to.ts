/** Query parameter that carries where to go after signing in. */
export const RETURN_TO_PARAM = 'return_to';

/** Where signing in or accepting an invitation lands when no page asked to be returned to. */
export const DEFAULT_RETURN_PATH = '/';

const MAX_RETURN_PATH_LENGTH = 2048;
const PLACEHOLDER_ORIGIN = 'http://return-to.invalid';
/* Returning to a sign-in page or an API route would loop or show raw JSON. */
const EXCLUDED_PATH = /^\/(?:login|setup|invite|api)(?:\/|$)/;

/**
 * A path on this site to go to after signing in, or null. Only same-site relative paths pass, so the
 * parameter cannot send anyone to another host. The result is normalized the way a browser resolves it.
 */
export function safeReturnPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_RETURN_PATH_LENGTH) return null;
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return null;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw, PLACEHOLDER_ORIGIN);
  } catch {
    return null;
  }
  if (url.origin !== PLACEHOLDER_ORIGIN || url.pathname.startsWith('//')) return null;
  if (EXCLUDED_PATH.test(url.pathname)) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

/** The sign-in page, returning to `returnTo` afterwards when it is a safe path. */
export function loginHref(returnTo?: string | null): string {
  const safe = safeReturnPath(returnTo);
  return safe ? `/login?${RETURN_TO_PARAM}=${encodeURIComponent(safe)}` : '/login';
}

/** Reads the return path from a query string such as `window.location.search`. */
export function returnPathFromSearch(search: string): string | null {
  return safeReturnPath(new URLSearchParams(search).get(RETURN_TO_PARAM));
}
