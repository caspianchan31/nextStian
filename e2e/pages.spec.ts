import {
  expect,
  expectTheme,
  expectToast,
  openPageMenu,
  seedPage,
  sidebar,
  test,
  treeLink,
} from './fixtures';

test('creates a page from the sidebar, then a child page from its menu', async ({ page, tag, theme }) => {
  const parent = `E2E Parent ${tag}`;
  const child = `E2E Child ${tag}`;

  await page.goto('/docs/main');
  await expectTheme(page, theme);
  await sidebar(page).getByRole('button', { name: '新建页面', exact: true }).click();
  await expect(page).toHaveURL(/\/edit\/main\?new=1&from=/);
  await page.getByLabel('页面名称').fill(parent);
  await page.getByRole('button', { name: '创建并编辑' }).click();
  await expectToast(page, '页面已创建');
  await expect(treeLink(page, parent)).toBeVisible();

  const menu = await openPageMenu(page, parent);
  await menu.getByRole('menuitem', { name: '新建子页面', exact: true }).click();
  await expect(page).toHaveURL(/[?&]parentId=/);
  await expect(page.getByRole('heading', { name: '新建子页面' })).toBeVisible();
  await page.getByLabel('页面名称').fill(child);
  await page.getByRole('button', { name: '创建并编辑' }).click();

  await expect(sidebar(page).getByRole('button', { name: `收起子页面：${parent}` })).toBeVisible();
  await treeLink(page, child).click();
  await expect(page).toHaveURL(/\/edit\/main\//);
  await expect(page.getByLabel('页面标题')).toHaveValue(child);
  await treeLink(page, parent).click();
  await expect(page).toHaveURL(/\/edit\/main\//);
  await expect(page.getByLabel('页面标题')).toHaveValue(parent);
});

test('a directory title in the sidebar opens its home page', async ({ page, tag }) => {
  const home = `E2E Home ${tag}`;
  const homeUrl = await seedPage(page, { path: `e2e-${tag}/index.mdx`, title: home });
  await seedPage(page, { path: `e2e-${tag}/intro.mdx`, title: `E2E Intro ${tag}` });

  await page.goto('/docs/main');
  await expect(treeLink(page, `E2E Intro ${tag}`)).toBeVisible();
  await treeLink(page, home).click();
  await expect(page).toHaveURL(new RegExp(`${homeUrl}$`));
  await expect(page.getByRole('heading', { level: 1, name: home })).toBeVisible();
});

test('the page menu renames, moves and deletes a page', async ({ page, tag }) => {
  const original = `E2E Target ${tag}`;
  const renamed = `E2E Renamed ${tag}`;
  const destination = `E2E Destination ${tag}`;
  const targetUrl = await seedPage(page, { path: `e2e-${tag}-target.mdx`, title: original });
  await seedPage(page, { path: `e2e-${tag}-destination.mdx`, title: destination });

  await page.goto(targetUrl);
  await (await openPageMenu(page, original)).getByRole('menuitem', { name: '重命名', exact: true }).click();
  const renameDialog = page.getByRole('dialog', { name: '重命名页面' });
  await renameDialog.getByLabel('页面标题').fill(renamed);
  await renameDialog.getByRole('button', { name: '保存标题' }).click();
  await expectToast(page, '页面已重命名，链接未变');
  await expect(treeLink(page, renamed)).toBeVisible();
  await expect(treeLink(page, original)).toHaveCount(0);

  await (await openPageMenu(page, renamed)).getByRole('menuitem', { name: '移动', exact: true }).click();
  const moveDialog = page.getByRole('dialog', { name: '移动页面' });
  const target = moveDialog.getByLabel('目标父页面');
  const destinationValue = await target.getByRole('option', { name: destination }).getAttribute('value');
  await target.selectOption(destinationValue!);
  await moveDialog.getByRole('button', { name: '移动页面' }).click();
  await expectToast(page, '页面已移动');
  await expect(sidebar(page).getByRole('button', { name: `收起子页面：${destination}` })).toBeVisible();
  await expect(treeLink(page, renamed)).toBeVisible();

  await (await openPageMenu(page, renamed)).getByRole('menuitem', { name: '删除', exact: true }).click();
  const deleteDialog = page.getByRole('dialog', { name: '删除页面' });
  await deleteDialog.getByRole('button', { name: '删除页面' }).click();
  await expectToast(page, '页面已删除');
  await expect(treeLink(page, renamed)).toHaveCount(0);
  await expect(treeLink(page, destination)).toBeVisible();
});
