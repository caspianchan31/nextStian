import { api, ApiError } from './api';

/**
 * Plaintext copies that older versions kept in browser storage. New keys are never written here;
 * the Key page hands what is left to the server and then drops it.
 */
const STORAGE_PREFIX = 'nextstian.api-key-secrets.v1:';

function storageKey(userId: string): string {
  return `${STORAGE_PREFIX}${userId}`;
}

export function readStoredKeyTokens(userId: string): Record<string, string> {
  if (typeof window === 'undefined' || !userId) return {};
  try {
    const raw = window.localStorage.getItem(storageKey(userId));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        ([keyId, token]) => Boolean(keyId) && typeof token === 'string' && token.length > 0,
      ),
    );
  } catch {
    return {};
  }
}

function removeStoredKeyToken(userId: string, keyId: string): void {
  try {
    const tokens = readStoredKeyTokens(userId);
    delete tokens[keyId];
    if (Object.keys(tokens).length === 0) {
      window.localStorage.removeItem(storageKey(userId));
    } else {
      window.localStorage.setItem(storageKey(userId), JSON.stringify(tokens));
    }
  } catch {
    // Storage may be disabled by browser policy. The copy stays where it is.
  }
}

/** The plaintext behind "copy": the server's copy, or the leftover local one until it is uploaded. */
export function loadKeyToken(
  key: { id: string; recoverable: boolean },
  localTokens: Record<string, string>,
): Promise<string> {
  if (!key.recoverable) return Promise.resolve(localTokens[key.id]);
  return api<{ token: string }>('/api/admin/keys/secret', 'POST', { id: key.id }).then((result) => result.token);
}

/**
 * Uploads every local copy. A copy is dropped once the server stored it, or said it is useless
 * (`bad_request`: wrong token or revoked key). Any other failure keeps it for the next visit,
 * including `not_found`, which is also the answer when another account is signed in by now.
 */
export async function uploadStoredKeyTokens(
  userId: string,
  upload: (keyId: string, token: string) => Promise<unknown>,
): Promise<{ uploaded: number; remaining: Record<string, string> }> {
  let uploaded = 0;
  for (const [keyId, token] of Object.entries(readStoredKeyTokens(userId))) {
    try {
      await upload(keyId, token);
      uploaded += 1;
    } catch (error) {
      if (!(error instanceof ApiError && error.body.error === 'bad_request')) continue;
    }
    removeStoredKeyToken(userId, keyId);
  }
  return { uploaded, remaining: readStoredKeyTokens(userId) };
}
