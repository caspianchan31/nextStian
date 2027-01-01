import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hashPassword } from 'better-auth/crypto';
import { sql } from 'drizzle-orm';
import { DEFAULT_SPACE_ID, ensureDbReady, schema } from '@/lib/db';
import { DocsError } from '../errors';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from './password-rules';
import { createUserPrincipal, type UserPrincipal } from './types';

const SETUP_ADVISORY_LOCK_KEY = 428910371;
export const MIN_SETUP_TOKEN_LENGTH = 24;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function normalizeEmail(input: string): string {
  if (typeof input !== 'string' || input.includes('\0') || /[\u0000-\u001f]/.test(input)) {
    throw new DocsError('bad_request', 'Please provide a valid email address');
  }
  const normalized = input.trim().toLowerCase();
  if (!normalized || normalized.length > 254 || !EMAIL_PATTERN.test(normalized)) {
    throw new DocsError('bad_request', 'Please provide a valid email address');
  }
  return normalized;
}

export function normalizeUserName(input: string): string {
  if (typeof input !== 'string' || input.includes('\0')) {
    throw new DocsError('bad_request', 'Name must be 1 to 80 printable characters');
  }
  const normalized = input.trim();
  if (normalized.length < 1 || normalized.length > 80 || /[\u0000-\u001f]/.test(normalized)) {
    throw new DocsError('bad_request', 'Name must be 1 to 80 printable characters');
  }
  return normalized;
}

export function validatePassword(input: string): string {
  if (
    typeof input !== 'string' ||
    input.includes('\0') ||
    input.length < MIN_PASSWORD_LENGTH ||
    input.length > MAX_PASSWORD_LENGTH
  ) {
    throw new DocsError(
      'bad_request',
      `Password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters without NUL bytes`,
    );
  }
  return input;
}

export function isSetupTokenConfigured(): boolean {
  const token = (process.env.NEXTSTIAN_SETUP_TOKEN ?? '').trim();
  return token.length >= MIN_SETUP_TOKEN_LENGTH && !token.includes('\0');
}

export function verifySetupToken(candidate: string): boolean {
  if (typeof candidate !== 'string' || candidate.includes('\0')) return false;
  const expected = (process.env.NEXTSTIAN_SETUP_TOKEN ?? '').trim();
  const actual = candidate.trim();
  if (expected.length < MIN_SETUP_TOKEN_LENGTH || actual.length === 0) return false;
  return timingSafeEqual(sha256(actual), sha256(expected));
}

export async function countUsers(): Promise<number> {
  const db = await ensureDbReady();
  const result = await db.execute<{ count: number }>(sql`SELECT count(*)::int AS count FROM "user"`);
  return Number(result.rows[0]?.count ?? 0);
}

export async function needsInitialSetup(): Promise<boolean> {
  return (await countUsers()) === 0;
}

export interface CreateInitialOwnerInput {
  email: string;
  name: string;
  password: string;
  setupToken?: string;
  /** Only true for local CLI (`scripts/setup.ts`); HTTP routes MUST keep this false. */
  skipTokenCheck?: boolean;
}

