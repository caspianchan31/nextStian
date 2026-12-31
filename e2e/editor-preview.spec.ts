import { expect, seedPage, test } from './fixtures';

test('the editor preview renders the draft the way the published page does', async ({ page, tag }) => {
  const url = await seedPage(page, {
    path: `e2e-${tag}-preview.mdx`,
    title: `E2E Preview ${tag}`,
    content: ['| 左 | 右 |', '| :-- | --: |', '| a | ~~b~~ |', '', '行内公式 $x^2$', '', '<Steps>', '<Step>', '', '第一步', '', '</Step>', '</Steps>'].join('\n'),
  });

  await page.goto(url.replace('/docs/', '/edit/'));
  await page.getByRole('group', { name: '编辑视图模式' }).getByRole('button', { name: '预览', exact: true }).click();

  const preview = page.locator('.lg-prose.prose');
  await expect(preview.locator('table del')).toHaveText('b');
  await expect(preview.locator('.katex').first()).toBeVisible();
  await expect(preview.locator('.fd-step')).toContainText('第一步');
  await expect(preview).not.toContainText('<Steps>');
});
