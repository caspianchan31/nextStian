'use client';

import type { ReactNode } from 'react';
import { Lock, LogOut, ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { isAdminRole, type UserRole } from '@/lib/auth/types';
import { api } from '@/lib/client/api';
import { refreshSession, useSessionState } from '@/lib/client/session';
import { SetupOwnerForm, SignInForm } from './auth-forms';

function roleBadgeTone(role: UserRole): 'green' | 'amber' | undefined {
  if (role === 'owner') return 'green';
  if (role === 'admin') return 'amber';
  return undefined;
}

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

  async function handleSignOut() {
    await api('/api/admin/session', 'DELETE').catch(() => undefined);
    await refreshSession();
    toast.info('已退出登录会话');
  }

  if (!session) {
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
        <SetupOwnerForm setupTokenConfigured={session.setupTokenConfigured} />
      </div>
    );
  }

  if (!session.signedIn || !session.user) {
    return (
      <div className="flex min-h-[460px] flex-1 items-center justify-center p-6">
        <SignInForm oauthProviders={session.oauthProviders} />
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

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
      {/* Sheet bottom footer status bar */}
      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-[var(--lg-hairline)] px-5 py-3 sm:px-7">
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--lg-text-2)]">
          <span className="lg-status-dot !h-1.5 !w-1.5" />
          <span className="font-medium text-[var(--lg-text)]">{session.user.name}</span>
          <span className="lg-mono text-[11.5px] text-[var(--lg-text-3)]">{session.user.email}</span>
          <span className="lg-chip uppercase" data-tone={roleBadgeTone(session.user.role)}>
            {session.user.role}
          </span>
        </div>
        <button type="button" className="lg-btn lg-btn-sm" onClick={() => void handleSignOut()}>
          <LogOut className="h-3.5 w-3.5" />
          <span>退出登录</span>
        </button>
      </div>
    </div>
  );
}
