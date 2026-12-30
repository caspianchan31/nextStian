import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, copyPendingText } from '@/lib/client/api';
import { loadKeyToken, readStoredKeyTokens, uploadStoredKeyTokens } from '@/lib/client/key-token-store';

const STORAGE_KEY = 'nextstian.api-key-secrets.v1:user-a';

function installStorage(tokens: Record<string, unknown>) {
  const values = new Map<string, string>([[STORAGE_KEY, JSON.stringify(tokens)]]);
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  };
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage } });
  return values;
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'window');
  vi.unstubAllGlobals();
});

describe('local API key copies left by older versions', () => {
  it('reads only well-formed entries from the signed-in user namespace', () => {
    installStorage({ good: 'token', empty: '', bad: 42 });
    expect(readStoredKeyTokens('user-a')).toEqual({ good: 'token' });
    expect(readStoredKeyTokens('user-b')).toEqual({});
  });

  it('drops a copy once the server stored it or called it useless, and keeps it after other failures', async () => {
    const values = installStorage({ stored: 'a', useless: 'b', otherAccount: 'c', offline: 'd', signedOut: 'e' });
    const failures: Record<string, Error> = {
      useless: new ApiError(400, { error: 'bad_request' }),
      otherAccount: new ApiError(404, { error: 'not_found' }),
      offline: new TypeError('Failed to fetch'),
      signedOut: new ApiError(401, { error: 'unauthorized' }),
    };
    const result = await uploadStoredKeyTokens('user-a', async (keyId) => {
      if (failures[keyId]) throw failures[keyId];
    });
    expect(result).toEqual({ uploaded: 1, remaining: { otherAccount: 'c', offline: 'd', signedOut: 'e' } });
    expect(JSON.parse(values.get(STORAGE_KEY)!)).toEqual(result.remaining);

    await uploadStoredKeyTokens('user-a', async () => undefined);
    expect(values.has(STORAGE_KEY)).toBe(false);
  });

  it('does not throw when browser storage is unavailable', async () => {
    expect(readStoredKeyTokens('user-a')).toEqual({});
    await expect(uploadStoredKeyTokens('user-a', async () => undefined)).resolves.toEqual({
      uploaded: 0,
      remaining: {},
    });
  });
});

describe('where "copy" takes the plaintext from', () => {
  it('asks the server, with no browser storage at all', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ token: 'sk_doc_server' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(loadKeyToken({ id: 'key_a', recoverable: true }, {})).resolves.toBe('sk_doc_server');
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/admin/keys/secret',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ id: 'key_a' }) }),
    );
  });

  it('uses the leftover local copy only while the server has none', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(loadKeyToken({ id: 'key_a', recoverable: false }, { key_a: 'sk_doc_local' })).resolves.toBe(
      'sk_doc_local',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('copying a key that is still being fetched', () => {
  it('hands the clipboard a pending item before the value arrives', async () => {
    const write = vi.fn(async (items: Array<{ data: Record<string, Promise<Blob>> }>) => {
      await items[0].data['text/plain'];
    });
    vi.stubGlobal('navigator', { clipboard: { write } });
    vi.stubGlobal(
      'ClipboardItem',
      class {
        constructor(readonly data: Record<string, Promise<Blob>>) {}
      },
    );
    let resolve!: (value: string) => void;
    const copying = copyPendingText(new Promise<string>((done) => (resolve = done)));
    expect(write).toHaveBeenCalledOnce();
    resolve('sk_doc_x');
    await copying;
    expect(await (await write.mock.calls[0][0][0].data['text/plain']).text()).toBe('sk_doc_x');
  });

  it('falls back to writeText and surfaces the fetch error', async () => {
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    vi.stubGlobal('ClipboardItem', undefined);
    await copyPendingText(Promise.resolve('sk_doc_x'));
    expect(writeText).toHaveBeenCalledWith('sk_doc_x');
    await expect(copyPendingText(Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  });
});
