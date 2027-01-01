import type { Page } from '@playwright/test';
import {
  caretOf,
  EDITOR,
  editUrl,
  expect,
  OWNER,
  openInRoom,
  people,
  prose,
  roomStatus,
  savedContent,
  saveStatus,
  seedPage,
  test,
  typeAfter,
  viewButton,
} from './fixtures';

const TWO_PARAGRAPHS = '第一段。\n\n第二段。';
const toolbar = (page: Page) => page.getByRole('toolbar', { name: '块编辑工具栏' });
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

/** The saved page has settled on text matching `pattern`; the room saves a couple of seconds after typing stops. */
async function expectSaved(page: Page, path: string, pattern: RegExp) {
  await expect.poll(() => savedContent(page, path), { timeout: 25_000 }).toMatch(pattern);
  return savedContent(page, path);
}

const count = (text: string, part: string) => text.split(part).length - 1;

test('two people edit one page at once and see each other', async ({ page, peer, tag }) => {
  const path = `rt-${tag}-pair.mdx`;
  const url = await seedPage(page, { path, title: `RT Pair ${tag}`, content: TWO_PARAGRAPHS });
  await openInRoom(page, url);
  await openInRoom(peer, url);

  await expect(people(page)).toContainText(EDITOR.name);
  await expect(people(peer)).toContainText(OWNER.name);
  await expect(page.getByLabel('页面标题')).toHaveJSProperty('readOnly', true);

  await typeAfter(page, '第一段。', '甲方写的中文');
  await expect(prose(peer)).toContainText('第一段。甲方写的中文');
  await expect(caretOf(peer, OWNER.name)).toBeVisible();

  await typeAfter(peer, '第二段。', '乙方补充的字');
  await expect(prose(page)).toContainText('第二段。乙方补充的字');
  await expect(caretOf(page, EDITOR.name)).toBeVisible();

  await expect(saveStatus(page)).toHaveAttribute('data-state', 'synced');
  await expect(saveStatus(peer)).toHaveAttribute('data-state', 'synced');
  const saved = await expectSaved(page, path, /第一段。甲方写的中文\r?\n\r?\n第二段。乙方补充的字\r?\n?$/);
  expect(count(saved, '第一段')).toBe(1);
  expect(count(saved, '第二段')).toBe(1);
});

test('undo takes back only your own typing, and redo brings it back', async ({ page, peer, tag }) => {
  const path = `rt-${tag}-undo.mdx`;
  const url = await seedPage(page, { path, title: `RT Undo ${tag}`, content: TWO_PARAGRAPHS });
  await openInRoom(page, url);
  await openInRoom(peer, url);

  await typeAfter(page, '第一段。', '甲的字');
  await typeAfter(peer, '第二段。', '乙的字');
  await expect(prose(page)).toContainText('乙的字');
  await expect(prose(peer)).toContainText('甲的字');

  await toolbar(page).getByRole('button', { name: '撤销' }).click();
  for (const view of [page, peer]) {
    await expect(prose(view)).not.toContainText('甲的字');
    await expect(prose(view)).toContainText('第二段。乙的字');
  }

  await toolbar(page).getByRole('button', { name: '重做' }).click();
  for (const view of [page, peer]) await expect(prose(view)).toContainText('第一段。甲的字');
  await expectSaved(page, path, /第一段。甲的字\r?\n\r?\n第二段。乙的字\r?\n?$/);
});

test('a word being spelt by an input method survives typing from someone else', async ({ page, peer, tag, browserName }) => {
  test.skip(browserName !== 'chromium', 'Input method events are driven through the Chromium DevTools protocol');
  const path = `rt-${tag}-ime.mdx`;
  const url = await seedPage(page, { path, title: `RT IME ${tag}`, content: TWO_PARAGRAPHS });
  await openInRoom(page, url);
  await openInRoom(peer, url);

  await prose(page).getByText('第一段。').click();
  await page.keyboard.press('End');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
  await typeAfter(peer, '第二段。', '组字时别人输入');
  await expect(prose(peer)).toContainText('第二段。组字时别人输入');
  await cdp.send('Input.imeSetComposition', { text: '中文', selectionStart: 2, selectionEnd: 2 });
  await cdp.send('Input.insertText', { text: '中文' });

  /* Someone else's typing waits while a word is spelt and shows up once it is done. */
  for (const view of [page, peer]) {
    await expect(prose(view)).toContainText('第一段。中文');
    await expect(prose(view)).toContainText('第二段。组字时别人输入');
    await expect(prose(view)).not.toContainText('zhong');
  }
  await expectSaved(page, path, /第一段。中文\r?\n\r?\n第二段。组字时别人输入\r?\n?$/);
});

test('a write from outside shows up for everyone in the room without a hand back', async ({ page, peer, tag }) => {
  const path = `rt-${tag}-external.mdx`;
  const url = await seedPage(page, { path, title: `RT External ${tag}`, content: TWO_PARAGRAPHS });
  await openInRoom(page, url);
  await openInRoom(peer, url);

  const before = await page.request.get('/api/admin/doc', { params: { space: 'main', path } });
  const { content, version } = (await before.json()) as { content: string; version: number };
  const put = await page.request.put('/api/admin/doc', {
    data: { space: 'main', path, content: `${content.trimEnd()}\n\n外部写入的段落\n`, expectedVersion: version },
  });
  expect(put.status(), await put.text()).toBe(200);

  for (const view of [page, peer]) {
    await expect(prose(view)).toContainText('外部写入的段落');
    await expect(view.locator('section[aria-label="草稿对比"]')).toHaveCount(0);
    await expect(roomStatus(view)).toHaveAttribute('data-state', 'live');
  }

  await typeAfter(peer, '外部写入的段落', '，之后接着写');
  await expect(prose(page)).toContainText('外部写入的段落，之后接着写');
  await expectSaved(page, path, /外部写入的段落，之后接着写\r?\n?$/);
});

