import { randomBytes } from 'node:crypto';
import { expect, expectHome, expectTheme, seedPage, sidebar, test, treeLink } from './fixtures';

test('a read-only invitee signs up and sees no write controls', async ({ page, newGuestPage, tag, theme }) => {
  const readable = `E2E Readable ${tag}`;
  const readableUrl = await seedPage(page, { path: `e2e-${tag}-readable.mdx`, title: readable });

  await page.goto('/team');
  await page.getByLabel('绑定邮箱').fill(`viewer-${tag}@example.com`);
  await page.getByRole('group', { name: '选择对方能做什么' }).getByRole('button', { name: '读者' }).click();
  await page.getByRole('button', { name: '生成邀请链接' }).click();
  const inviteLink = page.locator('code').filter({ hasText: '/invite/' });
  await expect(inviteLink).toBeVisible();
  const inviteUrl = (await inviteLink.textContent())!.trim();

  const viewer = await newGuestPage();
  await viewer.goto(inviteUrl);
  await expect(viewer.getByText('受邀权限 · 读者')).toBeVisible();
  await viewer.getByLabel('你的姓名').fill(`Viewer ${tag}`);
  await viewer.getByPlaceholder('设置高强度密码…').fill(`Viewer-${randomBytes(9).toString('hex')}`);
  await viewer.getByRole('button', { name: '创建账号并登录' }).click();
  await expectHome(viewer, theme);

  await viewer.goto(readableUrl);
  await expectTheme(viewer, theme);
  await expect(viewer.getByRole('heading', { level: 1, name: readable })).toBeVisible();
  await expect(treeLink(viewer, readable)).toBeVisible();
  await expect(viewer.getByText('你没有编辑本页的权限')).toBeVisible();
  await expect(viewer.getByRole('link', { name: '编辑本页' })).toHaveCount(0);
  await expect(viewer.getByRole('button', { name: '编辑本页' })).toHaveCount(0);
  await expect(sidebar(viewer).getByRole('button', { name: '新建页面' })).toHaveCount(0);
  await expect(sidebar(viewer).getByRole('button', { name: /^页面操作：/ })).toHaveCount(0);
});
