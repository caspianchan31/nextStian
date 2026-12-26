import path from 'node:path';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';

export async function readTextIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  const text = await readTextIfExists(file);
  return text === null ? fallback : (JSON.parse(text) as T);
}

/** Write through a temp file so readers never see a half written document. */
export async function writeFileAtomic(file: string, content: string) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temp, content, 'utf8');
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) {
        await rm(temp, { force: true });
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}

export async function writeJsonAtomic(file: string, value: unknown) {
  await writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

const globalLocks = globalThis as typeof globalThis & { __nextstianLocks?: Map<string, Promise<unknown>> };
const locks = (globalLocks.__nextstianLocks ??= new Map());

/** Serialises read-modify-write sequences inside this server process. */
export async function withLock<T>(name: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(name) ?? Promise.resolve();
  const next = previous.then(task, task);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  locks.set(name, settled);
  try {
    return await next;
  } finally {
    if (locks.get(name) === settled) locks.delete(name);
  }
}
