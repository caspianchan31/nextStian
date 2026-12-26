import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { DocsError } from '../errors';

export const SESSION_COOKIE = 'nextstian_admin';
const SESSION_SECONDS = 12 * 60 * 60;
export const MIN_ADMIN_KEY_LENGTH = 16;

const globalState = globalThis as typeof globalThis & { __nextstianSessionSalt?: string };
/** New on every server start, so restarting the server signs everyone out. */
const salt = (globalState.__nextstianSessionSalt ??= randomBytes(32).toString('hex'));

function adminKey(): string {
  const key = process.env.NEXTSTIAN_ADMIN_KEY ?? '';
  if (key.length < MIN_ADMIN_KEY_LENGTH) {
    throw new DocsError(
      'forbidden',
      `Web management is disabled: set NEXTSTIAN_ADMIN_KEY (at least ${MIN_ADMIN_KEY_LENGTH} characters), e.g. run "npm run setup".`,
    );
  }
  return key;
}

export const isAdminConfigured = () => (process.env.NEXTSTIAN_ADMIN_KEY ?? '').length >= MIN_ADMIN_KEY_LENGTH;

const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest();
const sign = (payload: string) => createHmac('sha256', `${adminKey()}:${salt}`).update(payload).digest('base64url');

function equals(a: string, b: string) {
  return timingSafeEqual(sha(a), sha(b));
}

export const checkAdminKey = (candidate: string) => equals(candidate, adminKey());

export function createSession(now = Date.now()) {
  const expires = String(Math.floor(now / 1000) + SESSION_SECONDS);
  return { value: `${expires}.${sign(expires)}`, maxAge: SESSION_SECONDS };
}

export function isValidSession(value: string | undefined, now = Date.now()): boolean {
  if (!value || !isAdminConfigured()) return false;
  const [expires, signature] = value.split('.');
  if (!expires || !signature || Number(expires) * 1000 <= now) return false;
  return equals(signature, sign(expires));
}
