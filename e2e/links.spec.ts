import { expect, expectTheme, seedPage, test } from './fixtures';

for (const width of [1440, 390]) {
  test(`backlinks and broken links are usable at ${width}px`, async ({ page, tag, theme }) => {
    await page.setViewportSize({ width, height: 900 });
    const target = `e2e-links-${tag}-${width}-target`;
    const source = `e2e-links-${tag}-${width}-source`;
    const sourceTitle = `E2E Links Source ${tag}-${width}`;
    const targetUrl = await seedPage(page, { path: `${target}.mdx`, title: `E2E Links Target ${tag}-${width}`, content: '## Usage\n\nBody.' });
    await seedPage(page, {
      path: `${source}.mdx`,
      title: sourceTitle,
      content: `[ok](/docs/main/${target}#usage) [missing](/docs/main/${source}-missing) [bad anchor](/docs/main/${target}#gone)`,
    });

    await page.goto(targetUrl);
    await expectTheme(page, theme);
    const backlinks = page.locator('[data-sky="backlinks"]');
    await expect(backlinks.getByRole('heading', { name: /链接到本页的页面/ })).toBeVisible();
    const link = backlinks.getByRole('link', { name: sourceTitle });
    await expect(link).toBeVisible();
    const box = await backlinks.boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);

    await page.goto('/spaces/main#broken-links');
    const panel = page.locator('#broken-links');
    await expect(panel.getByRole('heading', { name: '失效链接' })).toBeVisible();
    const row = panel.getByRole('listitem').filter({ hasText: sourceTitle }).first();
    await expect(row.getByText(`/docs/main/${source}-missing`)).toBeVisible();
    await expect(row.getByText(`/docs/main/${target}#gone`)).toBeVisible();
    await expect(row.getByText(`/docs/main/${target}#usage`)).toHaveCount(0);
    const panelBox = await panel.boundingBox();
    expect(panelBox && panelBox.x >= 0 && panelBox.x + panelBox.width <= width).toBe(true);
    await row.getByRole('link', { name: '去修改' }).click();
    await expect(page).toHaveURL(new RegExp(`/edit/main/${source}$`));
  });
}
