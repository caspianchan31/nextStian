import type { Page } from '@playwright/test';
import { expect, expectTheme, test } from './fixtures';

const PHONE = { width: 390, height: 844 };

async function expectNoSideScroll(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
}

const panelHeading = (page: Page) => page.getByRole('heading', { name: 'Markdown / MDX 导入与导出' });

test('import and export live in space settings and act on that space only', async ({ page, tag, theme }) => {
  const slug = `e2e-io-${tag}`;
  const created = await page.request.post('/api/admin/spaces', {
    data: { slug, name: `E2E IO ${tag}`, visibility: 'internal' },
  });
  expect(created.status(), await created.text()).toBe(201);

  await page.goto('/keys');
  await expect(page.getByRole('heading', { level: 1, name: 'API Key 与已授权应用' })).toBeVisible();
  await expect(page.getByRole('button', { name: '签发新 Key' })).toBeVisible();
  await expect(panelHeading(page)).toHaveCount(0);

  await page.goto(`/spaces/${slug}`);
  await expectTheme(page, theme);
  const panel = page.locator('#import-export');
  await expect(panelHeading(page)).toBeVisible();
  await expect(panel.getByLabel('选择目标空间')).toHaveCount(0);
  await expect(panel.getByText(slug, { exact: true }).first()).toBeVisible();

  const download = page.waitForEvent('download');
  await panel.getByRole('button', { name: '下载 ZIP 归档' }).click();
  expect((await download).suggestedFilename()).toMatch(new RegExp(`^nextstian-${slug}-`));

  for (const old of ['/keys#import', '/keys#export', `/keys?tab=import&space=${slug}`, `/keys?section=export&space=${slug}`]) {
    await page.goto(old);
    const target = old.includes('space=') ? slug : 'main';
    await expect(page).toHaveURL(new RegExp(`/spaces/${target}#import-export$`));
    await expect(panelHeading(page)).toBeVisible();
  }

  if (theme === 'light') {
    await page.goto('/docs/main');
    await page.keyboard.press('Control+K');
    await page.getByPlaceholder('搜索页面标题、内容或快捷指令…').fill('导入导出');
    await page.getByRole('option', { name: /导入导出：/ }).click();
    await expect(page).toHaveURL(/\/spaces\/main#import-export$/);
  }

  await page.setViewportSize(PHONE);
  await page.goto(`/spaces/${slug}#import-export`);
  await expect(panelHeading(page)).toBeInViewport();
  await expect(panel.getByRole('button', { name: '开始导入' })).toBeVisible();
  await expectNoSideScroll(page);
});