test('deleting the page ends the room and leaves what each writer sees on screen', async ({ page, peer, tag }) => {
  const path = `rt-${tag}-deleted.mdx`;
  const url = await seedPage(page, { path, title: `RT Deleted ${tag}`, content: TWO_PARAGRAPHS });
  await openInRoom(page, url);
  await openInRoom(peer, url);
  await typeAfter(peer, '第一段。', '删除前写的');
  await expect(prose(page)).toContainText('第一段。删除前写的');

  const removed = await page.request.delete('/api/admin/doc', { params: { space: 'main', path } });
  expect(removed.status(), await removed.text()).toBe(200);

  await expect(peer.getByText('页面已被删除，多人编辑已结束')).toBeVisible();
  await expect(peer.getByText(/页面已删除），修改无法保存/)).toBeVisible();
  await expect(roomStatus(peer)).toHaveCount(0);
  await expect(prose(peer)).toContainText('第一段。删除前写的');
});

test('switching to source saves the room first, then source saves on its own, and blocks join again', async ({ page, tag }) => {
  const path = `rt-${tag}-source.mdx`;
  const url = await seedPage(page, { path, title: `RT Source ${tag}`, content: TWO_PARAGRAPHS });
  await openInRoom(page, url);
  await typeAfter(page, '第一段。', '块编辑写的');

  await viewButton(page, '源码').click();
  const source = page.locator('textarea#doc-source');
  await expect(source).toHaveValue(/第一段。块编辑写的/, { timeout: 20_000 });
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'saved');
  expect(await savedContent(page, path)).toContain('第一段。块编辑写的');

  await source.click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.insertText('\n\n源码写的');
  await expect(saveStatus(page)).not.toHaveAttribute('data-state', 'saved');
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'saved');
  expect(await savedContent(page, path)).toContain('源码写的');

  await viewButton(page, '块编辑').click();
  await expect(roomStatus(page)).toHaveAttribute('data-state', 'live');
  await expect(prose(page)).toContainText('源码写的');
  await expect(page.locator('section[aria-label="草稿对比"]')).toHaveCount(0);
});

test('editing in place on the reading page shows the saved text when done', async ({ page, tag }) => {
  const path = `rt-${tag}-inline.mdx`;
  const url = await seedPage(page, { path, title: `RT Inline ${tag}`, content: '原来的段落。' });
  await page.goto(url);
  await page.getByRole('button', { name: '编辑本页' }).click();
  await expect(roomStatus(page)).toHaveAttribute('data-state', 'live');

  await page.locator('.ns-inline .ns-prose').getByText('原来的段落。').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('就地协同追加');
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'synced');
  expect(await overflow(page)).toBeLessThanOrEqual(1);

  await page.getByRole('button', { name: '完成', exact: true }).click();
  await expect(page.locator('.ns-inline')).toHaveCount(0, { timeout: 20_000 });
  await expect(page.locator('article .lg-prose')).toContainText('原来的段落。就地协同追加');
  expect(await savedContent(page, path)).toContain('原来的段落。就地协同追加');
});

test('the block editor stays in single-user mode when the room cannot be reached', async ({ page, tag, theme }) => {
  test.skip(theme !== 'light', 'Waits out the connect timeout; once is enough');
  const path = `rt-${tag}-fallback.mdx`;
  const url = await seedPage(page, { path, title: `RT Fallback ${tag}`, content: '单人模式的段落。' });
  await page.routeWebSocket(/\/api\/realtime/, (socket) => socket.close({ code: 1011, reason: 'unreachable' }));
  await page.goto(editUrl(url));

  await expect(page.getByText('正在连接多人编辑…')).toBeVisible();
  await expect(prose(page)).toBeVisible({ timeout: 25_000 });
  await expect(roomStatus(page)).toHaveCount(0);
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'saved');

  await typeAfter(page, '单人模式的段落。', '照常自动保存');
  await expect(saveStatus(page)).not.toHaveAttribute('data-state', 'saved');
  await expect(saveStatus(page)).toHaveAttribute('data-state', 'saved');
  expect(await savedContent(page, path)).toContain('单人模式的段落。照常自动保存');
});

test('on a phone, two people edit one page and the layout fits the screen @phone', async ({ page, peer, tag }) => {
  const path = `rt-${tag}-phone.mdx`;
  const url = await seedPage(page, { path, title: `RT Phone ${tag}`, content: TWO_PARAGRAPHS });
  await openInRoom(page, url);
  await openInRoom(peer, url);

  for (const view of [page, peer]) {
    await expect(roomStatus(view)).toBeVisible();
    await expect(people(view)).toBeVisible();
  }
  await expect(people(page)).toContainText(EDITOR.name);

  await typeAfter(page, '第一段。', '手机上甲写的');
  await expect(prose(peer)).toContainText('第一段。手机上甲写的');
  await typeAfter(peer, '第二段。', '手机上乙写的');
  await expect(prose(page)).toContainText('第二段。手机上乙写的');

  for (const view of [page, peer]) expect(await overflow(view)).toBeLessThanOrEqual(1);
  const saved = await expectSaved(page, path, /第一段。手机上甲写的\r?\n\r?\n第二段。手机上乙写的\r?\n?$/);
  expect(count(saved, '第一段')).toBe(1);
});
