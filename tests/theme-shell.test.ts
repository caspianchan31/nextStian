// @vitest-environment happy-dom
import { createElement, type ReactNode } from 'react';
import { MotionGlobalConfig } from 'motion/react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminGate } from '@/components/admin-gate';
import { AppShell, type NavNode } from '@/components/app-shell';
import { setSessionSnapshot } from '@/lib/client/session';
import { buildSpaceSwitchUrl, docReadingHref, type SpaceNavItem } from '@/lib/client/spaces';

const look = vi.hoisted(() => ({ theme: 'sky', pathname: '/docs/main/guide' }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: () => {}, replace: () => {}, push: () => {} }),
  usePathname: () => look.pathname,
}));
vi.mock('fumadocs-ui/provider/base', () => ({
  useTheme: () => ({ resolvedTheme: look.theme, setTheme: () => {} }),
}));
/* AppShell only needs the shell context from there; the root provider wants a running Next.js. */
vi.mock('fumadocs-ui/provider/next', () => ({ RootProvider: () => null }));
MotionGlobalConfig.skipAnimations = true;

const tree: NavNode[] = [
  {
    type: 'folder',
    name: '指南',
    index: { type: 'page', id: 'home', name: '指南', url: '/docs/main/guide', path: 'guide/index.mdx', canManage: true },
    children: [{ type: 'page', id: 'install', name: '安装', url: '/docs/main/guide/install', path: 'guide/install.mdx' }],
  },
];
const owner = { id: 'owner', name: 'Owner', email: 'owner@example.com', role: 'owner' as const };
const mainSpace = (canManage: boolean): SpaceNavItem => ({
  id: 'space_main',
  slug: 'main',
  name: '主空间',
  description: '',
  visibility: 'public',
  allowMcpWrite: true,
  myRole: canManage ? 'owner' : null,
  canManage,
});

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  look.theme = 'sky';
  look.pathname = '/docs/main/guide';
  setSessionSnapshot(null);
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('Failed to fetch');
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
  vi.unstubAllGlobals();
});

const render = (children: ReactNode) =>
  root.render(createElement(AppShell, { tree, rendered: '', initialUser: owner, initialSky: true, children }));
const renderAs = (user: typeof owner | null, sky: boolean, spaces = [mainSpace(Boolean(user))]) => {
  look.theme = sky ? 'sky' : 'light';
  root.render(createElement(AppShell, { tree, rendered: '', initialUser: user, initialSky: sky, spaces, children: null }));
};
const hrefs = () =>
  [...document.querySelectorAll('a[href]')].map((link) => link.getAttribute('href')!.split('?')[0]);
const ADMIN_ROUTES = /^\/(spaces|keys|account|proposals|reviews|inbox|edit)(\/|$)/;
const find = (selector: string) =>
  vi.waitFor(
    () => {
      const element = container.querySelector(selector);
      if (!element) throw new Error(`not there yet: ${selector}`);
      return element;
    },
    { timeout: 10_000 },
  );

