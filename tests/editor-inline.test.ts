// @vitest-environment happy-dom
import type { Editor as TiptapEditor } from '@tiptap/core';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DocActions } from '@/components/doc-actions';
import { Editor } from '@/components/editor';
import { ReadingEditor } from '@/components/reading-editor';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: () => {}, push: () => {}, refresh: () => {} }),
  usePathname: () => '/docs/main/page',
}));
vi.mock('@/lib/docs/preview-action', () => ({ renderDraftPreview: async () => ({ ok: false, error: '无预览' }) }));

const content = '---\ntitle: 页面\n---\n\n正文\n';
const doc = { path: 'page.mdx', docId: 'doc-1', title: '页面', description: '', version: 2, content };

let blockEditor = true;
let conflict = false;
let events: string[] = [];
let writes: Array<{ content: string; editor?: string; autosave?: boolean }> = [];
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  blockEditor = true;
  conflict = false;
  events = [];
  writes = [];
  sessionStorage.clear();
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://test.local');
    const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (init?.method === 'PUT') {
      writes.push(JSON.parse(String(init.body)));
      events.push('write');
      if (conflict) {
        return new Response(JSON.stringify({ error: 'version_conflict', currentVersion: 3 }), { status: 409 });
      }
      return answer({ version: 3 });
    }
    if (url.pathname === '/api/admin/spaces/main') return answer({ space: { slug: 'main', blockEditor } });
    if (url.pathname === '/api/admin/doc/permissions') return answer({ effective: { viewer: { level: 'manager' } } });
    if (url.pathname === '/api/admin/revisions') return answer({ revisions: [] });
    if (url.pathname === '/api/stats') return answer({ docs: [] });
    if (url.searchParams.has('path')) return answer(conflict ? { ...doc, version: 3 } : doc);
    return answer({
      docs: [
        { path: 'index.mdx', url: '/docs/main', title: '首页', version: 1 },
        { path: 'page.mdx', url: '/docs/main/page', title: '页面', version: 2 },
      ],
      deleted: [],
    });
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
  vi.unstubAllGlobals();
});

const onDone = () => events.push('done');
const render = (initialUrl = '/docs/main/page') =>
  root.render(
    createElement(Editor, {
      inline: true,
      onDone,
      initialUrl,
      canRollback: false,
      renderPreview: async () => ({ ok: false as const, error: '无预览' }),
    }),
  );

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);
const state = () => container.querySelector('[aria-label="保存状态"]')?.getAttribute('data-state');
const prose = () => container.querySelector('.ns-prose');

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

async function typeInBlocks(text: string) {
  const surface = await until(prose);
  await until(() => state() === 'saved');
  (surface as unknown as { editor: TiptapEditor }).editor.commands.insertContent(text);
  await until(() => state() === 'pending');
}

describe('editing on the reading page', () => {
  it('opens the page being read in blocks, without the editor page around it', async () => {
    render();
    await until(prose);
    expect(button('块编辑')?.getAttribute('aria-pressed')).toBe('true');
    expect(button('源码')).toBeDefined();
    expect(container.querySelector('[aria-label="选择文档"]')).toBeNull();
    expect(container.textContent).not.toContain('修订时间轴');
    expect(button('新建文档')).toBeUndefined();
    expect(button('分栏')).toBeUndefined();
    expect(container.querySelector('a[href="/edit/main/page"]')?.textContent).toBe('完整编辑器');
    expect((container.querySelector('[aria-label="页面标题"]') as HTMLInputElement).value).toBe('页面');
  });

  it('saves what is pending before it is done', async () => {
    render();
    await typeInBlocks('就地修改');
    button('完成')!.click();
    await until(() => events.includes('done'));
    expect(events).toEqual(['write', 'done']);
    expect(writes[0]).toMatchObject({ editor: 'blocks', expectedVersion: 2 });
    expect(writes[0].content).toContain('就地修改');
  });

  it('is done at once when nothing changed', async () => {
    render();
    await until(prose);
    await until(() => state() === 'saved');
    button('完成')!.click();
    expect(events).toEqual(['done']);
  });

  it('stays open on a conflict, keeping what was typed', async () => {
    conflict = true;
    vi.stubGlobal('confirm', () => false);
    render();
    await typeInBlocks('我的字');
    button('完成')!.click();
    await until(() => state() === 'conflict');
    await until(() => button('完成') && !button('完成')!.disabled);
    expect(events).toEqual(['write']);
    expect(container.textContent).toContain('自动保存已暂停');

    button('完成')!.click();
    expect(events).toEqual(['write']);
  });

  it('falls back to source in place when the space has block editing off', async () => {
    blockEditor = false;
    render();
    await until(() => container.querySelector('textarea#doc-source'));
    expect(prose()).toBeNull();
    expect(container.querySelector('[aria-label="编辑视图模式"]')).toBeNull();
  });

  it('does not open another page when the one being read is gone', async () => {
    render('/docs/main/missing');
    await until(() => container.textContent?.includes('没有找到这个页面'));
    expect(prose()).toBeNull();
    expect(container.querySelector('textarea')).toBeNull();
  });
});

describe('the edit button on the reading page', () => {
  const actions = (editable: boolean, editUrl: string | null = '/edit/main/page') =>
    renderToStaticMarkup(
      createElement(
        ReadingEditor,
        { editable, pageUrl: '/docs/main/page' },
        createElement(DocActions, { markdownUrl: '/docs/main/page.md', editUrl }),
      ),
    );

  it('edits in place for someone who may edit the page', () => {
    const html = actions(true);
    expect(html).toMatch(/<button[^>]*class="lg-btn lg-btn-primary"[^>]*>.*编辑本页/);
    expect(html).not.toContain('href="/edit/main/page"');
  });

  it('keeps the link to sign in for a visitor, and nothing for a reader without edit rights', () => {
    expect(actions(false)).toContain('href="/edit/main/page"');
    const reader = actions(false, null);
    expect(reader).toContain('你没有编辑本页的权限');
    expect(reader).not.toContain('编辑本页</span>');
  });
});
