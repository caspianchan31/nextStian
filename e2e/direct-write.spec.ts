import type { APIRequestContext, Page } from '@playwright/test';
import { expect, expectToast, test } from './fixtures';

const WIDTHS = [
  { name: 'desktop', viewport: { width: 1440, height: 900 } },
  { name: 'phone', viewport: { width: 390, height: 844 } },
];

async function expectNoSideScroll(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
}

async function callTool(agent: APIRequestContext, name: string, args: Record<string, unknown>) {
  const response = await agent.post('/api/mcp', {
    headers: { Accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  expect(response.status(), await response.text()).toBe(200);
  const raw = await response.text();
  const json = raw.trimStart().startsWith('{')
    ? raw
    : raw
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('');
  const { result } = JSON.parse(json) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  expect(result.isError ?? false, result.content[0]?.text).toBe(false);
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

for (const width of WIDTHS) {
  test(`a key asks to write a folder directly, the owner approves it from the inbox and removes it in /keys (${width.name})`, async ({
    page,
    playwright,
    baseURL,
    tag,
  }) => {
    await page.setViewportSize(width.viewport);
    const keyName = `e2e-direct-${tag}-${width.name}`;
    const folder = `e2e-direct-${tag}-${width.name}`;
    const key = await page.request.post('/api/admin/keys', {
      data: { name: keyName, scopes: ['read', 'write'], pathPrefixes: ['*'], spaceIds: ['space_main'], writeMode: 'propose' },
    });
    expect(key.status(), await key.text()).toBe(200);
    const { token } = (await key.json()) as { token: string };

    const agent = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer ${token}` } });
    try {
      const before = await callTool(agent, 'create_doc', { space: 'main', path: `${folder}/before.mdx`, title: 'Before', content: 'x' });
      expect(before).toMatchObject({ proposed: true });
      expect(String(before.note)).toContain('request_direct_write');
      const requested = await callTool(agent, 'request_direct_write', { space: 'main', folder, reason: 'Keep release notes current' });
      expect(requested).toMatchObject({ status: 'pending' });

      await page.goto('/inbox');
      const notice = page.getByRole('button', { name: new RegExp(`^未读 ${keyName} 申请在目录 main/${folder}直接写入`) });
      await expect(notice).toBeVisible();
      await expectNoSideScroll(page);
      await notice.click();
      await expect(page).toHaveURL(new RegExp(`directWrite=${requested.id}`));

      const row = page.locator(`[data-direct-write-id="${requested.id}"]`);
      await expect(row).toContainText('待批准');
      await expect(row).toContainText('Keep release notes current');
      await expectNoSideScroll(page);
      await row.getByLabel('有效期').selectOption('1');
      await row.getByRole('button', { name: '批准' }).click();
      await expectToast(page, '已批准直写');
      await expect(row).toContainText('生效中');
      await expectNoSideScroll(page);

      const inside = await callTool(agent, 'create_doc', { space: 'main', path: `${folder}/inside.mdx`, title: 'Inside', content: 'y' });
      expect(inside.proposed).toBeUndefined();
      const sibling = await callTool(agent, 'create_doc', { space: 'main', path: `${folder}-old/x.mdx`, title: 'Sibling', content: 'z' });
      expect(sibling).toMatchObject({ proposed: true });

      await row.getByRole('button', { name: '删除' }).click();
      await row.getByRole('button', { name: '再次点击确认删除' }).click();
      await expectToast(page, '已移出白名单');
      await expect(page.locator(`[data-direct-write-id="${requested.id}"]`)).toHaveCount(0);
      const after = await callTool(agent, 'create_doc', { space: 'main', path: `${folder}/after.mdx`, title: 'After', content: 'w' });
      expect(after).toMatchObject({ proposed: true });
    } finally {
      await agent.dispose();
    }
  });
}
