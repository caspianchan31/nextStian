// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandPalette } from '@/components/command-palette';
import { setRememberedSpace } from '@/lib/client/spaces';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: () => {}, replace: () => {}, push: () => {} }),
  usePathname: () => '/docs/main',
}));
vi.mock('fumadocs-ui/provider/base', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: () => {} }),
}));

const space = (slug: string, name: string) => ({
  id: `space_${slug}`,
  slug,
  name,
  description: '',
  visibility: 'internal',
  allowMcpWrite: true,
  myRole: 'viewer',
  canManage: false,
});
const hit = (slug: string, text: string) => ({
  id: `${slug}-hit`,
  url: `/docs/${slug}/rollback#steps`,
  type: 'text',
  content: text,
  pageId: `${slug}-page`,
  version: 1,
  citationUrl: `/cite/${slug}-page/1`,
  highlights: [],
});

let root: Root;
let container: HTMLElement;
let searches: URLSearchParams[];
let copied: string[];
let onOpenChange: ReturnType<typeof vi.fn<(open: boolean) => void>>;

beforeEach(() => {
  searches = [];
  copied = [];
  onOpenChange = vi.fn<(open: boolean) => void>();
  setRememberedSpace('main');
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/admin/spaces') {
      return Response.json({ spaces: [space('main', '主空间'), space('team', '产品团队')] });
    }
    if (url.pathname === '/api/search') {
      searches.push(url.searchParams);
      const scope = url.searchParams.get('space');
      const results = [hit('main', '主空间的回滚步骤'), hit('team', '团队的回滚步骤')].filter(
        (item) => !scope || item.url.startsWith(`/docs/${scope}/`),
      );
      return Response.json({ results });
    }
    if (url.pathname === '/api/stats') return Response.json({ docs: [] });
    return Response.json({}, { status: 500 });
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => void copied.push(text) },
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const open = () =>
  act(() => root.render(createElement(CommandPalette, { open: true, onOpenChange, seed: { query: '回滚' } })));
const copyItem = () =>
  vi.waitFor(
    () => {
      const item = document.body.querySelector<HTMLElement>('[data-value="action:copy-prompt"]');
      if (!item) throw new Error('no copy item yet');
      return item;
    },
    { timeout: 5_000 },
  );

describe('search in ⌘K', () => {
  it('searches the current space until the reader picks all spaces, and copies only that range', async () => {
    await open();
    let item = await copyItem();
    expect(searches.at(-1)?.get('space')).toBe('main');
    expect(item.textContent).toContain('1 条片段 · 「主空间」空间');

    await act(async () => item.click());
    await vi.waitFor(() => expect(copied).toHaveLength(1));
    expect(copied[0]).toContain('主空间的回滚步骤');
    expect(copied[0]).not.toContain('团队');

    await open();
    const scope = await vi.waitFor(() => {
      const select = document.body.querySelector<HTMLSelectElement>('select[aria-label="搜索范围"]');
      if (!select) throw new Error('no scope picker yet');
      return select;
    });
    expect(scope.selectedOptions[0].textContent).toBe('当前空间：主空间');
    await act(async () => {
      scope.value = '*';
      scope.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await vi.waitFor(() => expect(searches.at(-1)?.has('space')).toBe(false));
    item = await vi.waitFor(async () => {
      const next = await copyItem();
      expect(next.textContent).toContain('2 条片段 · 所有可读空间');
      return next;
    });
    await act(async () => item.click());
    await vi.waitFor(() => expect(copied).toHaveLength(2));
    expect(copied[1]).toContain('[产品团队] 团队的回滚步骤');
  });

  it('ignores Esc and Enter that only end an IME composition', async () => {
    await open();
    await copyItem();
    const input = await vi.waitFor(() => {
      const field = document.body.querySelector<HTMLInputElement>('[cmdk-input]');
      if (!field) throw new Error('no input yet');
      return field;
    });

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true }));
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(copied).toEqual([]);

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('leaves Ctrl+K alone while another modal dialog is open', async () => {
    await act(async () => root.render(createElement(CommandPalette, { open: false, onOpenChange })));
    const press = () =>
      act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }));
      });
    const modal = document.body.appendChild(document.createElement('div'));
    modal.setAttribute('aria-modal', 'true');

    await press();
    expect(onOpenChange).not.toHaveBeenCalled();

    modal.remove();
    await press();
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });
});
