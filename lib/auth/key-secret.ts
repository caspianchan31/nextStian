import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { resolveAuthSecret } from './better-auth';

const VERSION = 'v1';
const HKDF_INFO = 'nextstian:api-key-recovery:v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;

const encryptionKey = () =>
  Buffer.from(hkdfSync('sha256', resolveAuthSecret(), '', HKDF_INFO, 32));

/** Encrypts an API key for later recovery. The ciphertext only opens for the same key id. */
export function sealKeySecret(keyId: string, token: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(keyId, 'utf8'));
  const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return [VERSION, ...[iv, cipher.getAuthTag(), data].map((part) => part.toString('base64url'))].join('.');
}

/** Returns `null` when the ciphertext was altered, moved to another key, or sealed with another secret. */
export function openKeySecret(keyId: string, sealed: string): string | null {
  const [version, ...parts] = sealed.split('.');
  if (version !== VERSION || parts.length !== 3) return null;
  const [iv, tag, data] = parts.map((part) => Buffer.from(part, 'base64url'));
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return null;
  const key = encryptionKey();
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(keyId, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
