// @vitest-environment happy-dom
import { createElement, type ReactNode } from 'react';
import { MotionGlobalConfig } from 'motion/react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminGate } from '@/components/admin-gate';
import { AppShell, type NavNode } from '@/components/app-shell';
import { setSessionSnapshot } from '@/lib/client/session';
import { buildSpaceSwitchUrl } from '@/lib/client/spaces';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: () => {}, replace: () => {}, push: () => {} }),
  usePathname: () => '/docs/main/guide',
}));
vi.mock('fumadocs-ui/provider/base', () => ({
  useTheme: () => ({ resolvedTheme: 'sky', setTheme: () => {} }),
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

let root: Root;
let container: HTMLElement;

beforeEach(() => {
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
