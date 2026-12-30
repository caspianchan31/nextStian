import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Each test file boots PostgreSQL (PGlite/WASM) in its own fork at about 0.5 GB, so Vitest's default
// worker count on many-core machines oversubscribes CPU and memory. 3 is also the default on 4-core CI.
const maxWorkers = Math.max(1, Math.min(3, availableParallelism() - 1));

export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('.', import.meta.url)) } },
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/support/pglite-snapshot.global-setup.ts'],
    setupFiles: ['tests/support/pglite-snapshot.setup.ts'],
    maxWorkers,
    testTimeout: 45_000,
    hookTimeout: 30_000,
  },
});
