import { existsSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import { lockPgliteDataDir, PGLITE_LOCK_FILENAME } from './index';

function assertDiskDir(dataDir: string): void {
  if (dataDir === 'memory://') throw new Error('An in-memory PGlite database cannot be backed up or restored.');
}

/** Writes PGlite's own data directory tarball. Attachments are not part of it. */
export async function backupPglite(dataDir: string, output: string): Promise<number> {
  assertDiskDir(dataDir);
  if (!existsSync(path.join(dataDir, 'PG_VERSION'))) throw new Error(`No PGlite database at "${dataDir}".`);
  if (existsSync(output)) throw new Error(`"${output}" already exists; choose another file name.`);
  const unlock = lockPgliteDataDir(dataDir);
  try {
    const pglite = new PGlite(dataDir);
    try {
      await pglite.waitReady;
      const bytes = Buffer.from(await (await pglite.dumpDataDir('gzip')).arrayBuffer());
      writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 });
      return bytes.length;
    } finally {
      await pglite.close();
    }
  } finally {
    unlock();
  }
}

async function loadInto(dir: string, tar: Buffer): Promise<void> {
  const pglite = new PGlite({ dataDir: dir, loadDataDir: new Blob([new Uint8Array(tar)], { type: 'application/x-tar' }) });
  try {
    await pglite.waitReady;
    const result = await pglite.query<{ found: boolean }>("SELECT to_regclass('public.documents') IS NOT NULL AS found");
    if (!result.rows[0]?.found) throw new Error('The backup has no documents table, so it is not a NextStian backup.');
  } finally {
    if (!pglite.closed) await pglite.close().catch(() => undefined);
  }
}

/**
 * Loads a backup beside the data directory and swaps it in only after it opens. Existing data needs
 * `confirm` and is renamed, never deleted. Returns where the old data went, if there was any.
 */
export async function restorePglite(
  dataDir: string,
  input: string,
  { confirm = false }: { confirm?: boolean } = {},
): Promise<string | null> {
  assertDiskDir(dataDir);
  const tar = gunzipSync(readFileSync(input));
  const unlock = lockPgliteDataDir(dataDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const staging = `${dataDir}.restore-tmp-${stamp}`;
  try {
    const hasData = readdirSync(dataDir).some((name) => name !== PGLITE_LOCK_FILENAME);
    if (hasData && !confirm) {
      throw new Error(`"${dataDir}" is not empty. Re-run with --confirm; the current data is kept in a renamed directory.`);
    }
    await loadInto(staging, tar);
    rmSync(path.join(staging, PGLITE_LOCK_FILENAME), { force: true });
    let previous: string | null = null;
    if (hasData) {
      previous = `${dataDir}.before-restore-${stamp}`;
      renameSync(dataDir, previous);
    } else {
      unlock();
      rmdirSync(dataDir);
    }
    try {
      if (previous) rmSync(path.join(previous, PGLITE_LOCK_FILENAME), { force: true });
      renameSync(staging, dataDir);
    } catch (error) {
      if (previous) {
        try {
          renameSync(previous, dataDir);
        } catch {
          throw new Error(
            `Restore failed and the old data could not be moved back. It is in "${previous}"; rename it to "${dataDir}" before starting the server.`,
            { cause: error },
          );
        }
      }
      throw error;
    }
    return previous;
  } finally {
    rmSync(staging, { recursive: true, force: true });
    unlock();
  }
}
