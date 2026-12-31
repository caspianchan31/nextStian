import { expect, seedPage, sidebar, test } from './fixtures';

test('a collapsed sidebar stays collapsed, leaves the tab order and keeps search in the top bar', async ({ page, tag }) => {
  const url = await seedPage(page, { path: `e2e-nav-${tag}.mdx`, title: `E2E Nav ${tag}` });
  await page.goto(url);
  await expect(page.locator('[aria-label="面包屑"]')).toHaveCount(0);

  await sidebar(page).getByRole('button', { name: '折叠左侧栏' }).click();
  const aside = page.locator('aside[aria-label="文档目录"]');
  await expect(aside).toHaveAttribute('inert', '');
  const search = page.locator('[data-top-bar]').getByRole('button', { name: '打开命令面板' });
  await expect(search).toBeVisible();

  await page.reload();
  await expect(aside).toHaveAttribute('inert', '');
  await search.click();
  await expect(page.getByPlaceholder('搜索文档内容、页面或快捷指令…')).toBeVisible();
  await page.keyboard.press('Escape');

  await page.locator('[data-top-bar]').getByRole('button', { name: '切换目录侧栏' }).click();
  await expect(aside).not.toHaveAttribute('inert', '');
  await page.reload();
  await expect(aside).not.toHaveAttribute('inert', '');
});
