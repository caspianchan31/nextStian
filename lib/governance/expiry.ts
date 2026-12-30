import { DocsError } from '../errors';

const MAX_GRANT_MS = 10 * 365 * 24 * 60 * 60 * 1000;

/** `undefined` keeps the stored expiry, `null` makes the grant permanent. */
export function parseExpiresAt(value: unknown): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const date = typeof value === 'string' && value.length <= 40 ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) throw new DocsError('bad_request', '"expiresAt" must be an ISO date or null');
  if (date.getTime() <= Date.now() || date.getTime() > Date.now() + MAX_GRANT_MS) {
    throw new DocsError('bad_request', '"expiresAt" must be in the future and within 10 years');
  }
  return date;
}

export const isExpired = (expiresAt: Date | null) => expiresAt !== null && expiresAt.getTime() <= Date.now();
