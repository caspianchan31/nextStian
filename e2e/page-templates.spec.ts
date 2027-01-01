import type { Page } from '@playwright/test';
import { expect, expectTheme, expectToast, seedPage, test } from './fixtures';

async function createFrom(page: Page, title: string, template: string) {
  const picker = page.locator('#new-doc-template');
  await expect(picker).toHaveValue('');
  await page.getByLabel('页面名称').fill(title);
  await picker.selectOption({ label: template });
  await expect(page.getByText('模板正文已填入初始正文')).toBeVisible();
  await page.getByRole('button', { name: '创建并编辑' }).click();
  await expectToast(page, '页面已创建');
  await expect(page).toHaveURL(/\/edit\/main\/[^?]+$/);
  await page.goto(new URL(page.url()).pathname.replace(/^\/edit\//, '/docs/'));
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
}

test('creates a page from a template page under templates/', async ({ page, tag, theme }) => {
  const template = `E2E 模板 ${tag}`;
  await seedPage(page, {
    path: `templates/e2e-${tag}.mdx`,
    title: template,
    content: `## 模板小节 ${tag}\n\n模板里的正文。`,
  });

  await page.goto('/edit/main?new=1');
  await expectTheme(page, theme);
  await createFrom(page, `E2E 从模板 ${tag}`, template);
  await expect(page.getByRole('heading', { level: 2, name: `模板小节 ${tag}` })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: template })).toHaveCount(0);
});

test('creates a page from a built-in template at phone width', async ({ page, tag, theme }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/edit/main?new=1');
  await expectTheme(page, theme);
  await expect(page.locator('#new-doc-template')).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await createFrom(page, `E2E 会议 ${tag}`, '会议记录');
  await expect(page.getByRole('heading', { level: 2, name: '待办' })).toBeVisible();
});
