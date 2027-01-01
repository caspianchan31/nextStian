// @vitest-environment happy-dom
import type { Editor as TiptapEditor } from '@tiptap/core';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Editor } from '@/components/editor';

/* PR 5 of the realtime plan: without a room, the page editor behaves exactly as single-user editing. */

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: () => {}, push: () => {}, refresh: () => {} }),
  usePathname: () => '/edit/main',
}));

const doc = { path: 'page.mdx', docId: 'doc-1', title: '页面', description: '', version: 2, content: '第一段。\n' };

let joins: unknown[] = [];
let writes: Array<{ content: string; editor?: string; autosave?: boolean }> = [];
let joinAnswer: () => Response;
let root: Root;
let container: HTMLElement;

beforeEach(() => {
  joins = [];
  writes = [];
  joinAnswer = () => new Response(JSON.stringify({ room: null }), { status: 200 });
  sessionStorage.clear();
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://test.local');
    const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (url.pathname === '/api/admin/doc/realtime') {
      joins.push(JSON.parse(String(init?.body)));
      return joinAnswer();
    }
    if (init?.method === 'PUT') {
      writes.push(JSON.parse(String(init.body)));
      return answer({ version: 3 });
    }
    if (url.pathname === '/api/admin/spaces/main') return answer({ space: { slug: 'main', blockEditor: true } });
    if (url.pathname === '/api/admin/doc/permissions') return answer({ effective: { viewer: { level: 'manager' } } });
    if (url.pathname === '/api/admin/revisions') return answer({ revisions: [] });
    if (url.pathname === '/api/stats') return answer({ docs: [] });
    if (url.searchParams.has('path')) return answer(doc);
    return answer({ docs: [{ path: 'page.mdx', url: '/docs/main', title: '页面', docId: 'doc-1', version: 2 }], deleted: [] });
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
  vi.unstubAllGlobals();
});

const render = (realtime?: boolean) =>
  root.render(
    createElement(Editor, {
      initialUrl: '/docs/main',
      canRollback: true,
      renderPreview: async () => ({ ok: false as const, error: '无预览' }),
      ...(realtime === undefined ? {} : { realtime }),
    }),
  );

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

const editorOf = () => (container.querySelector('.ns-prose') as unknown as { editor?: TiptapEditor } | null)?.editor;

async function typeInBlocks(text: string) {
  const editor = await until(editorOf);
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  editor.commands.insertContent(text);
}

describe('single-user editing next to realtime', () => {
  it('never asks for a room while the switch is off', async () => {
    render();
    await typeInBlocks('单人');
    await until(() => writes.length === 1);
    expect(writes[0]).toMatchObject({ editor: 'blocks', autosave: true, content: '第一段。单人\n' });
    expect(joins).toEqual([]);
    expect(container.querySelector('[aria-label="多人编辑状态"]')).toBeNull();
  });

  it.each([
    ['hands out no room', () => new Response(JSON.stringify({ room: null }), { status: 200 })],
    ['fails', () => new Response(JSON.stringify({ error: 'internal_error' }), { status: 500 })],
  ])('stays in single-user mode when the room route %s', async (_name, answer) => {
    joinAnswer = answer;
    render(true);
    await typeInBlocks('退回单人');
    await until(() => writes.length === 1);
    expect(joins).toEqual([{ documentId: 'doc-1' }]);
    expect(writes[0]).toMatchObject({ editor: 'blocks', autosave: true, content: '第一段。退回单人\n' });
    expect(container.querySelector('[aria-label="多人编辑状态"]')).toBeNull();
    await until(() => container.querySelector('[aria-label="保存状态"]')?.getAttribute('data-state') === 'saved');
    /* Once refused, the page does not ask again on every save. */
    expect(joins).toHaveLength(1);
  });
});
