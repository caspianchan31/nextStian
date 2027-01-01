import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';

/*
 * Takes the README screenshots and the social preview from demo data in a fresh PGlite instance.
 * Runs the realtime start entry so the collaboration shot can show two people. Not part of the test
 * suite; `.github/workflows/screenshots.yml` runs it and uploads the images.
 */
const port = Number(process.env.SCREENSHOTS_PORT ?? 3300);
const baseURL = `http://127.0.0.1:${port}`;

process.env.E2E_SETUP_TOKEN ??= `shots-setup-${randomBytes(18).toString('hex')}`;
process.env.E2E_OWNER_PASSWORD ??= `ShotsOwner-${randomBytes(12).toString('hex')}`;
process.env.E2E_AUTH_SECRET ??= `shots-secret-${randomBytes(24).toString('hex')}`;
process.env.SCREENSHOTS_DATA_DIR ??= mkdtempSync(path.join(os.tmpdir(), 'nextstian-screenshots-'));

export default defineConfig({
  testDir: 'e2e-screenshots',
  outputDir: 'test-results/screenshots',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  timeout: 300_000,
  expect: { timeout: 20_000 },
  reporter: 'list',
  use: {
    ...devices['Desktop Chrome'],
    viewport: { width: 1440, height: 900 },
    baseURL,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `node server.mjs --hostname 127.0.0.1 --port ${port}`,
    url: `${baseURL}/api/health/ready`,
    timeout: 120_000,
    reuseExistingServer: false,
    stdout: 'pipe',
    env: {
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      NEXTSTIAN_REALTIME: '1',
      NEXTSTIAN_DATA_DIR: process.env.SCREENSHOTS_DATA_DIR,
      BETTER_AUTH_SECRET: process.env.E2E_AUTH_SECRET,
      BETTER_AUTH_URL: baseURL,
      NEXTSTIAN_SETUP_TOKEN: process.env.E2E_SETUP_TOKEN,
    },
  },
});
