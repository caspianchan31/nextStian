'use client';

import Link from 'next/link';
import { Home, LogIn } from 'lucide-react';
import { loginHref } from '@/lib/auth/return-to';
import { useCurrentPath } from '@/lib/client/current-path';
import { useSessionState } from '@/lib/client/session';

/**
 * Visitors get a sign-in button on every missing page, so the button says nothing about whether the
 * address exists. After signing in they come back to the same address.
 */
export function NotFoundActions() {
  const session = useSessionState();
  const currentPath = useCurrentPath();
  const visitor = session !== null && !session.signedIn && !session.needsSetup;

  return (
    <>
      {visitor && (
        <p className="max-w-md text-[13px] leading-relaxed text-[var(--lg-text-2)]">
          如果这个页面需要登录才能查看，登录后会回到这里。
        </p>
      )}
      <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
        {visitor && (
          <Link className="lg-btn lg-btn-primary" href={loginHref(currentPath)}>
            <LogIn className="h-3.5 w-3.5" strokeWidth={2} />
            登录
          </Link>
        )}
        <Link className={visitor ? 'lg-btn' : 'lg-btn lg-btn-primary'} href="/docs">
          <Home className="h-3.5 w-3.5" strokeWidth={2} />
          回到文档首页
        </Link>
      </div>
    </>
  );
}
