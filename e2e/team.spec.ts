import { randomBytes } from 'node:crypto';
import type { Page } from '@playwright/test';
import { OWNER, expect, expectHome, expectTheme, test } from './fixtures';

const PHONE = { width: 390, height: 844 };

async function expectNoSideScroll(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
}

test('the owner reaches team management on its own page, also from old /keys links', async ({ page, theme }) => {
  await page.goto('/docs/main');
  await expectTheme(page, theme);
  await page.getByRole('button', { name: `账号菜单：${OWNER.name}` }).click();
  await page.getByRole('menuitem', { name: '团队成员' }).click();
  await expect(page).toHaveURL(/\/team$/);
  await expect(page.getByRole('heading', { level: 1, name: '团队成员与邀请' })).toBeVisible();
  await expect(page.getByRole('button', { name: '生成邀请链接' })).toBeVisible();
  await expect(page.getByText(OWNER.email).first()).toBeVisible();

  await page.goto('/keys');
  await expect(page.getByRole('heading', { level: 1, name: 'API Key 与已授权应用' })).toBeVisible();
  await expect(page.getByRole('button', { name: '签发新 Key' })).toBeVisible();
  await expect(page.getByRole('button', { name: '生成邀请链接' })).toHaveCount(0);
  await page.getByRole('main').getByRole('link', { name: '团队成员' }).click();
  await expect(page).toHaveURL(/\/team$/);

  for (const old of ['/keys#members', '/keys#invitations', '/keys?tab=members', '/keys?section=invite']) {
    await page.goto(old);
    await expect(page).toHaveURL(/\/team$/);
  }

  if (theme === 'light') {
    await page.goto('/docs/main');
    await page.keyboard.press('Control+K');
    await page.getByPlaceholder('搜索页面标题、内容或快捷指令…').fill('团队');
    await page.getByRole('option', { name: /团队成员/ }).click();
    await expect(page).toHaveURL(/\/team$/);
  }

  await page.setViewportSize(PHONE);
  await page.goto('/team');
  await expect(page.getByRole('button', { name: '生成邀请链接' })).toBeVisible();
  await expectNoSideScroll(page);
});

test('a member and a visitor see no team management', async ({ page, newGuestPage, tag, theme }) => {
  await page.goto('/team');
  const invite = await page.evaluate(async (email) => {
    const response = await fetch('/api/admin/invitations', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    return { status: response.status, body: (await response.json()) as { token?: string } };
  }, `team-member-${tag}@example.com`);
  expect(invite.status).toBe(200);

  const name = `Team Member ${tag}`;
  const member = await newGuestPage();
  await member.goto(`/invite/${String(invite.body.token)}`);
  await member.getByLabel('你的姓名').fill(name);
  await member.getByPlaceholder('设置高强度密码…').fill(`Member-${randomBytes(9).toString('hex')}`);
  await member.getByRole('button', { name: '创建账号并登录' }).click();
  await expectHome(member, theme);
  await member.goto('/keys');
  await expectTheme(member, theme);
  await expect(member.getByRole('main').getByRole('link', { name: '团队成员' })).toHaveCount(0);

  await member.getByRole('button', { name: `账号菜单：${name}` }).click();
  await expect(member.getByRole('menuitem', { name: 'API Key 与接入' })).toBeVisible();
  await expect(member.getByRole('menuitem', { name: '团队成员' })).toHaveCount(0);
  await member.keyboard.press('Escape');

  await member.goto('/team');
  await expect(member.getByText('需要管理员权限')).toBeVisible();
  await expect(member.getByRole('button', { name: '生成邀请链接' })).toHaveCount(0);

  const guest = await newGuestPage();
  await guest.goto('/team');
  await expect(guest.getByRole('button', { name: '登录控制台' })).toBeVisible();
  await expect(guest.getByRole('button', { name: '生成邀请链接' })).toHaveCount(0);
});
