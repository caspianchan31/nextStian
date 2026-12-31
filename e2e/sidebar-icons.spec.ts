import type { Page } from '@playwright/test';
import { docUrl, expect, expectToast, sidebar, test, treeLink } from './fixtures';

async function createPage(page: Page, input: { path: string; title: string; parentId?: string }) {
  const response = await page.request.post('/api/v1/pages', {
    data: { space: 'main', content: 'Seeded by the browser tests.', ...input },
  });
  expect(response.status(), await response.text()).toBe(201);
  return { url: docUrl(input.path), id: ((await response.json()) as { docId: string }).docId };
}

const titleLeft = async (page: Page, name: string) =>
  (await treeLink(page, name).locator('span.truncate').boundingBox())!.x;

test('sibling rows line up their titles with or without children, and expand from the keyboard', async ({ page, tag }) => {
  const parent = `E2E Align Parent ${tag}`;
  const child = `E2E Align Child ${tag}`;
  const leaf = `E2E Align Leaf ${tag}`;
  const home = `E2E Align Home ${tag}`;
  const created = await createPage(page, { path: `e2e-align-${tag}-parent.mdx`, title: parent });
  await createPage(page, { path: `e2e-align-${tag}-parent/child.mdx`, title: child, parentId: created.id });
  await createPage(page, { path: `e2e-align-${tag}-leaf.mdx`, title: leaf });
  await createPage(page, { path: `e2e-align-${tag}/index.mdx`, title: home });
  await createPage(page, { path: `e2e-align-${tag}/inner.mdx`, title: `E2E Align Inner ${tag}` });

  await page.goto(created.url);
  await expect(treeLink(page, child)).toBeVisible();
  const parentLeft = await titleLeft(page, parent);
  expect(Math.abs(parentLeft - (await titleLeft(page, leaf)))).toBeLessThanOrEqual(1);
  expect(Math.abs(parentLeft - (await titleLeft(page, home)))).toBeLessThanOrEqual(1);
  expect(await titleLeft(page, child)).toBeGreaterThan(parentLeft);

  const toggle = sidebar(page).getByRole('button', { name: `收起子页面：${parent}`, exact: true });
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(treeLink(page, child)).toHaveCount(0);
  const expand = sidebar(page).getByRole('button', { name: `展开子页面：${parent}`, exact: true });
  await expect(expand).toBeFocused();
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  expect(await expand.evaluate((element) => getComputedStyle(element).outlineStyle)).not.toBe('none');
  await page.keyboard.press('Space');
  await expect(treeLink(page, child)).toBeVisible();
});

test('a page icon set from the title shows in the tree, breadcrumbs and search, and survives a reload', async ({
  page,
  tag,
  theme,
}) => {
  const parent = `E2E Icon Parent ${tag}`;
  const child = `E2E Icon Child ${tag}`;
  const created = await createPage(page, { path: `e2e-icon-${tag}.mdx`, title: parent });
  const childPage = await createPage(page, { path: `e2e-icon-${tag}/child.mdx`, title: child, parentId: created.id });
  const emojiData: string[] = [];
  page.on('request', (request) => {
    if (/emojibase/.test(request.url())) emojiData.push(new URL(request.url()).host);
  });

  await page.goto(created.url);
  const rowIcon = treeLink(page, parent).locator('[data-page-icon]');
  await expect(rowIcon).toHaveAttribute('data-page-icon', 'default');

  await page.getByRole('button', { name: '添加页面图标' }).focus();
  await page.keyboard.press('Enter');
  const picker = page.getByRole('dialog', { name: '选择页面图标' });
  await expect(picker).toBeVisible();
  await picker.getByRole('tab', { name: '线条图标' }).click();
  await picker.getByRole('button', { name: 'Rocket', exact: true }).click();
  await expectToast(page, '页面图标已更新');
  await expect(rowIcon).toHaveAttribute('data-page-icon', 'line');
  await expect(rowIcon.locator('svg.lucide-rocket')).toBeVisible();

  await page.getByRole('button', { name: '更换页面图标' }).click();
  await expect(picker.getByRole('tab', { name: '表情' })).toHaveAttribute('aria-selected', 'true');
  await picker.getByLabel('搜索表情').fill('火箭');
  await picker.getByRole('gridcell', { name: '火箭' }).first().click();
  await expectToast(page, '页面图标已更新');
  await expect(rowIcon).toHaveText('🚀');
  expect(emojiData.length).toBeGreaterThan(0);
  expect(new Set(emojiData)).toEqual(new Set([new URL(page.url()).host]));

  await page.reload();
  await expect(rowIcon).toHaveText('🚀');
  await expect(page.getByRole('button', { name: '更换页面图标' })).toContainText('🚀');

  await page.goto(childPage.url);
  const crumbs = theme === 'sky' ? page.getByRole('navigation', { name: '页面位置' }) : page.locator('[data-sky="article-crumbs"]');
  await expect(crumbs.locator('[data-page-icon="emoji"]')).toHaveText('🚀');
  await expect(crumbs).toContainText(parent);

  await page.keyboard.press('Control+k');
  await page.getByPlaceholder('搜索文档内容、页面或快捷指令…').fill(parent);
  const result = page.getByRole('option').filter({ hasText: parent }).first();
  await expect(result.locator('[data-page-icon="emoji"]')).toHaveText('🚀');
  await page.keyboard.press('Escape');

  await page.goto(created.url);
  await page.getByRole('button', { name: '更换页面图标' }).click();
  await page.getByRole('dialog', { name: '选择页面图标' }).getByRole('button', { name: '移除' }).click();
  await expectToast(page, '页面图标已移除');
  await expect(rowIcon).toHaveAttribute('data-page-icon', 'default');
});
