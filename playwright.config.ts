import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { OWNER_STATE, type ThemeOptions } from './e2e/fixtures';

const port = Number(process.env.E2E_PORT ?? 3100);
const baseURL = `http://127.0.0.1:${port}`;

// Worker processes load this file again and inherit these from the runner, so every value stays the same.
process.env.E2E_SETUP_TOKEN ??= `e2e-setup-${randomBytes(18).toString('hex')}`;
process.env.E2E_OWNER_PASSWORD ??= `E2eOwner-${randomBytes(12).toString('hex')}`;
process.env.E2E_AUTH_SECRET ??= `e2e-secret-${randomBytes(24).toString('hex')}`;
process.env.E2E_DATA_DIR ??= mkdtempSync(path.join(os.tmpdir(), 'nextstian-e2e-'));

const desktop = { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } };
/* The editor flows also run in Safari's engine and on phones, where the block editor has the most to get wrong. */
const editorFlows = /(block-editor|editor-preview)\.spec\.ts$/;

export default defineConfig<ThemeOptions>({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL,
    locale: 'zh-CN',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'setup', testMatch: /owner\.setup\.ts/, use: desktop },
    {
      name: 'default',
      testMatch: /\.spec\.ts$/,
      dependencies: ['setup'],
      use: { ...desktop, storageState: OWNER_STATE, theme: 'light' },
    },
    {
      name: 'sky',
      testMatch: /\.spec\.ts$/,
      dependencies: ['setup'],
      use: { ...desktop, storageState: OWNER_STATE, theme: 'sky' },
    },
    {
      name: 'webkit',
      testMatch: editorFlows,
      dependencies: ['setup'],
      use: { ...devices['Desktop Safari'], viewport: { width: 1440, height: 900 }, storageState: OWNER_STATE, theme: 'light' },
    },
    {
      name: 'iphone',
      testMatch: editorFlows,
      dependencies: ['setup'],
      use: { ...devices['iPhone 13'], storageState: OWNER_STATE, theme: 'light' },
    },
    {
      name: 'android',
      testMatch: editorFlows,
      dependencies: ['setup'],
      use: { ...devices['Pixel 7'], storageState: OWNER_STATE, theme: 'light' },
    },
  ],
  webServer: {
    command: `node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port ${port}`,
    url: `${baseURL}/api/health/ready`,
    timeout: 120_000,
    reuseExistingServer: false,
    stdout: 'pipe',
    env: {
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      NEXTSTIAN_DATA_DIR: process.env.E2E_DATA_DIR,
      BETTER_AUTH_SECRET: process.env.E2E_AUTH_SECRET,
      BETTER_AUTH_URL: baseURL,
      NEXTSTIAN_SETUP_TOKEN: process.env.E2E_SETUP_TOKEN,
    },
  },
});
