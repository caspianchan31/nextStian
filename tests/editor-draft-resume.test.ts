// @vitest-environment happy-dom
import type { Editor as TiptapEditor } from '@tiptap/core';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTOSAVE_DELAY_MS, Editor } from '@/components/editor';
import { editorDraftKey } from '@/lib/client/editor-drafts';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: () => {}, push: () => {} }),
  usePathname: () => '/edit/main',
}));

const opened = '---\ntitle: 页面\n---\n\n<Steps>\n  <Step>只读步骤</Step>\n</Steps>\n\n正文\n';
/* What the block editor had written after the Steps block was deleted. */
const draft = '---\ntitle: 页面\n---\n\n正文改过\n';
const latest = `${opened}\n别人追加\n`;

let blockEditor = true;
let level = 'manager';
let writes: Array<{ content: string; editor?: string }> = [];
let offline = false;
let conflict = false;
let root: Root;
let container: HTMLElement;

const doc = { path: 'page.mdx', docId: 'doc-1', title: '页面', description: '', version: 2, content: latest };

beforeEach(() => {
  blockEditor = true;
  level = 'manager';
  writes = [];
  offline = false;
  conflict = false;
  sessionStorage.clear();
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://test.local');
    const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (init?.method === 'PUT') {
      if (offline) throw new TypeError('Failed to fetch');
      writes.push(JSON.parse(String(init.body)));
      if (conflict) {
        return new Response(JSON.stringify({ error: 'version_conflict', currentVersion: 3 }), { status: 409 });
      }
      return answer({ version: 3 });
    }
    if (url.pathname === '/api/admin/spaces/main') return answer({ space: { slug: 'main', blockEditor } });
    if (url.pathname === '/api/admin/doc/permissions') return answer({ effective: { viewer: { level } } });
    if (url.pathname === '/api/admin/revisions') return answer({ revisions: [] });
    if (url.pathname === '/api/stats') return answer({ docs: [] });
    if (url.searchParams.has('path')) return answer(doc);
    return answer({ docs: [{ path: 'page.mdx', url: '/docs/main', title: '页面', version: 2 }], deleted: [] });
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
  vi.unstubAllGlobals();
});

function keepDraft(baseVersion: number) {
  sessionStorage.setItem(
    editorDraftKey('main', doc),
    JSON.stringify({ baseVersion, content: draft, title: '页面', description: '', blocks: true }),
  );
}

const render = () => root.render(createElement(Editor, { initialUrl: '/docs/main', canRollback: true, renderPreview: async () => ({ ok: false as const, error: '无预览' }) }));

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((item) => item.textContent?.trim() === label);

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

const prose = () => container.querySelector('.ns-prose');
const saveButton = () => {
  const found = button('立即保存');
  return found && !found.disabled ? found : undefined;
};

describe('a draft written in the block editor', () => {
  it('returns there after a newer version, and asks before saving its removals', async () => {
    keepDraft(1);
    const asked: string[] = [];
    let agree = true;
    vi.stubGlobal('confirm', (message: string) => {
      asked.push(message);
      return agree;
    });
    render();

    (await until(() => button('用草稿继续编辑'))).click();
    await until(prose);
    expect(button('块编辑')?.getAttribute('aria-pressed')).toBe('true');

    agree = false;
    (await until(saveButton)).click();
    await until(() => asked.length === 2);
    expect(asked[1]).toContain('<Steps>');
    expect(writes).toEqual([]);

    agree = true;
    (await until(saveButton)).click();
    await until(() => writes.length === 1);
    expect(writes[0]).toMatchObject({ editor: 'blocks', content: draft });
  });

  it('opens as source, with a view button lit, when the space has turned block editing off', async () => {
    blockEditor = false;
    keepDraft(2);
    render();

    await until(() => container.querySelector('textarea#doc-source'));
    await until(() => container.querySelector('[aria-label="编辑视图模式"] [aria-pressed="true"]'));
    expect(button('块编辑')).toBeUndefined();
  });

  it('says the page is out of sight, not merely read only, when access is gone', async () => {
    level = 'none';
    render();
    await until(() => container.textContent?.includes('你已经看不到这个页面'));
    expect(container.textContent).not.toContain('只有查看权限');
  });
});

