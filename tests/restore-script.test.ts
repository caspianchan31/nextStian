import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const windows = process.platform === 'win32';
const bash = windows ? 'C:\\Program Files\\Git\\bin\\bash.exe' : '/bin/bash';
const slash = (value: string) => value.replaceAll('\\', '/');

// A stand-in for `docker compose exec`: a readable "dump" starts with CUSTOM, followed by its listing.
const fakeDocker = `#!/usr/bin/env bash
case "$*" in
  *"pg_restore --list") content="$(cat)"; [[ "$content" == CUSTOM* ]] || exit 1; echo "\${content#CUSTOM}" ;;
  *"pg_restore -f /dev/null") content="$(cat)"; [[ "$content" != *TRUNCATED* ]] ;;
  *'DO $$'*) echo "\${@: -1}" >>"$FAKE_STATE/grants" ;;
  *"DROP TABLE"*) echo "\${@: -1}" >>"$FAKE_STATE/dropped" ;;
  *pg_restore*) cat >/dev/null; echo restored >>"$FAKE_STATE/restored" ;;
  *) exit 99 ;;
esac
`;

const entry = (table: string) => `215; 1259 16385 TABLE public ${table} nextstian\n`;
const olderBackup = `CUSTOM\n${entry('documents')}`;
const beforeGovernance = `${olderBackup}${entry('comment_threads')}`;
const currentBackup = `${beforeGovernance}${entry('space_member_grants')}`;

describe.skipIf(windows && !existsSync(bash))('restore-postgres.sh', { timeout: 60_000 }, () => {
  let dir = '';

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'nextstian-restore-'));
    await writeFile(path.join(dir, 'docker'), fakeDocker);
    await chmod(path.join(dir, 'docker'), 0o755);
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function restore(dump: string) {
    await writeFile(path.join(dir, 'backup.dump'), dump);
    const code = await new Promise<number>((resolve) => {
      execFile(
        bash,
        [
          '-c',
          'fake="$(cd "$1" && pwd)" && PATH="$fake:$PATH" exec bash scripts/restore-postgres.sh "$1/backup.dump" --confirm',
          'run',
          slash(dir),
        ],
        { env: { ...process.env, FAKE_STATE: slash(dir) } },
        (error) => resolve(error ? Number(error.code ?? 1) : 0),
      );
    });
    const read = (name: string) => readFile(path.join(dir, name), 'utf8').catch(() => '');
    return { code, dropped: await read('dropped'), grants: await read('grants'), restored: await read('restored') };
  }

  it.each([
    ['an empty file', ''],
    ['a plain SQL dump', '-- PostgreSQL database dump\nSELECT 1;\n'],
    ['another database', `CUSTOM\n${entry('invoices')}`],
    ['a truncated backup', `${olderBackup}TRUNCATED`],
  ])('touches nothing when given %s', async (_name, dump) => {
    const result = await restore(dump);
    expect(result.code).not.toBe(0);
    expect(result.dropped).toBe('');
    expect(result.grants).toBe('');
    expect(result.restored).toBe('');
  });

  it('keeps the collaboration tables when the backup has them', async () => {
    const result = await restore(currentBackup);
    expect(result).toMatchObject({ code: 0, restored: 'restored\n' });
    expect(result.dropped.trim()).toBe('document_search_index, document_links, document_link_sources');
  });

  it('drops them only for a backup that predates them', async () => {
    const result = await restore(olderBackup);
    expect(result.code).toBe(0);
    expect(result.dropped).toContain('comments, comment_threads');
  });

  it('removes the grant views only for a backup that predates them', async () => {
    const older = await restore(beforeGovernance);
    expect(older.code).toBe(0);
    expect(older.grants).toContain('IS NOT NULL THEN DROP VIEW space_members, document_permissions');
    await rm(path.join(dir, 'grants'));
    expect((await restore(currentBackup)).grants).not.toContain('DROP VIEW');
  });
});
