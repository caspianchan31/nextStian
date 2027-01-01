'use client';

import type { ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { Lock, LogOut, ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { isAdminRole } from '@/lib/auth/types';
import { safeReturnPath } from '@/lib/auth/return-to';
import { useCurrentPath } from '@/lib/client/current-path';
import { refreshSession, signOut, useSessionLoadFailed, useSessionState } from '@/lib/client/session';
import { SetupOwnerForm, SignInForm } from './auth-forms';
import { LoadError } from './load-error';

/**
 * Protects interactive workspace views using Better Auth sessions.
 * - Shows token-guarded initial Owner setup when no users exist yet.
 * - Shows email/password + optional OAuth sign-in when unauthenticated.
 * - Optionally enforces admin/owner role via `requireAdmin`.
 * API routes enforce identity and permissions independently on the server.
 */
export function AdminGate({
  children,
  requireAdmin = false,
}: {
  children: ReactNode;
  requireAdmin?: boolean;
}) {
  const session = useSessionState();
  const sessionFailed = useSessionLoadFailed();
  const router = useRouter();
  /* Single sign-on leaves the page, so it is told to come back here. */
  const currentPath = useCurrentPath();
  /* The page around this gate was rendered for a visitor and has to be asked for again. */
  const reloadPage = () => router.refresh();

  async function handleSignOut() {
    try {
      await signOut();
    } catch {
      toast.error('退出失败，你仍处于登录状态', { description: '请检查网络后重试。' });
    }
  }

  if (!session) {
    if (sessionFailed) {
      return (
        <LoadError
          title="没能读取账号状态"
          message="请检查网络后重试。"
          onRetry={() => void refreshSession()}
        />
      );
    }
    return (
      <div className="flex flex-1 items-center justify-center p-12">
        <div className="flex items-center gap-2 rounded-xl border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-4 py-3 text-[13px] text-[var(--lg-text-2)]">
          <Lock className="h-4 w-4 animate-pulse text-[var(--lg-text-3)]" />
          正在检查账号会话状态…
        </div>
      </div>
    );
  }

  if (session.needsSetup) {
    return (
      <div className="flex min-h-[480px] flex-1 items-center justify-center p-6">
        <SetupOwnerForm setupTokenConfigured={session.setupTokenConfigured} onSuccess={reloadPage} />
      </div>
    );
  }

  if (!session.signedIn || !session.user) {
    return (
      <div className="flex min-h-[460px] flex-1 items-center justify-center p-6">
        <SignInForm
          oauthProviders={session.oauthProviders}
          callbackURL={safeReturnPath(currentPath) ?? '/keys'}
          onSuccess={reloadPage}
        />
      </div>
    );
  }

  if (requireAdmin && !isAdminRole(session.user.role)) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <div className="lg-float flex max-w-[420px] flex-col items-center gap-3.5 p-7 text-center">
          <span className="grid h-11 w-11 place-items-center rounded-2xl bg-[var(--lg-amber-soft)] text-[var(--lg-amber)]">
            <ShieldAlert className="h-5 w-5" strokeWidth={1.8} />
          </span>
          <div>
            <h2 className="text-[16px] font-semibold text-[var(--lg-text)]">需要管理员权限</h2>
            <p className="mt-1 text-[13px] leading-relaxed text-[var(--lg-text-2)]">
              当前账号 <span className="font-medium text-[var(--lg-text)]">{session.user.email}</span> 为{' '}
              <code className="lg-mono">member</code> 角色，无权访问此管理区域。
            </p>
          </div>
          <button type="button" className="lg-btn lg-btn-sm" onClick={() => void handleSignOut()}>
            <LogOut className="h-3.5 w-3.5" />
            <span>切换账号</span>
          </button>
        </div>
      </div>
    );
  }

  return <div className="flex min-w-0 flex-1 flex-col">{children}</div>;
}
