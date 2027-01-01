import { expect, expectTheme, expectToast, seedPage, test } from './fixtures';

for (const width of [1440, 390]) {
  test(`a page becomes a database with a table of its child pages at ${width}px`, async ({ page, tag, theme }) => {
    await page.setViewportSize({ width, height: 900 });
    const slug = `e2e-db-${tag}-${width}`;
    const title = `E2E Database ${tag}-${width}`;
    const url = await seedPage(page, { path: `${slug}.mdx`, title });

    await page.goto(url);
    await expectTheme(page, theme);
    await page.getByRole('button', { name: '转为数据库' }).click();
    await expectToast(page, '已转为数据库');
    const database = page.getByRole('region', { name: `${title} 数据库` });
    await expect(database.getByRole('columnheader', { name: '状态' })).toBeVisible();

    await database.getByRole('button', { name: '新建一行' }).click();
    await database.getByRole('textbox', { name: '新页面的标题' }).fill('第一行');
    await database.getByRole('button', { name: '创建', exact: true }).click();
    const row = database.getByRole('row').filter({ hasText: '第一行' });
    await expect(row).toBeVisible();

    await row.getByRole('combobox', { name: '状态' }).selectOption('进行中');
    await expect(database.getByText('共 1 行')).toBeVisible();
    await page.reload();
    await expect(page.getByRole('region', { name: `${title} 数据库` }).getByRole('combobox', { name: '状态' })).toHaveValue('进行中');

    const box = await page.getByRole('region', { name: `${title} 数据库` }).boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
  });

  test(`a board view moves cards between status columns at ${width}px`, async ({ page, tag, theme }) => {
    await page.setViewportSize({ width, height: 900 });
    const slug = `e2e-board-${tag}-${width}`;
    const title = `E2E Board ${tag}-${width}`;
    const url = await seedPage(page, { path: `${slug}.mdx`, title });

    await page.goto(url);
    await expectTheme(page, theme);
    await page.getByRole('button', { name: '转为数据库' }).click();
    await expectToast(page, '已转为数据库');
    const database = page.getByRole('region', { name: `${title} 数据库` });
    await database.getByRole('button', { name: '新建视图' }).click();
    await database.getByRole('button', { name: '看板', exact: true }).click();
    await expect(database.getByRole('tab', { name: '看板 1' })).toHaveAttribute('aria-selected', 'true');
    await expect(database.getByRole('region', { name: '未开始（0）' })).toBeVisible();

    for (const name of ['卡片一', '卡片二']) {
      await database.getByRole('button', { name: '新建一行' }).click();
      await database.getByRole('textbox', { name: '新页面的标题' }).fill(name);
      await database.getByRole('button', { name: '创建', exact: true }).click();
      await expect(database.getByRole('link', { name })).toBeVisible();
    }
    await expect(database.getByRole('region', { name: '未设置（2）' })).toBeVisible();

    const card = (name: string) => database.locator('[data-board-card]').filter({ hasText: name });
    await card('卡片一').getByRole('combobox', { name: '状态' }).selectOption('进行中');
    const doing = database.getByRole('region', { name: '进行中（1）' });
    await expect(doing.getByRole('link', { name: '卡片一' })).toBeVisible();

    const savedMove = () =>
      page.waitForResponse((response) => response.request().method() === 'PUT' && response.url().includes('/order'));
    if (width > 1000) {
      // Drag between the first two columns, which fit without scrolling the board sideways.
      await database.locator('[data-board]').evaluate((element) => element.scrollTo({ left: 0 }));
      const moved = savedMove();
      await card('卡片一').dragTo(database.getByRole('region', { name: '未开始（0）' }));
      await expect(database.getByRole('region', { name: '未开始（1）' }).getByRole('link', { name: '卡片一' })).toBeVisible();
      expect((await moved).ok()).toBe(true);
    } else {
      const moved = savedMove();
      await card('卡片一').getByRole('combobox', { name: '状态' }).selectOption('未开始');
      expect((await moved).ok()).toBe(true);
    }

    await page.reload();
    const reloaded = page.getByRole('region', { name: `${title} 数据库` });
    await expect(reloaded.getByRole('region', { name: '未开始（1）' }).getByRole('link', { name: '卡片一' })).toBeVisible();
    await expect(reloaded.getByRole('region', { name: '未设置（1）' })).toBeVisible();
    const box = await reloaded.boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
  });

  test(`a calendar view places rows by a date property at ${width}px`, async ({ page, tag, theme }) => {
    await page.setViewportSize({ width, height: 900 });
    const slug = `e2e-calendar-${tag}-${width}`;
    const title = `E2E Calendar ${tag}-${width}`;
    const url = await seedPage(page, { path: `${slug}.mdx`, title });

    await page.goto(url);
    await expectTheme(page, theme);
    await page.getByRole('button', { name: '转为数据库' }).click();
    await expectToast(page, '已转为数据库');
    const database = page.getByRole('region', { name: `${title} 数据库` });

    await database.getByRole('button', { name: '属性', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '添加属性' }).click();
    await dialog.getByRole('textbox', { name: '属性名称' }).last().fill('截止');
    await dialog.getByRole('combobox', { name: '属性类型' }).last().selectOption('date');
    await dialog.getByRole('button', { name: '保存' }).click();
    await expect(dialog).toBeHidden();

    await database.getByRole('button', { name: '新建视图' }).click();
    await database.getByRole('button', { name: '日历', exact: true }).click();
    await expect(database.getByRole('tab', { name: '日历 1' })).toHaveAttribute('aria-selected', 'true');
    await database.getByRole('button', { name: '新建一行' }).click();
    await database.getByRole('textbox', { name: '新页面的标题' }).fill('会议');
    await database.getByRole('button', { name: '创建', exact: true }).click();

    const today = await page.evaluate(() => {
      const now = new Date();
      return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    });
    const listed = database.locator('[data-calendar-row]').filter({ hasText: '会议' });
    const dated = page.waitForResponse(
      (response) =>
        response.request().method() === 'PATCH' &&
        response.url().includes('/properties') &&
        (response.request().postData() ?? '').includes(today),
    );
    await listed.getByLabel('截止').fill(today);
    expect((await dated).ok()).toBe(true);
    const calendar = database.locator('[data-calendar]');
    // Dragging an event is covered by a unit test; here the date is set from the date field.
    await expect(calendar.getByText('会议').first()).toBeVisible();
    await page.reload();
    const reloaded = page.getByRole('region', { name: `${title} 数据库` });
    if (width > 1000) {
      await expect(page.locator(`.nx-calendar [data-date="${today}"]`).first().getByText('会议')).toBeVisible();
      await expect(reloaded.locator('[data-calendar-row]')).toHaveCount(0);
    } else {
      const again = reloaded.locator('[data-calendar-row]').filter({ hasText: '会议' });
      await expect(again.getByLabel('截止')).toHaveValue(today);
    }
    const box = await page.getByRole('region', { name: `${title} 数据库` }).boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= width).toBe(true);
  });
}
