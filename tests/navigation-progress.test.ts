// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NavigationProgress, pendingNavigationTarget } from '@/components/navigation-progress';

const nav = vi.hoisted(() => ({ pathname: '/docs/main/guide', search: '' }));

vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.search),
}));

const current = new URL('https://docs.example.com/docs/main/guide?space=main');

function clickOn(anchor: Element, init: MouseEventInit = {}, taken = true): MouseEvent {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
  if (taken) event.preventDefault();
  Object.defineProperty(event, 'target', { value: anchor });
  return event;
}

function anchor(attributes: Record<string, string>): HTMLAnchorElement {
  const element = document.createElement('a');
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.append(document.createElement('span'));
  return element;
}

describe('pendingNavigationTarget', () => {
  it('reports an in-app link that Next.js took over, including clicks on its children', () => {
    const link = anchor({ href: '/docs/main/other' });
    expect(pendingNavigationTarget(clickOn(link.firstElementChild!), current)).toBe('https://docs.example.com/docs/main/other');
    expect(pendingNavigationTarget(clickOn(anchor({ href: '/docs/main/guide?space=team' })), current)).not.toBeNull();
  });

  it('ignores clicks the browser or nobody handles', () => {
    const link = anchor({ href: '/docs/main/other' });
    expect(pendingNavigationTarget(clickOn(link, {}, false), current)).toBeNull();
    expect(pendingNavigationTarget(clickOn(link, { metaKey: true }), current)).toBeNull();
    expect(pendingNavigationTarget(clickOn(link, { button: 1 }), current)).toBeNull();
    expect(pendingNavigationTarget(clickOn(anchor({ href: '/docs/main/other', target: '_blank' })), current)).toBeNull();
    expect(pendingNavigationTarget(clickOn(anchor({ href: '/api/export', download: '' })), current)).toBeNull();
    expect(pendingNavigationTarget(clickOn(anchor({ href: 'https://elsewhere.example/x' })), current)).toBeNull();
    expect(pendingNavigationTarget(clickOn(document.createElement('button')), current)).toBeNull();
  });

  it('ignores links to the page already open, hash jumps included', () => {
    expect(pendingNavigationTarget(clickOn(anchor({ href: '/docs/main/guide?space=main' })), current)).toBeNull();
    expect(pendingNavigationTarget(clickOn(anchor({ href: '#install' })), current)).toBeNull();
  });
});

describe('NavigationProgress', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.history.replaceState(null, '', '/docs/main/guide');
    nav.pathname = '/docs/main/guide';
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('shows the bar after a taken-over link click and hides it once the route changes', () => {
    act(() => root.render(createElement(NavigationProgress)));
    const link = anchor({ href: '/docs/main/other' });
    link.addEventListener('click', (event) => event.preventDefault());
    document.body.append(link);

    act(() => link.click());
    expect(document.querySelector('[role="progressbar"]')).not.toBeNull();

    nav.pathname = '/docs/main/other';
    act(() => root.render(createElement(NavigationProgress)));
    expect(document.querySelector('[role="progressbar"]')).toBeNull();
    link.remove();
  });
});
