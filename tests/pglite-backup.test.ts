import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, resetDbForTests, schema } from '../lib/db';
import { backupPglite, restorePglite } from '../lib/db/pglite-backup';

describe('PGlite backup and restore drill', { timeout: 180_000 }, () => {
  let root = '';
  let source = '';
  let backup = '';

  const open = (dataDir: string) => resetDbForTests({ dataDir, forcePglite: true });
  const slugs = async (dataDir: string) => {
    const db = await open(dataDir);
    const rows = await db.select({ slug: schema.spaces.slug }).from(schema.spaces);
    await closeDb();
    return rows.map((row) => row.slug).sort();
  };
  const addSpace = async (dataDir: string, slug: string) => {
    const db = await open(dataDir);
    await db.insert(schema.spaces).values({ id: `space_${slug}`, slug, name: slug });
    await closeDb();
  };

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'nextstian-backup-'));
    source = path.join(root, 'source');
    backup = path.join(root, 'backup.tar.gz');
    await addSpace(source, 'kept');
  });

  afterEach(async () => {
    await closeDb();
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('restores a backup into a new directory with the same rows', async () => {
    await backupPglite(source, backup);
    const target = path.join(root, 'restored');

    expect(await restorePglite(target, backup)).toBeNull();
    expect(await slugs(target)).toEqual(['kept', 'main']);
  });

  it('needs confirmation to replace data and keeps the old directory', async () => {
    await backupPglite(source, backup);
    await addSpace(source, 'later');

    await expect(restorePglite(source, backup)).rejects.toThrow('--confirm');
    expect(await slugs(source)).toEqual(['kept', 'later', 'main']);

    const previous = await restorePglite(source, backup, { confirm: true });
    expect(await slugs(source)).toEqual(['kept', 'main']);
    expect(await slugs(previous!)).toEqual(['kept', 'later', 'main']);
  });

  it('refuses while the database is open', async () => {
    await backupPglite(source, backup);
    await open(source);

    await expect(backupPglite(source, path.join(root, 'second.tar.gz'))).rejects.toThrow('already locked');
    await expect(restorePglite(source, backup, { confirm: true })).rejects.toThrow('already locked');
    expect(existsSync(path.join(root, 'second.tar.gz'))).toBe(false);
  });

  it('leaves the data alone when the backup is damaged, and never overwrites a backup', async () => {
    await backupPglite(source, backup);
    await expect(backupPglite(source, backup)).rejects.toThrow('already exists');
    const damaged = path.join(root, 'damaged.tar.gz');
    const bytes = await readFile(backup);
    await writeFile(damaged, bytes.subarray(0, Math.floor(bytes.length / 2)));

    await expect(restorePglite(source, damaged, { confirm: true })).rejects.toThrow();
    expect(await slugs(source)).toEqual(['kept', 'main']);
    expect(readdirSync(root).filter((name) => name.includes('restore'))).toEqual([]);
  });
});
