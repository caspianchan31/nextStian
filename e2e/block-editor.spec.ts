import { expect, expectToast, seedPage, test } from './fixtures';

const editUrl = (url: string) => url.replace('/docs/', '/edit/');

test('a page opens in the block editor, takes typing and Chinese text, and saves as MDX', async ({ page, tag }) => {
  const path = `e2e-${tag}-blocks.mdx`;
  const url = await seedPage(page, { path, title: `E2E Blocks ${tag}`, content: '第一段。' });
  await page.goto(editUrl(url));

  const views = page.getByRole('group', { name: '编辑视图模式' });
  await expect(views.getByRole('button', { name: '块编辑', exact: true })).toHaveAttribute('aria-pressed', 'true');
  const prose = page.locator('.ns-prose');
  await prose.getByText('第一段。').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');

  await page.keyboard.type('/');
  const menu = page.getByRole('listbox', { name: '插入内容块' });
  await expect(menu).toBeVisible();
  await menu.getByRole('option', { name: '标题 2', exact: true }).click();
  /* What an input method hands over once a word is chosen. */
  await page.keyboard.insertText('中文标题');
  await expect(prose.getByRole('heading', { level: 2, name: '中文标题' })).toBeVisible();

  await expect(page.getByRole('status', { name: '保存状态' })).toHaveAttribute('data-state', 'saved');

  await expect
    .poll(async () => {
      const saved = await page.request.get(`/api/admin/doc?space=main&path=${encodeURIComponent(path)}`);
      expect(saved.status()).toBe(200);
      return (await saved.json()).content as string;
    })
    .toMatch(/第一段。\n\n## 中文标题\n?$/);
});

test('a page that is mostly components opens in source, and the block editor is a click away', async ({ page, tag }) => {
  const url = await seedPage(page, {
    path: `e2e-${tag}-components.mdx`,
    title: `E2E Components ${tag}`,
    content: ['<Steps>', '<Step>', '', '第一步', '', '</Step>', '</Steps>', '', '<Cards>', '<Card title="卡片" href="/" />', '</Cards>', '', '说明'].join('\n'),
  });
  await page.goto(editUrl(url));

  await expectToast(page, '已用源码打开');
  await expect(page.locator('#doc-source')).toBeVisible();
  await expect(page.locator('.ns-prose')).toHaveCount(0);

  await page.getByRole('group', { name: '编辑视图模式' }).getByRole('button', { name: '块编辑', exact: true }).click();
  await expect(page.locator('.ns-prose')).toBeVisible();
  await expect(page.locator('.ns-blocks-note')).toContainText('只读');
});

test('the reading page edits in place and shows the saved text when done', async ({ page, tag }) => {
  const path = `e2e-${tag}-inline.mdx`;
  const url = await seedPage(page, { path, title: `E2E Inline ${tag}`, content: '原来的段落。' });
  await page.goto(url);

  await page.getByRole('button', { name: '编辑本页' }).click();
  const prose = page.locator('.ns-inline .ns-prose');
  await prose.getByText('原来的段落。').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('就地追加');
  await expect(page.getByRole('link', { name: '完整编辑器' })).toHaveAttribute('href', editUrl(url));
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);

  await page.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.locator('.ns-inline')).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`${url}$`));
  await expect(page.locator('article .lg-prose')).toContainText('原来的段落。就地追加');
  const saved = await page.request.get(`/api/admin/doc?space=main&path=${encodeURIComponent(path)}`);
  expect((await saved.json()).content).toContain('原来的段落。就地追加');
});
