import { expect, expectToast, seedPage, sidebar, test } from './fixtures';

test('a collapsed sidebar stays collapsed, leaves the tab order and keeps search in the top bar', async ({ page, tag }) => {
  const url = await seedPage(page, { path: `e2e-nav-${tag}.mdx`, title: `E2E Nav ${tag}` });
  await page.goto(url);
  await expect(page.locator('[aria-label="面包屑"]')).toHaveCount(0);

  await sidebar(page).getByRole('button', { name: '折叠左侧栏' }).click();
  const aside = page.locator('aside[aria-label="文档目录"]');
  await expect(aside).toHaveAttribute('inert', '');
  const search = page.locator('[data-top-bar]').getByRole('button', { name: '打开命令面板' });
  await expect(search).toBeVisible();

  await page.reload();
  await expect(aside).toHaveAttribute('inert', '');
  await search.click();
  await expect(page.getByPlaceholder('搜索页面标题、内容或快捷指令…')).toBeVisible();
  await page.keyboard.press('Escape');

  await page.locator('[data-top-bar]').getByRole('button', { name: '切换目录侧栏' }).click();
  await expect(aside).not.toHaveAttribute('inert', '');
  await page.reload();
  await expect(aside).not.toHaveAttribute('inert', '');
});

test('a visitor sees no management entry', async ({ newGuestPage, theme }) => {
  const guest = await newGuestPage();
  await guest.goto('/docs/main');
  await expect(sidebar(guest)).toBeVisible();
  if (theme === 'light') {
    await expect(guest.getByRole('navigation', { name: '主视图' }).getByRole('link')).toHaveText(['阅读', '演练台']);
  }
  for (const route of ['/spaces', '/keys', '/team', '/account', '/proposals', '/reviews']) {
    await expect(guest.locator(`a[href^="${route}"]`)).toHaveCount(0);
  }
});

test('space settings open from the space switcher, and editing leads back to reading', async ({ page, tag, theme }) => {
  const url = await seedPage(page, { path: `e2e-nav-edit-${tag}.mdx`, title: `E2E Nav Edit ${tag}` });
  await page.goto(url);
  if (theme === 'light') {
    await expect(page.getByRole('navigation', { name: '主视图' }).getByRole('link')).toHaveText(['阅读', '提案', '演练台']);
  }

  await page.getByRole('button', { name: '编辑本页' }).click();
  await page.getByRole('link', { name: '完整编辑器' }).click();
  await expect(page).toHaveURL(/\/edit\/main\//);
  const back =
    theme === 'light'
      ? page.getByRole('navigation', { name: '主视图' }).getByRole('link', { name: '阅读' })
      : page.locator('[data-top-bar]').getByRole('link', { name: '返回阅读' });
  if (theme === 'light') await expect(back).toHaveAttribute('aria-current', 'page');
  await back.click();
  await expect(page).toHaveURL(new RegExp(`${url}$`));

  await sidebar(page).getByRole('button', { name: /^切换知识空间/ }).click();
  await page.getByRole('menuitem', { name: /^空间设置：/ }).click();
  await expect(page).toHaveURL(/\/spaces\/main$/);
});

test('⌘K searches the current space and copies a prompt for an AI', async ({ page, context, tag, theme }) => {
  const word = `qx${tag.replace(/[^a-z0-9]/gi, '')}`;
  const url = await seedPage(page, { path: `e2e-ask-${tag}.mdx`, title: `E2E Ask ${tag}`, content: `Rollback runbook ${word}.` });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(url);

  if (theme === 'sky') {
    await page.getByRole('textbox', { name: '检索这套文档' }).fill(word);
    await page.keyboard.press('Enter');
  } else {
    await page.keyboard.press('Control+K');
    await page.getByPlaceholder('搜索页面标题、内容或快捷指令…').fill(word);
  }
  const input = page.getByPlaceholder('搜索页面标题、内容或快捷指令…');
  await expect(input).toHaveValue(word);
  await expect(page.getByRole('combobox', { name: '搜索范围' })).toHaveValue('');
  await expect(page.locator('[data-top-bar]').getByRole('button', { name: /Ask AI/ })).toHaveCount(0);

  const copy = page.getByRole('option', { name: /复制给 AI 的提示词/ });
  await expect(copy).toContainText('空间');
  await copy.click();
  await expectToast(page, '已复制给 AI 的提示词');
  const prompt = await page.evaluate(() => navigator.clipboard.readText());
  expect(prompt).toContain(word);
  expect(prompt).toContain('/cite/');
});
