import path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DocsError } from '../errors';
import { readJson, withLock, writeJsonAtomic } from '../fs-utils';
import { dataDir, normalizePathPrefix } from '../docs/paths';
import { SCOPES, type Principal, type Scope } from '../docs/principal';

export interface StoredKey {
  id: string;
  name: string;
  /** SHA-256 of the full token; the token itself is never stored */
  hash: string;
  /** first characters, for telling keys apart in lists */
  hint: string;
  scopes: Scope[];
  pathPrefixes: string[];
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export type PublicKey = Omit<StoredKey, 'hash'>;

const keysFile = () => path.join(/* turbopackIgnore: true */ dataDir(), 'api-keys.json');
const load = async () => (await readJson<{ keys: StoredKey[] }>(keysFile(), { keys: [] })).keys;
const save = (keys: StoredKey[]) => writeJsonAtomic(keysFile(), { keys });
const exclusive = <T>(task: () => Promise<T>) => withLock('api-keys', task);
const digest = (token: string) => createHash('sha256').update(token, 'utf8').digest();
const publicKey = ({ hash: _hash, ...rest }: StoredKey): PublicKey => rest;

export async function listKeys(): Promise<PublicKey[]> {
  return (await load()).map(publicKey).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export interface IssueInput {
  name: string;
  scopes: string[];
  pathPrefixes: string[];
}

export async function issueKey(input: IssueInput): Promise<{ token: string; key: PublicKey }> {
  const name = input.name.trim();
  if (name.length < 1 || name.length > 60 || /[\u0000-\u001f]/.test(name)) {
    throw new DocsError('bad_request', 'Key name must be 1 to 60 printable characters');
  }
  const scopes = SCOPES.filter((scope) => input.scopes.includes(scope));
  if (scopes.length === 0 || input.scopes.some((scope) => !SCOPES.includes(scope as Scope))) {
    throw new DocsError('bad_request', `Pick scopes from: ${SCOPES.join(', ')}`);
  }
  if (input.pathPrefixes.length === 0 || input.pathPrefixes.length > 20) {
    throw new DocsError('bad_request', 'Give 1 to 20 path prefixes, e.g. content/docs/* or content/docs/mcp/*');
  }
  const pathPrefixes = input.pathPrefixes.map((prefix) => {
    if (prefix.trim() === '') throw new DocsError('bad_request', 'A path prefix cannot be blank');
    return normalizePathPrefix(prefix);
  });
  const token = `sk_doc_${randomBytes(32).toString('base64url')}`;
  const stored: StoredKey = {
    id: `key_${randomBytes(6).toString('hex')}`,
    name,
    hash: digest(token).toString('hex'),
    hint: token.slice(0, 11),
    scopes,
    pathPrefixes,
    createdAt: new Date().toISOString(),
  };
  await exclusive(async () => save([...(await load()), stored]));
  return { token, key: publicKey(stored) };
}

export function revokeKey(id: string): Promise<PublicKey> {
  return exclusive(async () => {
    const keys = await load();
    const key = keys.find((entry) => entry.id === id);
    if (!key) throw new DocsError('not_found', 'Unknown key');
    key.revokedAt ??= new Date().toISOString();
    await save(keys);
    return publicKey(key);
  });
}

/** Returns the principal for a live token, or null. */
export async function verifyToken(token: string): Promise<Principal | null> {
  if (!token.startsWith('sk_doc_') || token.length > 200) return null;
  const candidate = digest(token);
  const key = (await load()).find((entry) => {
    const stored = Buffer.from(entry.hash, 'hex');
    return stored.length === candidate.length && timingSafeEqual(stored, candidate);
  });
  if (!key || key.revokedAt) return null;

  if (!key.lastUsedAt || Date.now() - Date.parse(key.lastUsedAt) > 60_000) {
    await exclusive(async () => {
      const keys = await load();
      const current = keys.find((entry) => entry.id === key.id);
      if (current) current.lastUsedAt = new Date().toISOString();
      await save(keys);
    });
  }
  return {
    actor: { type: 'agent', name: key.name, keyId: key.id },
    scopes: key.scopes,
    pathPrefixes: key.pathPrefixes,
  };
}
