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

export function writeStoredKeyTokens(userId: string, tokens: Record<string, string>): boolean {
  if (typeof window === 'undefined' || !userId) return false;
  try {
    if (Object.keys(tokens).length === 0) {
      window.localStorage.removeItem(storageKey(userId));
    } else {
      window.localStorage.setItem(storageKey(userId), JSON.stringify(tokens));
    }
    return true;
  } catch {
    return false;
  }
}

export function clearStoredKeyTokens(userId: string): void {
  if (typeof window === 'undefined' || !userId) return;
  try {
    window.localStorage.removeItem(storageKey(userId));
  } catch {
    // Storage may be disabled by browser policy. Memory state is still cleared.
  }
}
