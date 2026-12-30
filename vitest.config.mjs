import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Each test file runs PostgreSQL (PGlite/WASM) in its own fork at roughly 0.5-0.7 GB, so memory
// runs out long before cores do. Machines with 5 or fewer logical CPUs keep Vitest's default.
const maxWorkers = Math.max(1, Math.min(4, availableParallelism() - 1));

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
