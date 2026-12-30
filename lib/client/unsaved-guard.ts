import { useEffect } from 'react';

export interface LinkClick {
  button: number;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/** True when a click would navigate this tab to another same-origin page. */
export function leavesPage(
  click: LinkClick,
  link: { href: string; target: string; download: boolean },
  current: string,
): boolean {
  if (click.button !== 0 || click.metaKey || click.ctrlKey || click.shiftKey || click.altKey) return false;
  if (link.download || (link.target && link.target !== '_self')) return false;
  const from = new URL(current);
  const to = new URL(link.href, from);
  return to.origin === from.origin && (to.pathname !== from.pathname || to.search !== from.search);
}

/**
 * The App Router has no navigation blocker, so link clicks are intercepted in the
 * capture phase, before next/link sees them. Other-origin and reload navigations
 * are left to `beforeunload`.
 */
export function useUnsavedGuard(active: boolean, message: string) {
  useEffect(() => {
    if (!active) return;
    let confirmed = false;
    const warn = (event: BeforeUnloadEvent) => {
      if (!confirmed) event.preventDefault();
    };
    const intercept = (event: MouseEvent) => {
      const anchor = (event.target as Element | null)?.closest?.('a[href]');
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const link = { href: anchor.href, target: anchor.target, download: anchor.hasAttribute('download') };
      if (!leavesPage(event, link, window.location.href)) return;
      if (window.confirm(message)) {
        confirmed = true;
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('beforeunload', warn);
    window.addEventListener('click', intercept, true);
    return () => {
      window.removeEventListener('beforeunload', warn);
      window.removeEventListener('click', intercept, true);
    };
  }, [active, message]);
}