export async function createInitialOwner(input: CreateInitialOwnerInput): Promise<UserPrincipal> {
  const db = await ensureDbReady();

  if ((await countUsers()) > 0) {
    throw new DocsError('forbidden', 'Initial setup has already been completed');
  }

  if (!input.skipTokenCheck) {
    if (!isSetupTokenConfigured()) {
      throw new DocsError(
        'forbidden',
        'Web setup is disabled: set NEXTSTIAN_SETUP_TOKEN or run "npm run setup".',
      );
    }
    if (!input.setupToken || !verifySetupToken(input.setupToken)) {
      throw new DocsError('forbidden', 'Invalid setup token');
    }
  }

  const email = normalizeEmail(input.email);
  const name = normalizeUserName(input.name);
  const password = validatePassword(input.password);
  const passwordHash = await hashPassword(password);

  const userId = `usr_${randomBytes(12).toString('hex')}`;
  const accountId = `acc_${randomBytes(12).toString('hex')}`;
  const now = new Date();

  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${SETUP_ADVISORY_LOCK_KEY})`);
    const existing = await tx.execute<{ count: number }>(sql`SELECT count(*)::int AS count FROM "user"`);
    if (Number(existing.rows[0]?.count ?? 0) > 0) {
      throw new DocsError('forbidden', 'Initial setup has already been completed');
    }

    await tx.insert(schema.user).values({
      id: userId,
      name,
      email,
      emailVerified: true,
      role: 'owner',
      createdAt: now,
      updatedAt: now,
    });

    await tx.insert(schema.account).values({
      id: accountId,
      accountId: userId,
      providerId: 'credential',
      userId,
      password: passwordHash,
      createdAt: now,
      updatedAt: now,
    });

    await tx
      .insert(schema.spaceMemberGrants)
      .values({
        spaceId: DEFAULT_SPACE_ID,
        userId,
        role: 'owner',
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing({ target: [schema.spaceMemberGrants.spaceId, schema.spaceMemberGrants.userId] });
  });

  return createUserPrincipal({
    id: userId,
    email,
    name,
    role: 'owner',
  });
}

function upsertEnvLine(
  content: string,
  key: string,
  value: string,
  force: boolean,
): { content: string; updated: boolean } {
  const pattern = new RegExp(`^(${key})=(.*)$`, 'm');
  const match = pattern.exec(content);

  if (match) {
    const existingValue = match[2].trim();
    if (existingValue !== '' && !force) {
      return { content, updated: false };
    }
    return {
      content: content.replace(pattern, `${key}=${value}`),
      updated: true,
    };
  }

  const separator = content === '' || content.endsWith('\n') ? '' : '\n';
  return {
    content: `${content}${separator}${key}=${value}\n`,
    updated: true,
  };
}

export function parseEnvContent(content: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    let key = line.slice(0, eqIndex).trim();
    if (key.startsWith('export ')) {
      key = key.slice('export '.length).trim();
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }
  return parsed;
}

/**
 * Loads KEY=VALUE pairs from an env file (default `.env.local`) into `targetEnv`
 * without overriding any variable that is already defined in `targetEnv`.
 */
export async function loadEnvFileIntoProcess(
  envFile = '.env.local',
  targetEnv: Record<string, string | undefined> = process.env,
): Promise<{ envPath: string; loadedKeys: string[] }> {
  const envPath = path.resolve(/* turbopackIgnore: true */ envFile);
  const content = await readFile(/* turbopackIgnore: true */ envPath, 'utf8').catch(() => null);
  if (content === null) {
    return { envPath, loadedKeys: [] };
  }

  const parsed = parseEnvContent(content);
  const loadedKeys: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (targetEnv[key] === undefined) {
      targetEnv[key] = value;
      loadedKeys.push(key);
    }
  }
  return { envPath, loadedKeys };
}

export async function ensureEnvSecrets(options: {
  envFile?: string;
  force?: boolean;
}): Promise<{ envPath: string; writtenKeys: string[]; keptKeys: string[] }> {
  const envPath = path.resolve(/* turbopackIgnore: true */ options.envFile ?? '.env.local');
  const force = Boolean(options.force);
  let content = await readFile(/* turbopackIgnore: true */ envPath, 'utf8').catch(() => '');

  const entries: Array<[string, string]> = [
    ['BETTER_AUTH_SECRET', randomBytes(32).toString('hex')],
    ['NEXTSTIAN_SETUP_TOKEN', randomBytes(32).toString('hex')],
  ];

  const writtenKeys: string[] = [];
  const keptKeys: string[] = [];

  for (const [key, value] of entries) {
    const result = upsertEnvLine(content, key, value, force);
    content = result.content;
    if (result.updated) {
      writtenKeys.push(key);
    } else {
      keptKeys.push(key);
    }
  }

  if (writtenKeys.length > 0) {
    await writeFile(envPath, content, { encoding: 'utf8', mode: 0o600 });
  }

  return { envPath, writtenKeys, keptKeys };
}
