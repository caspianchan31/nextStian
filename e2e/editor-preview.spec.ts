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

test('the source box folds the frontmatter and saves it byte for byte', async ({ page, tag }) => {
  const path = `e2e-${tag}-fold.mdx`;
  const url = await seedPage(page, { path, title: `E2E Fold ${tag}` });
  const read = async () => {
    const response = await page.request.get('/api/admin/doc', { params: { space: 'main', path } });
    expect(response.status(), await response.text()).toBe(200);
    return (await response.json()) as { version: number; content: string };
  };
  const header = `---\r\ntitle: 'E2E Fold ${tag}'\r\n# 保留这行注释\r\ndescription: "原来的描述"\r\nextra: [a, b]\r\n---\r\n`;
  const seeded = await read();
  const put = await page.request.put('/api/admin/doc', {
    data: { space: 'main', path, content: `${header}\n正文第一行\n`, expectedVersion: seeded.version },
  });
  expect(put.status(), await put.text()).toBe(200);

  await page.goto(url.replace('/docs/', '/edit/'));
  await page.getByRole('group', { name: '编辑视图模式' }).getByRole('button', { name: '源码', exact: true }).click();
  const source = page.locator('textarea#doc-source');
  await expect(source).toHaveValue('\n正文第一行\n');
  const unfold = page.getByRole('button', { name: /展开页头/ });
  await expect(unfold).toHaveAttribute('aria-expanded', 'false');

  await unfold.click();
  await expect(source).toHaveValue(/# 保留这行注释/);
  await expect(source).toHaveValue(/extra: \[a, b\]/);
  await page.getByRole('button', { name: /收起页头/ }).click();
  await expect(source).toHaveValue('\n正文第一行\n');

  await source.evaluate((area: HTMLTextAreaElement) => {
    area.focus();
    area.setSelectionRange(area.value.length, area.value.length);
  });
  await page.keyboard.type(`收起时写的 ${tag}`);
  await expect.poll(async () => (await read()).content).toBe(`${header}\n正文第一行\n收起时写的 ${tag}`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
});
