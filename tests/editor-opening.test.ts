// @vitest-environment happy-dom
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@/components/editor';
import { openingMode } from '@/lib/editor/opening';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: () => {}, push: () => {} }),
  usePathname: () => '/edit/main',
}));

const PLAIN = '---\ntitle: 页面\n---\n\n## 标题\n\n正文\n';
const COMPONENTS = '---\ntitle: 页面\n---\n\n<Tabs>\n  <Tab>一</Tab>\n</Tabs>\n\n<Cards>\n  <Card title="a" />\n</Cards>\n\n正文\n';
/* Over the block editor's size limit. */
const HUGE = `---\ntitle: 页面\n---\n\n${'很长的一段。'.repeat(8000)}\n`;

describe('which view a page opens in', () => {
  it('opens ordinary pages, and pages with a component or two among the text, in blocks', () => {
    expect(openingMode(PLAIN, 'mdx')).toEqual({ blocks: true });
    expect(openingMode('<Tabs>\n  <Tab>一</Tab>\n</Tabs>\n\n正文\n\n更多\n', 'mdx')).toEqual({ blocks: true });
    const many = Array.from({ length: 7 }, (_, index) => `段落 ${index}`).join('\n\n');
    expect(openingMode(`<Tabs>\n  <Tab>一</Tab>\n</Tabs>\n\n<Cards />\n\n${many}\n`, 'mdx')).toEqual({ blocks: true });
  });

  it('opens pages that are mostly components, or that the block editor cannot open, in source', () => {
    expect(openingMode(COMPONENTS, 'mdx')).toMatchObject({ blocks: false, reason: expect.stringContaining('2 个') });
    expect(openingMode(HUGE, 'mdx')).toMatchObject({ blocks: false, reason: expect.stringContaining('KiB') });
  });
});

let blockEditor = true;
let content = PLAIN;
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  blockEditor = true;
  content = PLAIN;
  sessionStorage.clear();
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input, 'http://test.local');
    const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (url.pathname === '/api/admin/spaces/main') return answer({ space: { slug: 'main', blockEditor } });
    if (url.pathname === '/api/admin/doc/permissions') return answer({ effective: { viewer: { level: 'manager' } } });
    if (url.pathname === '/api/admin/revisions') return answer({ revisions: [] });
    if (url.pathname === '/api/stats') return answer({ docs: [] });
    if (url.searchParams.has('path')) {
      return answer({ path: 'page.mdx', docId: 'doc-1', title: '页面', description: '', version: 1, content });
    }
    return answer({ docs: [{ path: 'page.mdx', url: '/docs/main', title: '页面', version: 1 }], deleted: [] });
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const render = () => root.render(createElement(Editor, { initialUrl: '/docs/main', canRollback: true, renderPreview: vi.fn() }));

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
const pressed = () => container.querySelector('[aria-label="编辑视图模式"] [aria-pressed="true"]')?.textContent?.trim();

async function until<T>(read: () => T): Promise<NonNullable<T>> {
  return vi.waitFor(
    () => {
      const value = read();
      if (!value) throw new Error(`not there yet: ${container.textContent?.slice(0, 200)}`);
      return value;
    },
    { timeout: 10_000, interval: 20 },
  );
}

describe('the editor page', () => {
  it('opens a page in the block editor when the space has it on', async () => {
    render();
    await until(() => container.querySelector('.ns-prose'));
    expect(pressed()).toBe('块编辑');
  });

  it('opens a page that is mostly components in source, and says why', async () => {
    const info = vi.spyOn(toast, 'info');
    content = COMPONENTS;
    render();
    await until(() => info.mock.calls.length > 0);
    expect(info).toHaveBeenCalledWith('已用源码打开', expect.objectContaining({ description: expect.stringContaining('组件') }));
    expect(container.querySelector('.ns-prose')).toBeNull();
    expect(container.querySelector('textarea#doc-source')).not.toBeNull();

    /* Asked for, the block editor still opens it. */
    button('块编辑')!.click();
    await until(() => container.querySelector('.ns-prose'));
  });

  it('goes back to source by itself when the block editor cannot open the page', async () => {
    const info = vi.spyOn(toast, 'info');
    content = HUGE;
    render();
    await until(() => info.mock.calls.length > 0);

    button('块编辑')!.click();
    await until(() => info.mock.calls.some(([title]) => title === '这个页面已切换到源码编辑'));
    await until(() => container.querySelector('textarea#doc-source'));
    expect(pressed()).toBe('源码');
  });

  it('keeps source when the space has block editing off', async () => {
    blockEditor = false;
    render();
    await until(() => container.querySelector('textarea#doc-source'));
    expect(button('块编辑')).toBeUndefined();
  });
});
