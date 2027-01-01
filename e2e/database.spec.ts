import { expect, expectTheme, expectToast, seedPage, test } from './fixtures';

for (const width of [1440, 390]) {
  test(`a page becomes a database with a table of its child pages at ${width}px`, async ({ page, tag, theme }) => {
    await page.setViewportSize({ width, height: 900 });
    const slug = `e2e-db-${tag}-${width}`;
    const title = `E2E Database ${tag}-${width}`;
    const url = await seedPage(page, { path: `${slug}.mdx`, title });

    await page.goto(url);
    await expectTheme(page, theme);
    await page.getByRole('button', { name: '转为数据库' }).click();
    await expectToast(page, '已转为数据库');
    const database = page.getByRole('region', { name: `${title} 数据库` });
    await expect(database.getByRole('columnheader', { name: '状态' })).toBeVisible();

    await database.getByRole('button', { name: '新建一行' }).click();
    await database.getByRole('textbox', { name: '新页面的标题' }).fill('第一行');
    await database.getByRole('button', { name: '创建', exact: true }).click();
    const row = database.getByRole('row').filter({ hasText: '第一行' });
    await expect(row).toBeVisible();

    await row.getByRole('combobox', { name: '状态' }).selectOption('进行中');
    await expect(database.getByText('共 1 行')).toBeVisible();
    await page.reload();
    await expect(page.getByRole('region', { name: `${title} 数据库` }).getByRole('combobox', { name: '状态' })).toHaveValue('进行中');

    const box = await page.getByRole('region', { name: `${title} 数据库` }).boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
  });
}