describe('a save that gets no answer', () => {
  it('does not claim nothing was written', async () => {
    offline = true;
    keepDraft(2);
    vi.stubGlobal('confirm', () => true);
    render();
    (await until(saveButton)).click();
    const notice = await until(() => container.querySelector('[role="alert"]')?.textContent);
    expect(notice).toContain('不确定这次操作是否已经生效');
    expect(notice).not.toContain('没有写入');
  });
});

describe('autosave', () => {
  /* The source box folds the frontmatter away, so it holds only what comes after the header. */
  const HEADER = '---\ntitle: 页面\n---\n';
  function type(text: string) {
    const area = container.querySelector<HTMLTextAreaElement>('textarea#doc-source')!;
    expect(text.startsWith(HEADER)).toBe(true);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text.slice(HEADER.length));
    area.dispatchEvent(new Event('input', { bubbles: true }));
  }
  const state = () => container.querySelector('[aria-label="保存状态"]')?.getAttribute('data-state');

  it('writes the page after a pause, as an autosave on the open version', async () => {
    blockEditor = false;
    render();
    await until(() => container.querySelector('textarea#doc-source'));
    await until(() => state() === 'saved');
    type(`${latest}自动保存的字\n`);
    expect(state()).toBe('pending');
    await until(() => writes.length === 1);
    expect(writes[0]).toMatchObject({ autosave: true, expectedVersion: 2, content: `${latest}自动保存的字\n` });
    await until(() => state() === 'saved');
    expect(sessionStorage.getItem(editorDraftKey('main', doc))).toBeNull();
  });

  it('stops on a conflict without losing what was typed or trying again', async () => {
    blockEditor = false;
    conflict = true;
    render();
    await until(() => container.querySelector('textarea#doc-source'));
    type(`${latest}我的字\n`);
    const banner = await until(() =>
      [...container.querySelectorAll('[role="alert"]')].find((item) => item.textContent?.includes('自动保存已暂停')),
    );
    expect(banner.textContent).toContain('v3');
    expect(state()).toBe('conflict');
    expect(container.querySelector<HTMLTextAreaElement>('textarea#doc-source')!.value).toContain('我的字');
    expect(sessionStorage.getItem(editorDraftKey('main', doc))).toContain('我的字');
    await new Promise((resolve) => setTimeout(resolve, 2000));
    expect(writes).toHaveLength(1);
  });

  const compose = (target: Element, phase: 'start' | 'end') =>
    target.dispatchEvent(new CompositionEvent(`composition${phase}`, { bubbles: true, data: '' }));
  const pause = () => new Promise((resolve) => setTimeout(resolve, AUTOSAVE_DELAY_MS + 500));

  it('waits in the source while an input method is spelling a word', async () => {
    blockEditor = false;
    render();
    const area = await until(() => container.querySelector('textarea#doc-source'));
    await until(() => state() === 'saved');
    compose(area, 'start');
    type(`${latest}ni'hao\n`);
    await pause();
    expect(writes).toEqual([]);
    type(`${latest}你好\n`);
    compose(area, 'end');
    await until(() => writes.length === 1);
    expect(writes[0]).toMatchObject({ autosave: true, content: `${latest}你好\n` });
  });

  it('waits in the block editor while an input method is spelling a word', async () => {
    render();
    const surface = await until(prose);
    await until(() => state() === 'saved');
    const editor = (surface as unknown as { editor: TiptapEditor }).editor;
    compose(surface, 'start');
    editor.commands.insertContent('nihao');
    await until(() => state() === 'pending');
    await pause();
    expect(writes).toEqual([]);
    compose(surface, 'end');
    await until(() => writes.length === 1);
    expect(writes[0]).toMatchObject({ autosave: true, editor: 'blocks' });
    expect(writes[0].content).toContain('nihao');
  });

  it('still sends what is typed when the page is left mid-word', async () => {
    blockEditor = false;
    render();
    const area = await until(() => container.querySelector('textarea#doc-source'));
    await until(() => state() === 'saved');
    type(`${latest}确认的字\n`);
    compose(area, 'start');
    type(`${latest}确认的字ni\n`);
    window.dispatchEvent(new Event('beforeunload'));
    await until(() => writes.length === 1);
    expect(writes[0].content).toContain('确认的字');
  });
});
