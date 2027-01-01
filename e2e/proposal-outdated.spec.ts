import { expect, expectTheme, seedPage, test } from './fixtures';

for (const width of [1440, 390]) {
  test(`the proposal list marks a proposal whose page moved on at ${width}px`, async ({ page, playwright, baseURL, tag, theme }) => {
    await page.setViewportSize({ width, height: 900 });
    const key = await page.request.post('/api/admin/keys', {
      data: {
        name: `e2e-outdated-${tag}-${width}`,
        scopes: ['read', 'write'],
        pathPrefixes: ['content/docs/*'],
        spaceIds: ['space_main'],
        writeMode: 'propose',
      },
    });
    expect(key.status(), await key.text()).toBe(200);
    const { token } = (await key.json()) as { token: string };

    const title = `E2E Outdated ${tag}-${width}`;
    const path = `e2e-${tag}-${width}-outdated.mdx`;
    const agent = await playwright.request.newContext({
      baseURL,
      extraHTTPHeaders: { Authorization: `Bearer ${token}` },
    });
    try {
      const proposed = await agent.post('/api/v1/pages', {
        data: { space: 'main', path, title, content: `Proposed by an agent: ${title}.` },
      });
      expect(proposed.status(), await proposed.text()).toBe(201);
    } finally {
      await agent.dispose();
    }
    await seedPage(page, { path, title: `${title} (written first)` });

    await page.goto('/proposals');
    await expectTheme(page, theme);
    const queue = page.getByRole('complementary', { name: '提案审批队列' });
    const item = queue.locator('[data-sky="queue-item"]').filter({ hasText: title });
    await expect(item).toHaveCount(1);
    await expect(item.locator('[data-proposal-outdated]')).toContainText('路径已被占用');
    await expect(item.getByText('已过期', { exact: true })).toBeVisible();

    const filters = queue.getByRole('tablist', { name: '按提案状态筛选' });
    await filters.getByRole('tab', { name: /^待审核/ }).click();
    await expect(item).toHaveCount(0);
    await filters.getByRole('tab', { name: /^已过期/ }).click();
    await expect(item).toHaveCount(1);
  });
}
