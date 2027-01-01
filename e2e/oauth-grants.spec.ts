import { createHash, randomBytes } from 'node:crypto';
import { expect, expectToast, test, type Theme } from './fixtures';
import type { Page } from '@playwright/test';

const REDIRECT = 'http://127.0.0.1:43190/callback';
const WIDTHS = [
  { name: 'desktop', viewport: { width: 1440, height: 900 } },
  { name: 'phone', viewport: { width: 390, height: 844 } },
];

async function expectNoSideScroll(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
}

async function authorizeInBrowser(page: Page, clientName: string, theme: Theme) {
  const registered = await page.request.post('/api/oauth/register', {
    data: { client_name: clientName, redirect_uris: [REDIRECT], scope: 'read write tree delete offline_access' },
  });
  expect(registered.status(), await registered.text()).toBe(201);
  const { client_id: clientId } = (await registered.json()) as { client_id: string };

  const verifier = `e2e-verifier-${randomBytes(24).toString('hex')}`;
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    scope: 'read write tree delete offline_access',
    state: 'e2e',
  });
  await page.goto(`/api/oauth/authorize?${query}`);

  await expect(page.getByRole('heading', { level: 1 })).toContainText(clientName);
  if (theme === 'sky') await expect(page.locator('html')).toHaveClass(/(^|\s)sky(\s|$)/);
  const spaces = page.locator('input[name="grant_space"]');
  await expect(spaces.first()).not.toBeChecked();
  await expect(page.locator('input[name="grant_scope"][value="delete"]')).not.toBeChecked();
  await expect(page.locator('input[name="grant_write_mode"][value="propose"]')).toBeChecked();
  await expect(page.locator('input[name="grant_days"][value="30"]')).toBeChecked();
  await expectNoSideScroll(page);

  await page.getByRole('button', { name: '允许访问' }).click();
  await expect(page.getByRole('alert')).toContainText('请至少选择一个空间');
  await expectNoSideScroll(page);

  await page.locator('input[name="grant_space"][value="space_main"]').check();
  await page.locator('input[name="grant_scope"][value="write"]').check();
  const [callback] = await Promise.all([
    page.waitForRequest((request) => request.url().startsWith(REDIRECT)),
    page.getByRole('button', { name: '允许访问' }).click(),
  ]);
  const code = new URL(callback.url()).searchParams.get('code');
  expect(code).toBeTruthy();

  const token = await page.request.post('/api/oauth/token', {
    form: { grant_type: 'authorization_code', code: code!, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier },
  });
  expect(token.status(), await token.text()).toBe(200);
}

for (const width of WIDTHS) {
  test(`an app is authorized with chosen limits, then narrowed and revoked in /keys (${width.name})`, async ({ page, tag, theme }) => {
    await page.setViewportSize(width.viewport);
    const clientName = `E2E Agent ${tag}-${width.name}`;
    await authorizeInBrowser(page, clientName, theme);

    await page.goto('/keys');
    const panel = page.locator('section[aria-labelledby="oauth-grants-title"]');
    await expect(panel.getByRole('heading', { name: '我授权的应用' })).toBeVisible();
    const card = panel.locator('[data-grant-id]').filter({ hasText: clientName });
    await expect(card).toBeVisible();
    await expect(card).toContainText('先提交提案');
    await expect(card).toContainText('全部页面');
    await expectNoSideScroll(page);

    await card.getByRole('button', { name: '修改' }).click();
    const editor = card.getByRole('form');
    await editor.locator('input[name="scopes"][value="write"]').uncheck();
    await editor.locator('input[name="pathPrefixes"]').fill('guides');
    await editor.locator('input[type="radio"][value="7"]').check();
    await expectNoSideScroll(page);
    await editor.getByRole('button', { name: '保存' }).click();
    await expectToast(page, '已保存');
    await expect(card).toContainText('guides/');
    await expect(card).not.toContainText('新建与修改页面');

    await card.getByRole('button', { name: '撤销' }).click();
    await card.getByRole('button', { name: '再次点击确认撤销' }).click();
    await expectToast(page, '已撤销授权');
    await expect(panel.locator('[data-grant-id]').filter({ hasText: clientName })).toHaveCount(0);
  });
}
