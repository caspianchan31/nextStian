'use client';

import { useEffect, useState } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';

const GIVE_UP_MS = 15_000;

/** The in-app URL a click is about to open, or null when Next.js is not taking it over. */
export function pendingNavigationTarget(event: MouseEvent, current: Location | URL): string | null {
  // Link calls preventDefault once it takes over a click, after its own onClick had a say.
  if (!event.defaultPrevented || event.button !== 0) return null;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const anchor = event.target instanceof Element ? event.target.closest('a[href]') : null;
  if (!anchor || anchor.hasAttribute('download')) return null;
  const target = anchor.getAttribute('target');
  if (target && target !== '_self') return null;
  const url = new URL(anchor.getAttribute('href') ?? '', current.href);
  if (url.origin !== current.origin) return null;
  if (url.pathname === current.pathname && url.search === current.search) return null;
  return url.href;
}

/**
 * A thin bar along the top while a link opens another page. A route-level loading.tsx would start
 * streaming before a missing page can answer 404, so the signal comes from the click instead.
 */
export function NavigationProgress() {
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const [pending, setPending] = useState(false);

  useEffect(() => {
    // On window, so React's own click handling on the document has already run.
    const onClick = (event: MouseEvent) => {
      if (pendingNavigationTarget(event, window.location)) setPending(true);
    };
    const stop = () => setPending(false);
    window.addEventListener('click', onClick);
    window.addEventListener('popstate', stop);
    return () => {
      window.removeEventListener('click', onClick);
      window.removeEventListener('popstate', stop);
    };
  }, []);

  useEffect(() => setPending(false), [pathname, search]);

  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => setPending(false), GIVE_UP_MS);
    return () => window.clearTimeout(timer);
  }, [pending]);

  return pending ? <div role="progressbar" aria-label="正在打开页面" className="ns-nav-progress" /> : null;
}
