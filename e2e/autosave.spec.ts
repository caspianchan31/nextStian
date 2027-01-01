import type { Page } from '@playwright/test';
import { expect, seedPage, test, treeLink } from './fixtures';

type DocBody = { version: number; content: string };
type RevisionBody = { revisions: { version: number; summary: string }[] };

const editUrl = (url: string) => url.replace('/docs/', '/edit/');
const saveStatus = (page: Page) => page.getByRole('status', { name: '保存状态' });
const source = (page: Page) => page.locator('textarea#doc-source');
const viewButton = (page: Page, name: '源码' | '分栏' | '预览') =>
  page.getByRole('group', { name: '编辑视图模式' }).getByRole('button', { name, exact: true });

async function readDoc(page: Page, path: string): Promise<DocBody> {
  const response = await page.request.get('/api/admin/doc', { params: { space: 'main', path } });
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as DocBody;
}

async function readRevisions(page: Page, path: string): Promise<RevisionBody> {
  const response = await page.request.get('/api/admin/revisions', { params: { space: 'main', path } });
  expect(response.status(), await response.text()).toBe(200);
  return (await response.json()) as RevisionBody;
}

/** Opens the editor in source mode once the page has loaded and has nothing to save. */
async function openSource(page: Page, url: string) {
  await page.goto(editUrl(url));
  await viewButton(page, '源码').click();
  await expect(source(page)).toBeVisible();
  await expect(source(page)).toHaveValue(/Seeded by the browser tests\./);
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'saved');
}

async function typeAtEnd(page: Page, text: string) {
  await source(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type(text);
}

test('source edits save themselves and fold into one autosave revision', async ({ page, tag }) => {
  const path = `e2e-${tag}-autosave.mdx`;
  const url = await seedPage(page, { path, title: `E2E Autosave ${tag}` });
  const first = `第一段自动保存 ${tag}`;
  const second = `第二段自动保存 ${tag}`;

  await openSource(page, url);
  await typeAtEnd(page, `\n\n${first}`);
  await expect(saveStatus(page)).not.toHaveAttribute('data-state', 'saved');
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'saved');
  await expect(saveStatus(page)).toHaveText('已保存');

  await page.reload();
  await viewButton(page, '源码').click();
  await expect(source(page)).toHaveValue(new RegExp(first));
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'saved');

  await typeAtEnd(page, `\n\n${second}`);
  await expect(saveStatus(page)).not.toHaveAttribute('data-state', 'saved');
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'saved');

  const doc = await readDoc(page, path);
  expect(doc.content).toContain(first);
  expect(doc.content).toContain(second);
  expect(doc.version).toBe(3);

  const { revisions } = await readRevisions(page, path);
  expect(revisions).toHaveLength(2);
  expect(revisions[0].summary).toBe('自动保存');
  expect(revisions[0].version).toBe(3);
  expect(revisions[1].version).toBe(1);
});

test('an autosave conflict keeps both the server copy and the local draft', async ({ page, tag }) => {
  const path = `e2e-${tag}-conflict.mdx`;
  const url = await seedPage(page, { path, title: `E2E Conflict ${tag}` });
  const external = `别人先改了 ${tag}`;
  const mine = `我正在写的字 ${tag}`;

  await openSource(page, url);

  const before = await readDoc(page, path);
  const externalContent = `${before.content.trimEnd()}\n\n${external}\n`;
  const put = await page.request.put('/api/admin/doc', {
    data: { space: 'main', path, content: externalContent, expectedVersion: before.version },
  });
  expect(put.status(), await put.text()).toBe(200);

  await typeAtEnd(page, `\n\n${mine}`);
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'conflict');
  const banner = page.getByRole('alert').filter({ hasText: '自动保存已暂停' });
  await expect(banner).toBeVisible();
  await expect(banner.getByRole('button', { name: '对比改动' })).toBeVisible();
  await expect(source(page)).toHaveValue(new RegExp(mine));

  const after = await readDoc(page, path);
  expect(after.version).toBe(before.version + 1);
  expect(after.content).toContain(external);
  expect(after.content).not.toContain(mine);
});

test('switching view modes keeps unsaved text', async ({ page, tag }) => {
  const path = `e2e-${tag}-modes.mdx`;
  const url = await seedPage(page, { path, title: `E2E Modes ${tag}` });
  const text = `切换模式前写的字 ${tag}`;

  await openSource(page, url);
  await typeAtEnd(page, `\n\n${text}`);
  await viewButton(page, '分栏').click();
  await expect(source(page)).toHaveValue(new RegExp(text));
  await viewButton(page, '预览').click();
  await viewButton(page, '源码').click();
  await expect(source(page)).toHaveValue(new RegExp(text));
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'saved');

  await expect.poll(async () => (await readDoc(page, path)).content).toContain(text);
});

test('leaving the editor through the sidebar sends pending text without a prompt', async ({ page, tag }) => {
  const path = `e2e-${tag}-leave.mdx`;
  const otherTitle = `E2E Leave Other ${tag}`;
  const url = await seedPage(page, { path, title: `E2E Leave ${tag}` });
  const otherUrl = await seedPage(page, { path: `e2e-${tag}-leave-other.mdx`, title: otherTitle });
  const text = `离开前写的字 ${tag}`;
  const dialogs: string[] = [];
  page.on('dialog', async (dialog) => {
    dialogs.push(`${dialog.type()}: ${dialog.message()}`);
    await dialog.dismiss();
  });

  await openSource(page, url);
  await expect(treeLink(page, otherTitle)).toBeVisible();
  await typeAtEnd(page, `\n\n${text}`);
  await treeLink(page, otherTitle).click();

  await expect(page).toHaveURL(new RegExp(`${editUrl(otherUrl)}$`));
  await expect(page.getByLabel('页面标题')).toHaveValue(otherTitle);
  await expect.poll(async () => (await readDoc(page, path)).content).toContain(text);
  expect(dialogs).toEqual([]);
});
