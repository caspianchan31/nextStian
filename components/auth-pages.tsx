'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CheckCircle2, Lock } from 'lucide-react';
import { DEFAULT_RETURN_PATH, loginHref, returnPathFromSearch } from '@/lib/auth/return-to';
import { refreshSession, useSessionLoadFailed, useSessionState } from '@/lib/client/session';
import { AcceptInviteForm, AuthPageShell, SetupOwnerForm, SignInForm } from './auth-forms';
import { LoadError } from './load-error';

const sessionError = (
  <LoadError title="没能读取账号状态" message="请检查网络后重试。" onRetry={() => void refreshSession()} />
);

export function LoginPageView() {
  const router = useRouter();
  const session = useSessionState();
  const sessionFailed = useSessionLoadFailed();
  const [callbackURL, setCallbackURL] = useState(DEFAULT_RETURN_PATH);

  useEffect(() => {
    const raw = new URLSearchParams(window.location.search).get('oauth_return');
    if (!raw) {
      const returnTo = returnPathFromSearch(window.location.search);
      if (returnTo) setCallbackURL(returnTo);
      return;
    }
    try {
      const target = new URL(raw, window.location.origin);
      if (target.origin === window.location.origin && (target.pathname === '/api/oauth/authorize' || target.pathname === '/device')) {
        setCallbackURL(target.toString());
      }
    } catch {
      // Keep the normal console destination for malformed or cross-origin return URLs.
    }
  }, []);

  useEffect(() => {
    if (session?.needsSetup) {
      router.replace('/setup');
    } else if (session?.signedIn) {
      router.replace(callbackURL);
    }
  }, [callbackURL, router, session?.needsSetup, session?.signedIn]);

  return (
    <AuthPageShell>
      {!session && sessionFailed ? (
        sessionError
      ) : !session ? (
        <div className="lg-float flex w-full max-w-[400px] items-center justify-center gap-2.5 p-8 text-[13px] text-[var(--lg-text-2)]">
          <Lock className="h-4 w-4 animate-pulse text-[var(--lg-text-3)]" />
          <span>正在加载认证状态…</span>
        </div>
      ) : session.needsSetup ? (
        <SetupOwnerForm
          setupTokenConfigured={session.setupTokenConfigured}
          onSuccess={() => router.replace('/keys')}
        />
      ) : (
        <SignInForm
          oauthProviders={session.oauthProviders}
          callbackURL={callbackURL}
          onSuccess={() => router.replace(callbackURL)}
        />
      )}
    </AuthPageShell>
  );
}

export function SetupPageView() {
  const router = useRouter();
  const session = useSessionState();
  const sessionFailed = useSessionLoadFailed();

  return (
    <AuthPageShell>
      {!session && sessionFailed ? (
        sessionError
      ) : !session ? (
        <div className="lg-float flex w-full max-w-[420px] items-center justify-center gap-2.5 p-8 text-[13px] text-[var(--lg-text-2)]">
          <Lock className="h-4 w-4 animate-pulse text-[var(--lg-text-3)]" />
          <span>正在检查初始化状态…</span>
        </div>
      ) : !session.needsSetup ? (
        <div className="lg-float flex w-full max-w-[420px] flex-col items-center gap-4 p-7 text-center">
          <span className="grid h-11 w-11 place-items-center rounded-2xl bg-[var(--lg-green-soft)] text-[var(--lg-green)]">
            <CheckCircle2 className="h-5 w-5" />
          </span>
          <div>
            <h2 className="text-[17px] font-bold tracking-[-0.025em] text-[var(--lg-text)]">
              站点已完成初始化
            </h2>
            <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--lg-text-2)]">
              首个 Owner 管理员已存在，首次初始化入口已永久锁定。
            </p>
          </div>
          <div className="flex w-full gap-2">
            <Link href="/docs" className="lg-btn lg-btn-sm flex-1">
              浏览文档
            </Link>
            <Link
              href={session.signedIn ? '/keys' : '/login'}
              className="lg-btn lg-btn-sm lg-btn-ink flex-1"
            >
              {session.signedIn ? '进入控制台' : '前往登录'}
            </Link>
          </div>
        </div>
      ) : (
        <SetupOwnerForm
          setupTokenConfigured={session.setupTokenConfigured}
          onSuccess={() => router.replace('/keys')}
        />
      )}
    </AuthPageShell>
  );
}

export function InvitePageView({ token }: { token: string }) {
  const router = useRouter();
  const [returnTo, setReturnTo] = useState<string | null>(null);

  useEffect(() => {
    setReturnTo(returnPathFromSearch(window.location.search));
  }, []);
  const next = returnTo ?? DEFAULT_RETURN_PATH;

  return (
    <AuthPageShell>
      <AcceptInviteForm
        token={token}
        nextHref={next}
        loginHref={loginHref(returnTo)}
        onSuccess={() => {
          setTimeout(() => router.replace(next), 600);
        }}
      />
    </AuthPageShell>
  );
}
