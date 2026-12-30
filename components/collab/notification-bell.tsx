'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Bell } from 'lucide-react';
import { fetchInbox, subscribeUnread } from '@/lib/client/collab';

const POLL_MS = 60_000;

/** Unread badge. Polls once a minute and only while the tab is visible. */
export function NotificationBell() {
  const pathname = usePathname();
  const [unread, setUnread] = useState(0);

  useEffect(() => subscribeUnread(setUnread), []);

  useEffect(() => {
    let last = 0;
    const poll = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < 10_000) return;
      last = Date.now();
      void fetchInbox().catch(() => undefined);
    };
    poll();
    const timer = window.setInterval(poll, POLL_MS);
    document.addEventListener('visibilitychange', poll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, []);

  return (
    <Link
      href="/inbox"
      aria-label={unread > 0 ? `通知，${unread} 条未读` : '通知'}
      aria-current={pathname === '/inbox' ? 'page' : undefined}
      className="lg-btn lg-btn-pill lg-btn-icon relative max-sm:!h-7 max-sm:!w-7"
    >
      <Bell className="h-3.5 w-3.5 text-[var(--lg-text-2)]" strokeWidth={1.9} />
      {unread > 0 && (
        <span
          aria-hidden
          className="absolute -end-1 -top-1 grid h-4 min-w-4 place-items-center rounded-full bg-[var(--lg-red)] px-1 text-[10px] font-semibold leading-none text-white"
        >
          {unread > 99 ? '99+' : unread}
        </span>
      )}
    </Link>
  );
}
