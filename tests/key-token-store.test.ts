import { afterEach, describe, expect, it } from 'vitest';
import {
  clearStoredKeyTokens,
  readStoredKeyTokens,
  writeStoredKeyTokens,
} from '@/lib/client/key-token-store';

function installStorage() {
  const values = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage },
  });
  return values;
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'window');
});

describe('persistent API key token cache', () => {
  it('round-trips tokens in a user-scoped browser storage namespace', () => {
    installStorage();
    expect(writeStoredKeyTokens('user-a', { key_a: 'sk_doc_a' })).toBe(true);
    expect(readStoredKeyTokens('user-a')).toEqual({ key_a: 'sk_doc_a' });
    expect(readStoredKeyTokens('user-b')).toEqual({});
  });

  it('drops malformed entries and supports clearing a user cache', () => {
    const values = installStorage();
    values.set('nextstian.api-key-secrets.v1:user-a', JSON.stringify({ good: 'token', empty: '', bad: 42 }));
    expect(readStoredKeyTokens('user-a')).toEqual({ good: 'token' });
    clearStoredKeyTokens('user-a');
    expect(readStoredKeyTokens('user-a')).toEqual({});
  });

  it('does not throw when browser storage is unavailable', () => {
    Reflect.deleteProperty(globalThis, 'window');
    expect(readStoredKeyTokens('user-a')).toEqual({});
    expect(writeStoredKeyTokens('user-a', { key_a: 'sk_doc_a' })).toBe(false);
    expect(() => clearStoredKeyTokens('user-a')).not.toThrow();
  });
});
