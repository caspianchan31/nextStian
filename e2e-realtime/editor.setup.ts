import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { EDITOR, EDITOR_STATE } from './fixtures';

test('the owner invites a second editor, who signs up', async ({ page, browser, baseURL }) => {
  await page.goto('/team');
  await page.getByLabel('绑定邮箱').fill(EDITOR.email);
  await page.getByRole('group', { name: '选择对方能做什么' }).getByRole('button', { name: '编辑者' }).click();
  await page.getByRole('button', { name: '生成邀请链接' }).click();
  const inviteLink = page.locator('code').filter({ hasText: '/invite/' });
  await expect(inviteLink).toBeVisible();
  const inviteUrl = (await inviteLink.textContent())!.trim();

  const context = await browser.newContext({ baseURL, locale: 'zh-CN', storageState: { cookies: [], origins: [] } });
  const guest = await context.newPage();
  await guest.goto(inviteUrl);
  await guest.getByLabel('你的姓名').fill(EDITOR.name);
  await guest.getByPlaceholder('设置高强度密码…').fill(`Editor-${randomBytes(9).toString('hex')}`);
  await guest.getByRole('button', { name: '创建账号并登录' }).click();
  await expect(guest).toHaveURL(/\/docs\/main$/);
  await context.storageState({ path: EDITOR_STATE });
  await context.close();
});
