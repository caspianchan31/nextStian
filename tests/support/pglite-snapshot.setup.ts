import { readFileSync } from 'node:fs';
import type { PGliteOptions } from '@electric-sql/pglite';
import { inject, vi } from 'vitest';

vi.mock('@electric-sql/pglite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@electric-sql/pglite')>();
  const snapshot = new Blob([readFileSync(inject('pgliteSnapshotPath'))], { type: 'application/x-tar' });

  class SnapshotPGlite extends actual.PGlite {
    constructor(dataDirOrOptions?: string | PGliteOptions, extraOptions?: PGliteOptions) {
      const options =
        typeof dataDirOrOptions === 'string' ? { ...extraOptions, dataDir: dataDirOrOptions } : { ...dataDirOrOptions };
      const inMemory = options.dataDir === undefined || options.dataDir === 'memory://';
      super(inMemory ? { loadDataDir: snapshot, ...options } : options);
    }
  }

  return { ...actual, PGlite: SnapshotPGlite };
});
