import type { Page } from '@playwright/test';
import { applyTheme, expect, test as base } from '../e2e/fixtures';

export { expect, OWNER, seedPage } from '../e2e/fixtures';

/** A second member of `main` who may edit, signed in once by editor.setup.ts. */
export const EDITOR_STATE = 'e2e/.auth/realtime-editor.json';
export const EDITOR = { name: 'RT Editor', email: 'rt-editor@example.com' };

/**
 * `peer` is the second person, in a browser context of their own on the same device and theme as
 * the test's `page`, which belongs to the owner.
 */
export const test = base.extend<{ peer: Page }>({
  peer: async ({ browser, theme, baseURL }, use, testInfo) => {
    const { viewport, userAgent, deviceScaleFactor, isMobile, hasTouch } = testInfo.project.use;
    const context = await browser.newContext({
      baseURL,
      locale: 'zh-CN',
      viewport,
      userAgent,
      deviceScaleFactor,
      isMobile,
      hasTouch,
      storageState: EDITOR_STATE,
    });
    await applyTheme(context, theme, baseURL!);
    await use(await context.newPage());
    await context.close();
  },
});

export const editUrl = (url: string) => url.replace('/docs/', '/edit/');
export const prose = (page: Page) => page.locator('.ns-prose');
export const roomStatus = (page: Page) => page.getByRole('status', { name: '多人编辑状态' });
export const saveStatus = (page: Page) => page.getByRole('status', { name: '保存状态' });
export const people = (page: Page) => page.getByRole('list', { name: '正在编辑的人' });
export const caretOf = (page: Page, name: string) => prose(page).locator('.ns-caret-label', { hasText: name });
export const viewButton = (page: Page, name: '源码' | '块编辑') =>
  page.getByRole('group', { name: '编辑视图模式' }).getByRole('button', { name, exact: true });

/** Opens the page in the block editor and waits until it is in the page's room. */
export async function openInRoom(page: Page, url: string) {
  await page.goto(editUrl(url));
  await expect(roomStatus(page)).toHaveAttribute('data-state', 'live');
  await expect(prose(page)).toBeVisible();
}

/** Puts the caret at the end of the paragraph holding `text` and types there, as an input method hands text over. */
export async function typeAfter(page: Page, text: string, typed: string) {
  await prose(page).getByText(text).click();
  await page.keyboard.press('End');
  await page.keyboard.insertText(typed);
}

export async function savedContent(page: Page, path: string): Promise<string> {
  const response = await page.request.get('/api/admin/doc', { params: { space: 'main', path } });
  expect(response.status(), await response.text()).toBe(200);
  return ((await response.json()) as { content: string }).content;
}
