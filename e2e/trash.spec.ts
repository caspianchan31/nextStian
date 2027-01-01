import type { Page } from '@playwright/test';
import { expect, expectTheme, expectToast, seedPage, test } from './fixtures';

async function seedDeleted(page: Page, path: string, title: string, content: string) {
  await seedPage(page, { path, title, content });
  const response = await page.request.delete(`/api/admin/doc?space=main&path=${encodeURIComponent(path)}`);
  expect(response.status(), await response.text()).toBe(200);
}

for (const width of [1440, 390]) {
  test(`the recycle bin previews, restores and purges a page at ${width}px`, async ({ page, tag, theme }) => {
    await page.setViewportSize({ width, height: 900 });
    const kept = `E2E Trash Kept ${tag}-${width}`;
    const gone = `E2E Trash Gone ${tag}-${width}`;
    await seedDeleted(page, `e2e-trash-${tag}-${width}-kept.mdx`, kept, `Body of ${kept}`);
    await seedDeleted(page, `e2e-trash-${tag}-${width}-gone.mdx`, gone, `Body of ${gone}`);

    await page.goto('/spaces/main#trash');
    await expectTheme(page, theme);
    const bin = page.locator('#trash');
    await expect(bin.getByRole('heading', { name: '回收站 · 已删除的页面' })).toBeVisible();

    const keptRow = bin.getByRole('listitem').filter({ hasText: kept });
    await keptRow.getByRole('button', { name: '预览与恢复' }).click();
    const dialog = page.getByRole('dialog', { name: kept });
    await expect(dialog.getByText(`Body of ${kept}`)).toBeVisible();
    await expect(dialog.getByText(`会恢复到 e2e-trash-${tag}-${width}-kept.mdx`)).toBeVisible();
    const box = await dialog.boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
    await dialog.getByRole('button', { name: '恢复', exact: true }).click();
    await expectToast(page, '页面已恢复');
    await expect(keptRow).toHaveCount(0);

    await bin.getByRole('listitem').filter({ hasText: gone }).getByRole('button', { name: '预览与恢复' }).click();
    await page.getByRole('dialog', { name: gone }).getByRole('button', { name: '彻底删除' }).click();
    const confirm = page.getByRole('alertdialog', { name: `彻底删除“${gone}”？` });
    await expect(confirm.getByText('彻底删除后无法恢复')).toBeVisible();
    await confirm.getByRole('button', { name: '确认彻底删除' }).click();
    await expectToast(page, '已彻底删除');
    await expect(bin.getByRole('listitem').filter({ hasText: gone })).toHaveCount(0);

    await page.goto(`/docs/main/e2e-trash-${tag}-${width}-kept`);
    await expect(page.getByRole('heading', { level: 1, name: kept })).toBeVisible();
  });
}
