import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { OWNER_STATE, type ThemeOptions } from './e2e/fixtures';

/*
 * Browser flows with realtime collaboration switched on (NEXTSTIAN_REALTIME=1), served by the
 * realtime start entry. Kept apart from playwright.config.ts, whose flows run with the switch off.
 */
const port = Number(process.env.E2E_REALTIME_PORT ?? 3200);
const baseURL = `http://127.0.0.1:${port}`;

// Worker processes load this file again and inherit these from the runner, so every value stays the same.
process.env.E2E_SETUP_TOKEN ??= `e2e-setup-${randomBytes(18).toString('hex')}`;
process.env.E2E_OWNER_PASSWORD ??= `E2eOwner-${randomBytes(12).toString('hex')}`;
process.env.E2E_AUTH_SECRET ??= `e2e-secret-${randomBytes(24).toString('hex')}`;
process.env.E2E_REALTIME_DATA_DIR ??= mkdtempSync(path.join(os.tmpdir(), 'nextstian-e2e-realtime-'));

const desktop = { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 900 } };
/* Phones run the two-person flow only; desktops run everything else. */
const PHONE = /@phone/;

export default defineConfig<ThemeOptions>({
  testDir: 'e2e-realtime',
  outputDir: 'test-results/realtime',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI
    ? [['list'], ['html', { open: 'never', outputFolder: 'playwright-report/realtime' }]]
    : 'list',
  use: {
    baseURL,
    locale: 'zh-CN',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'setup', testDir: 'e2e', testMatch: /owner\.setup\.ts/, use: desktop },
    {
      name: 'editor-setup',
      testMatch: /editor\.setup\.ts/,
      dependencies: ['setup'],
      use: { ...desktop, storageState: OWNER_STATE },
    },
    {
      name: 'default',
      testMatch: /\.spec\.ts$/,
      grepInvert: PHONE,
      dependencies: ['editor-setup'],
      use: { ...desktop, storageState: OWNER_STATE, theme: 'light' },
    },
    {
      name: 'sky',
      testMatch: /\.spec\.ts$/,
      grepInvert: PHONE,
      dependencies: ['editor-setup'],
      use: { ...desktop, storageState: OWNER_STATE, theme: 'sky' },
    },
    {
      name: 'android',
      testMatch: /\.spec\.ts$/,
      grep: PHONE,
      dependencies: ['editor-setup'],
      use: { ...devices['Pixel 7'], storageState: OWNER_STATE, theme: 'light' },
    },
    {
      name: 'iphone',
      testMatch: /\.spec\.ts$/,
      grep: PHONE,
      dependencies: ['editor-setup'],
      use: { ...devices['iPhone 13'], storageState: OWNER_STATE, theme: 'sky' },
    },
  ],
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
      NEXTSTIAN_DATA_DIR: process.env.E2E_REALTIME_DATA_DIR,
      BETTER_AUTH_SECRET: process.env.E2E_AUTH_SECRET,
      BETTER_AUTH_URL: baseURL,
      NEXTSTIAN_SETUP_TOKEN: process.env.E2E_SETUP_TOKEN,
    },
  },
});
