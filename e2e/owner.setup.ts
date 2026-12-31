import { expect, test } from '@playwright/test';
import { OWNER, OWNER_STATE, ownerPassword, setupToken } from './fixtures';

test('first run creates the owner through /setup and signs in', async ({ page }) => {
  await page.goto('/setup');
  await page.getByPlaceholder('粘贴 NEXTSTIAN_SETUP_TOKEN…').fill(setupToken());
  await page.getByLabel('管理员姓名').fill(OWNER.name);
  await page.getByLabel('登录邮箱').fill(OWNER.email);
  await page.getByPlaceholder('设置高强度密码…').fill(ownerPassword());
  await page.getByRole('button', { name: '完成初始化并登录' }).click();

  await expect(page).toHaveURL(/\/keys$/);
  await expect(page.getByRole('button', { name: `账号菜单：${OWNER.name}` })).toBeVisible();

  await page.goto('/setup');
  await expect(page.getByRole('heading', { name: '站点已完成初始化' })).toBeVisible();
  await page.context().storageState({ path: OWNER_STATE });
});
