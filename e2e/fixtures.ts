import { randomBytes } from 'node:crypto';
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';

export type Theme = 'light' | 'sky';
export type ThemeOptions = { theme: Theme };

export const OWNER_STATE = 'e2e/.auth/owner.json';
export const OWNER = { name: 'E2E Owner', email: 'owner@example.com' };
export const ownerPassword = () => process.env.E2E_OWNER_PASSWORD ?? '';
export const setupToken = () => process.env.E2E_SETUP_TOKEN ?? '';

/** Starts every page of the context in `theme`, the way a returning visitor would see it. */
export async function applyTheme(context: BrowserContext, theme: Theme, baseURL: string) {
  await context.addInitScript((value) => {
    try {
      window.localStorage.setItem('theme', value);
    } catch {}
  }, theme);
  if (theme === 'sky') await context.addCookies([{ name: 'nextstian-theme', value: 'sky', url: baseURL }]);
}

export const test = base.extend<ThemeOptions & { tag: string; newGuestPage: () => Promise<Page> }>({
  theme: ['light', { option: true }],
  context: async ({ context, theme, baseURL }, use) => {
    await applyTheme(context, theme, baseURL!);
    await use(context);
  },
  // Both projects share one server, so every page they create carries a unique tag.
  tag: async ({ theme }, use) => {
    await use(`${theme}-${randomBytes(3).toString('hex')}`);
  },
  newGuestPage: async ({ browser, theme, baseURL }, use) => {
    const contexts: BrowserContext[] = [];
    await use(async () => {
      const context = await browser.newContext({
        baseURL,
        locale: 'zh-CN',
        viewport: { width: 1440, height: 900 },
        storageState: { cookies: [], origins: [] },
      });
      contexts.push(context);
      await applyTheme(context, theme, baseURL!);
      return context.newPage();
    });
    await Promise.all(contexts.map((context) => context.close()));
  },
});

export { expect };

export const sidebar = (page: Page) => page.getByRole('complementary', { name: '文档目录' });

/** A page link in the sidebar tree. The recent and favourite shortcuts are not list items. */
export const treeLink = (page: Page, name: string) =>
  sidebar(page).getByRole('listitem').getByRole('link', { name, exact: true });

export async function openPageMenu(page: Page, name: string) {
  await sidebar(page).getByRole('button', { name: `页面操作：${name}`, exact: true }).click();
  return page.getByRole('menu');
}

export async function expectToast(page: Page, text: string) {
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: text }).first()).toBeVisible();
}

export async function expectTheme(page: Page, theme: Theme) {
  await expect(page.locator('html')).toHaveClass(new RegExp(`(^|\\s)${theme}(\\s|$)`));
}

/** Signing in with no page to return to lands on the home page; the default look forwards it to the docs. */
export async function expectHome(page: Page, theme: Theme) {
  await expect(page).toHaveURL(theme === 'sky' ? /127\.0\.0\.1:\d+\/$/ : /127\.0\.0\.1:\d+\/docs\/main$/);
}

export const docUrl = (path: string) => `/docs/main/${path.replace(/(\/index)?\.mdx$/, '')}`;

/** Creates a page as the signed-in user through the public pages API. */
export async function seedPage(page: Page, input: { path: string; title: string; content?: string }) {
  const response = await page.request.post('/api/v1/pages', {
    data: { space: 'main', content: 'Seeded by the browser tests.', ...input },
  });
  expect(response.status(), await response.text()).toBe(201);
  return docUrl(input.path);
}
