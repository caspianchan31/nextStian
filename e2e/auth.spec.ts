import { OWNER, expect, expectHome, expectTheme, ownerPassword, test } from './fixtures';

test('signs in with email and password', async ({ newGuestPage, theme }) => {
  const page = await newGuestPage();
  await page.goto('/login');
  await page.getByLabel('邮箱地址').fill(OWNER.email);
  await page.getByPlaceholder('输入登录密码…').fill(ownerPassword());
  await page.getByRole('button', { name: '登录控制台' }).click();

  await expectHome(page, theme);
  await page.goto('/docs/main');
  await expect(page.getByRole('button', { name: `账号菜单：${OWNER.name}` })).toBeVisible();
  await expectTheme(page, theme);
});

test('the account menu switches to the sky theme and back', async ({ page, theme }) => {
  test.skip(theme !== 'light', 'starts from the default look');
  await page.goto('/docs/main');
  await expectTheme(page, 'light');

  await page.getByRole('button', { name: `账号菜单：${OWNER.name}` }).click();
  await page.getByRole('menuitem', { name: '切换到晴空主题' }).click();
  await expectTheme(page, 'sky');

  await page.getByRole('button', { name: `账号菜单：${OWNER.name}` }).click();
  await page.getByRole('menuitem', { name: '切回默认外观' }).click();
  await expectTheme(page, 'light');
});
