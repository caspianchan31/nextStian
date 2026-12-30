import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    pgliteSnapshotPath: string;
  }
}

/**
 * `new PGlite()` runs a WASM initdb every time (seconds of CPU and several hundred MB). Run it once
 * per test run and let in-memory instances boot from the resulting empty, unmigrated data directory.
 */
export default async function setup(project: TestProject) {
  const dir = await mkdtemp(path.join(tmpdir(), 'nextstian-pglite-snapshot-'));
  const snapshotPath = path.join(dir, 'initdb.tar');
  const pglite = new PGlite();
  await pglite.waitReady;
  const dump = await pglite.dumpDataDir('none');
  await pglite.close();
  await writeFile(snapshotPath, Buffer.from(await dump.arrayBuffer()));
  project.provide('pgliteSnapshotPath', snapshotPath);
  return () => rm(dir, { recursive: true, force: true });
}
