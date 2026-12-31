// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveSync } from '@/components/live-sync';
import { SkyAskBar } from '@/components/sky/ask-bar';
import { editInPlace, noteOwnWrite, onlyOwnChanges } from '@/lib/client/edit-in-place';
import type { Stats } from '@/lib/client/stats';

const toasts: string[] = [];
const refreshes: number[] = [];
let stats: Stats | null = null;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: () => refreshes.push(1) }),
  usePathname: () => '/docs/main/page',
}));
vi.mock('sonner', () => ({ toast: { info: (title: string) => toasts.push(title) } }));
vi.mock('@/lib/client/stats', () => ({ useStats: () => stats }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const doc = (path: string, version: number, title = path) => ({ path, url: `/docs/main/${path}`, title, version, actor: '我' });
const snapshot = (signature: string, docs: Stats['docs']): Stats => ({ signature, tools: 0, calls: 0, keys: 0, revisions: 0, docs });

let root: Root;
let container: HTMLElement;
const releases: Array<() => void> = [];

beforeEach(() => {
  toasts.length = 0;
  refreshes.length = 0;
  stats = null;
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  releases.splice(0).forEach((release) => release());
});

const hold = (space: string, path: string) => {
  const release = editInPlace(space, path);
  releases.push(release);
  return release;
};

/** Renders LiveSync on the reading page, then lets the poller bring `next`. */
function poll(next: Stats, rendered = 'first') {
  stats = next;
  act(() => root.render(createElement(LiveSync, { rendered, spaceSlug: 'main' })));
}

describe('which changes are the writer’s own', () => {
  it('counts a page open in place and a version this tab wrote', () => {
    const before = [doc('a.mdx', 1), doc('b.mdx', 1)];
    expect(onlyOwnChanges('main', before, [doc('a.mdx', 2), doc('b.mdx', 1)])).toBe(false);
    hold('main', 'a.mdx');
    expect(onlyOwnChanges('main', before, [doc('a.mdx', 2), doc('b.mdx', 1)])).toBe(true);
    expect(onlyOwnChanges('other', before, [doc('a.mdx', 2), doc('b.mdx', 1)])).toBe(false);
    noteOwnWrite('main', 'b.mdx', 5);
    expect(onlyOwnChanges('main', before, [doc('a.mdx', 2), doc('b.mdx', 5)])).toBe(true);
    expect(onlyOwnChanges('main', before, [doc('a.mdx', 2), doc('b.mdx', 6)])).toBe(false);
  });

  it('does not count a new or removed page, or a change it cannot name', () => {
    hold('main', 'a.mdx');
    expect(onlyOwnChanges('main', [doc('a.mdx', 1)], [doc('a.mdx', 2), doc('c.mdx', 1)])).toBe(false);
    expect(onlyOwnChanges('main', [doc('a.mdx', 1), doc('c.mdx', 1)], [doc('a.mdx', 2)])).toBe(false);
    expect(onlyOwnChanges('main', [doc('a.mdx', 1)], [doc('a.mdx', 1)])).toBe(false);
  });
});

describe('the “document updated” notice', () => {
  it('stays quiet for autosaves while the page is edited in place, and after it is done', () => {
    poll(snapshot('s1', [doc('page.mdx', 1)]));
    const release = hold('main', 'page.mdx');
    poll(snapshot('s2', [doc('page.mdx', 2)]));
    poll(snapshot('s3', [doc('page.mdx', 3)]));
    expect(toasts).toEqual([]);
    expect(refreshes.length).toBeGreaterThan(0);

    noteOwnWrite('main', 'page.mdx', 4);
    release();
    poll(snapshot('s4', [doc('page.mdx', 4)]));
    expect(toasts).toEqual([]);
  });

  it('still tells about someone else’s change, on the reading page and while editing another page', () => {
    poll(snapshot('s1', [doc('page.mdx', 1), doc('other.mdx', 1)]));
    poll(snapshot('s2', [doc('page.mdx', 2), doc('other.mdx', 1)]));
    expect(toasts).toEqual(['文档已更新']);

    hold('main', 'page.mdx');
    poll(snapshot('s3', [doc('page.mdx', 3), doc('other.mdx', 2)]));
    expect(toasts).toEqual(['文档已更新', '文档已更新']);
  });

  it('tells about a change after editing ends that this tab did not write', () => {
    poll(snapshot('s1', [doc('page.mdx', 1)]));
    const release = hold('main', 'page.mdx');
    noteOwnWrite('main', 'page.mdx', 2);
    poll(snapshot('s2', [doc('page.mdx', 2)]));
    release();
    poll(snapshot('s3', [doc('page.mdx', 3)]));
    expect(toasts).toEqual(['文档已更新']);
  });
});

describe('the sky search bar', () => {
  it('hides while a page is edited in place and comes back after', () => {
    act(() => root.render(createElement(SkyAskBar, { onSubmit: () => {} })));
    expect(container.querySelector('[data-sky="ask-bar"]')).not.toBeNull();
    let release = () => {};
    act(() => {
      release = editInPlace('main', 'page.mdx');
    });
    expect(container.querySelector('[data-sky="ask-bar"]')).toBeNull();
    act(() => release());
    expect(container.querySelector('[data-sky="ask-bar"]')).not.toBeNull();
  });
});