describe('sky theme shell', () => {
  it('opens a folder home page from its title, with the page menu', async () => {
    render(null);

    const title = await find('[data-sky="sidebar"] a[data-folder-home]');
    expect(title.getAttribute('href')).toBe('/docs/main/guide');
    expect(title.getAttribute('data-active')).toBe('true');
    expect(title.textContent).toBe('指南');
    await find('[aria-label="收藏：指南"]');
    await find('[aria-label="收起目录：指南"]');
    expect(title.parentElement?.querySelectorAll('button')).toHaveLength(3);
  });

  it('shows a failed load with a retry under its own top bar', async () => {
    render(createElement(AdminGate, { children: null }));

    await find('header[data-sky="topbar"][data-top-bar]');
    const alert = await find('[role="alert"]');
    expect(alert.textContent).toContain('没能读取账号状态');
    expect(alert.querySelector('button')?.textContent).toBe('重试');
  });

  it('remembers a collapsed sidebar, keeps it out of the tab order and offers search in the top bar', async () => {
    window.localStorage.setItem('nextstian:sidebar-collapsed:v1', '1');
    render(null);

    const aside = await find('aside[aria-label="文档目录"][inert]');
    expect(aside.querySelector('[data-sky="sidebar"]')).not.toBeNull();
    await find('header[data-sky="topbar"] [aria-label="打开命令面板"]');

    (await find('header[data-sky="topbar"] [aria-label="切换目录侧栏"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(container.querySelector('aside[aria-label="文档目录"]')?.hasAttribute('inert')).toBe(false));
    expect(window.localStorage.getItem('nextstian:sidebar-collapsed:v1')).toBeNull();
    expect(container.querySelector('header[data-sky="topbar"] [aria-label="打开命令面板"]')).toBeNull();
  });

  it('has no second breadcrumb in the sidebar', async () => {
    render(null);
    await find('[data-sky="sidebar"] a[data-folder-home]');
    expect(container.querySelector('[aria-label="面包屑"]')).toBeNull();
  });
});

describe('switching spaces', () => {
  it('stays on the proposals page and puts the space in the address', () => {
    expect(buildSpaceSwitchUrl('/proposals', 'team')).toBe('/proposals?space=team');
    expect(buildSpaceSwitchUrl('/proposals', 'main')).toBe('/proposals?space=main');
  });
});

describe('top navigation', () => {
  it('keeps reading, proposals and the playground as the only tabs, with a pending count', async () => {
    vi.stubGlobal('fetch', async (input: string) => {
      if (String(input).startsWith('/api/stats')) return Response.json({ pendingProposals: 3, docs: [] });
      throw new TypeError('Failed to fetch');
    });
    renderAs(owner, false);

    const nav = await find('nav[aria-label="主视图"]');
    await vi.waitFor(() => expect(nav.querySelector('[data-pending-badge]')?.textContent).toBe('3 条待审'));
    expect([...nav.querySelectorAll('a')].map((tab) => tab.getAttribute('href'))).toEqual([
      '/docs/main/guide',
      '/proposals',
      '/playground',
    ]);
    expect(nav.querySelector('[aria-current="page"]')?.getAttribute('href')).toBe('/docs/main/guide');
    expect(container.querySelector('[data-pending-badge]')?.closest('a')?.getAttribute('href')).toBe('/proposals');
  });

  for (const sky of [false, true]) {
    it(`shows a visitor no management entry (${sky ? 'sky' : 'default'} theme)`, async () => {
      renderAs(null, sky, [mainSpace(false)]);
      await find('[data-sky="sidebar"] a[data-folder-home]');

      expect(hrefs().filter((href) => ADMIN_ROUTES.test(href))).toEqual([]);
      expect(document.body.textContent).not.toMatch(/空间设置|API Key|用户中心|在线编辑|开放 Tools|活跃 Keys/);
    });

    it(`opens space settings from the space switcher only for a manager (${sky ? 'sky' : 'default'} theme)`, async () => {
      renderAs(owner, sky);
      (await find('[aria-label^="切换知识空间"]') as HTMLButtonElement).click();
      await vi.waitFor(() => expect(document.body.textContent).toContain('空间设置：主空间'));
      expect(container.querySelector('[aria-label="空间设置"]')).toBeNull();
      expect(document.body.textContent).not.toMatch(/开放 Tools|活跃 Keys|版本快照/);
    });
  }

  it('hides space settings in the switcher from a reader who cannot manage the space', async () => {
    renderAs({ ...owner, role: 'member' as never }, false, [mainSpace(false)]);
    (await find('[aria-label^="切换知识空间"]') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.body.querySelector('[role="menuitemradio"]')).not.toBeNull());
    expect(document.body.textContent).not.toContain('空间设置');
  });
  for (const sky of [false, true]) {
    it(`keeps the reading link on a page in a space the visitor cannot see (${sky ? 'sky' : 'default'} theme)`, async () => {
      look.pathname = '/docs/engineering-wiki/daily-report';
      renderAs(null, sky, [mainSpace(false)]);
      await find('header[data-top-bar]');

      expect(hrefs().filter((href) => href.startsWith('/docs/main/engineering-wiki'))).toEqual([]);
      if (!sky) {
        const read = [...container.querySelectorAll('nav[aria-label="主视图"] a')].find((tab) => tab.textContent === '阅读');
        expect(read?.getAttribute('href')).toBe('/docs/engineering-wiki/daily-report');
      }
    });
  }

  it('leads back to reading from the editor in the same space', () => {
    expect(docReadingHref('/edit/team/guide/intro', 'team', ['main', 'team'])).toBe('/docs/team/guide/intro');
    expect(docReadingHref('/edit/main', 'main', ['main'])).toBe('/docs/main');
    expect(docReadingHref('/docs/engineering-wiki/daily-report', 'main', ['main'])).toBe('/docs/engineering-wiki/daily-report');
  });

  const arrowDown = () =>
    document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  const focusedRole = () => document.activeElement?.getAttribute('role');

  it('walks the space switcher with arrow keys and shows the MCP write switch for a new space', async () => {
    renderAs(owner, false);
    (await find('[aria-label^="切换知识空间"]') as HTMLButtonElement).click();
    const menu = await vi.waitFor(() => {
      const found = document.querySelector('[role="menu"]');
      if (!found) throw new Error('no menu');
      return found;
    });
    await vi.waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));

    arrowDown();
    await vi.waitFor(() => expect(focusedRole()).toMatch(/^menuitem/));
    const create = [...menu.querySelectorAll('[role="menuitem"]')].find((item) => item.textContent === '新建知识空间');
    (create as HTMLButtonElement).click();

    const mcp = await vi.waitFor(() => {
      const found = document.querySelector('[role="dialog"] [role="switch"][aria-label="允许 MCP 写入"]');
      if (!found) throw new Error('no switch');
      return found;
    });
    expect(mcp.getAttribute('aria-checked')).toBe('true');
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toMatch(/v0\.\d/);
  });

  it('walks the account menu with arrow keys', async () => {
    renderAs(owner, false);
    (await find('[aria-label="账号菜单：Owner"]') as HTMLButtonElement).click();
    const menu = await vi.waitFor(() => {
      const found = document.querySelector('[role="menu"]');
      if (!found) throw new Error('no menu');
      return found;
    });
    await vi.waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));

    arrowDown();
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe('通知'));
    arrowDown();
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe('评审'));
  });
});
