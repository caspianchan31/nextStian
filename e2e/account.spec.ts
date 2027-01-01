import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { OWNER, expect, expectTheme, ownerPassword, test } from './fixtures';

const PHONE = { width: 390, height: 844 };

/** Calls an admin endpoint from inside the signed-in page, the way the console does. */
async function adminCall(page: Page, method: 'POST' | 'PUT', url: string, data: Record<string, unknown>) {
  return page.evaluate(
    async ({ method, url, data }) => {
      const response = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    },
    { method, url, data },
  );
}

async function signInHere(page: Page, email: string, password: string) {
  await page.getByLabel('邮箱地址').fill(email);
  await page.getByPlaceholder('输入登录密码…').fill(password);
  await page.getByRole('button', { name: '登录控制台' }).click();
}

const notFoundText = (page: Page) =>
  page.getByRole('heading', { level: 1, name: '找不到这个页面' }).locator('..').innerText();

test('a visitor on a private page signs in from the missing-page screen and comes back', async ({
  page,
  newGuestPage,
  tag,
  theme,
}) => {
  const title = `E2E Private ${tag}`;
  const created = await page.request.post('/api/v1/pages', {
    data: { space: 'main', path: `e2e-${tag}-private.mdx`, title, content: 'Only for members.' },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { docId } = (await created.json()) as { docId: string };
  await page.goto('/keys');
  const restricted = await adminCall(page, 'PUT', `/api/admin/doc/permissions?space=main&documentId=${docId}`, {
    accessMode: 'restricted',
    grants: [],
  });
  expect(restricted.status, JSON.stringify(restricted.body)).toBe(200);
  const privatePath = `/docs/main/e2e-${tag}-private`;
  const privateUrl = `${privatePath}?from=share#top`;

  const guest = await newGuestPage();
  await guest.setViewportSize(PHONE);

  /* A restricted page, a missing page and a missing space look the same. */
  const screens: string[] = [];
  for (const url of [privateUrl, `/docs/main/e2e-${tag}-missing`, `/docs/nospace-${tag}/plan`]) {
    const response = await guest.goto(url);
    expect(response?.status()).toBe(404);
    await expect(guest.getByRole('main').getByRole('link', { name: '登录' })).toBeVisible();
    screens.push(await notFoundText(guest));
  }
  expect(new Set(screens).size).toBe(1);
  expect(screens[0]).not.toContain(title);

  await guest.goto(privateUrl);
  await expectTheme(guest, theme);
  const login = guest.getByRole('main').getByRole('link', { name: '登录' });
  await expect(login).toBeInViewport();
  await login.click();
  await expect(guest).toHaveURL(/\/login\?return_to=/);
  await signInHere(guest, OWNER.email, ownerPassword());

  await expect(guest).toHaveURL(new RegExp(`${privatePath}\\?from=share#top$`));
  await expect(guest.getByRole('heading', { level: 1, name: title })).toBeVisible();
});

test('sign-in ignores a return address on another site', async ({ newGuestPage }) => {
  const guest = await newGuestPage();
  await guest.goto('/login?return_to=%2F%2Fevil.example%2Fsteal');
  await signInHere(guest, OWNER.email, ownerPassword());
  await expect(guest).toHaveURL(/127\.0\.0\.1:\d+\/keys$/);
});

test('a member changes their password from the account menu and other devices are signed out', async ({
  page,
  newGuestPage,
  tag,
  theme,
}) => {
  const email = `member-${tag}@example.com`;
  const name = `Member ${tag}`;
  const oldPassword = `Old-${randomBytes(9).toString('hex')}`;
  const newPassword = `New-${randomBytes(9).toString('hex')}`;

  await page.goto('/keys');
  const invite = await adminCall(page, 'POST', '/api/admin/invitations', { email });
  expect(invite.status).toBe(200);

  const device = await newGuestPage();
  await device.goto(`/invite/${String(invite.body.token)}`);
  await device.getByLabel('你的姓名').fill(name);
  await device.getByPlaceholder('设置高强度密码…').fill(oldPassword);
  await device.getByRole('button', { name: '创建账号并登录' }).click();
  await expect(device).toHaveURL(/\/keys$/);

  const otherDevice = await newGuestPage();
  await otherDevice.goto('/login');
  await signInHere(otherDevice, email, oldPassword);
  await expect(otherDevice).toHaveURL(/\/keys$/);

  await device.goto('/docs/main');
  await expectTheme(device, theme);
  await device.getByRole('button', { name: `账号菜单：${name}` }).click();
  await device.getByRole('menuitem', { name: '修改密码' }).click();
  await expect(device).toHaveURL(/\/account#change-password$/);

  await device.setViewportSize(PHONE);
  const panel = device.locator('#change-password');
  await expect(panel.getByRole('heading', { name: '修改密码' })).toBeVisible();
  const submit = panel.getByRole('button', { name: '修改密码' });

  await panel.getByLabel('当前密码', { exact: true }).fill('not-my-password');
  await panel.getByLabel('新密码（至少 8 位）').fill(newPassword);
  await panel.getByLabel('再输一次新密码').fill(newPassword);
  await submit.click();
  await expect(panel.getByRole('alert')).toHaveText('当前密码不正确');

  await panel.getByLabel('当前密码', { exact: true }).fill(oldPassword);
  await submit.click();
  await expect(panel.getByRole('status')).toHaveText('密码已修改，其他设备上的登录已失效。');
  await expect(submit).toBeInViewport();

  await device.reload();
  await expect(device.locator('#change-password')).toBeVisible();
  await otherDevice.goto('/account');
  await expect(otherDevice.getByRole('heading', { name: '登录 NextStian 工作区' })).toBeVisible();

  const fresh = await newGuestPage();
  await fresh.goto('/login');
  await signInHere(fresh, email, oldPassword);
  await expect(fresh.getByRole('alert').filter({ hasText: '邮箱或密码不正确' })).toBeVisible();
  await fresh.getByPlaceholder('输入登录密码…').fill(newPassword);
  await fresh.getByRole('button', { name: '登录控制台' }).click();
  await expect(fresh).toHaveURL(/\/keys$/);
});
