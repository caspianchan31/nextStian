'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useTheme } from 'fumadocs-ui/provider/base';
import {
  ArrowLeft,
  ClipboardCheck,
  FileDiff,
  LogIn,
  PanelLeft,
  Plug,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { quickSignOut, UserAccountMenu } from '@/components/top-island';
import { useSearchShortcutLabel } from '@/components/command-palette';
import { loginHref } from '@/lib/auth/return-to';
import { useCurrentPath } from '@/lib/client/current-path';
import type { SessionUser } from '@/lib/client/session';
import { DEFAULT_SPACE_SLUG } from '@/lib/client/spaces';
import { useStats } from '@/lib/client/stats';
import { SKY_THEME } from '@/lib/client/theme';

export const SkyShellContext = createContext<{ user: SessionUser | null; needsSetup: boolean } | null>(null);

/** `initial` is the server's cookie answer, so the first paint already has the right chrome. */
export function useIsSky(initial = false) {
  const { resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted ? resolvedTheme === SKY_THEME : initial;
}

/* Keys live in the account menu, but the keys page keeps this sidebar. */
const AI_SECTIONS = [
  { id: 'proposals', label: '待审改动', Icon: FileDiff, signedIn: true },
  { id: 'playground', label: '连接测试', Icon: Plug, signedIn: false },
] as const;

export const isAiSection = (pathname: string) =>
  ['proposals', 'keys', 'playground'].includes(pathname.split('/')[1]);

export const spaceQuery = (space: string) =>
  space === DEFAULT_SPACE_SLUG ? '' : `?space=${encodeURIComponent(space)}`;

function Brand({ space, onClose, isMobile }: { space: string; onClose: () => void; isMobile: boolean }) {
  return (
    <div className="mb-2.5 flex items-center justify-between gap-2 px-2 pt-1">
      <Link href={`/docs/${encodeURIComponent(space)}`} onClick={isMobile ? onClose : undefined} className="flex items-center gap-2">
        <span aria-hidden className="sky-mark" />
        <span className="text-[15px] font-semibold text-[var(--lg-text)]">NextStian</span>
      </Link>
      <button type="button" onClick={onClose} aria-label={isMobile ? '关闭导航抽屉' : '折叠左侧栏'} className="sky-icon-btn">
        {isMobile ? <X className="h-4 w-4" /> : <PanelLeft className="h-4 w-4" strokeWidth={1.7} />}
      </button>
    </div>
  );
}

function PendingBadge({ space }: { space: string }) {
  const pending = useStats(space)?.pendingProposals ?? 0;
  if (pending === 0) return null;
  return (
    <span className="sky-badge" aria-label={`${pending} 条待审`}>
      {pending > 99 ? '99+' : pending}
    </span>
  );
}

export function SkySidebarHeader({
  space,
  canWrite,
  isMobile,
  onClose,
  onSearch,
  onQuickCreate,
}: {
  space: string;
  canWrite: boolean;
  isMobile: boolean;
  onClose: () => void;
  onSearch: () => void;
  onQuickCreate: () => void;
}) {
  const pathname = usePathname();
  const signedIn = Boolean(useContext(SkyShellContext)?.user);
  const shortcut = useSearchShortcutLabel();
  const done = isMobile ? onClose : undefined;
  return (
    <>
      <Brand space={space} onClose={onClose} isMobile={isMobile} />
      <nav aria-label="常用入口" className="flex shrink-0 flex-col gap-0.5">
        {canWrite && (
          <button
            type="button"
            className="sky-new"
            onClick={() => {
              done?.();
              onQuickCreate();
            }}
          >
            <Plus className="h-4 w-4" strokeWidth={1.7} />
            新建页面
          </button>
        )}
        <button
          type="button"
          className="sky-nav"
          onClick={() => {
            done?.();
            onSearch();
          }}
        >
          <Search className="h-4 w-4" strokeWidth={1.7} />
          搜索
          {shortcut && !isMobile && <span className="ms-auto text-[12px] text-[var(--lg-text-3)]">{shortcut}</span>}
        </button>
        <Link href={`/${signedIn ? 'proposals' : 'playground'}${spaceQuery(space)}`} onClick={done} className="sky-nav">
          <Sparkles className="h-4 w-4" strokeWidth={1.7} />
          AI 管理
          {signedIn && <PendingBadge space={space} />}
        </Link>
        {signedIn && (
          <Link href="/reviews" onClick={done} className="sky-nav" aria-current={pathname === '/reviews' ? 'page' : undefined}>
            <ClipboardCheck className="h-4 w-4" strokeWidth={1.7} />
            评审
          </Link>
        )}
      </nav>
    </>
  );
}

export function SkySidebarFooter({
  user,
  needsSetup,
  isMobile,
  onClose,
}: {
  user: SessionUser | null;
  needsSetup: boolean;
  isMobile: boolean;
  onClose: () => void;
}) {
  const { setTheme } = useTheme();
  const currentPath = useCurrentPath();
  const done = isMobile ? onClose : undefined;
  return (
    <div data-sky="footer" className="mt-2 flex shrink-0 items-center gap-1">
      {user ? (
        <UserAccountMenu user={user} onSignOut={quickSignOut} inSidebar />
      ) : (
        <>
          <Link href={needsSetup ? '/setup' : loginHref(currentPath)} className="sky-nav" onClick={done}>
            {needsSetup ? <ShieldCheck className="h-4 w-4" /> : <LogIn className="h-4 w-4" />}
            {needsSetup ? '初始化' : '登录'}
          </Link>
          <button type="button" className="sky-nav" onClick={() => setTheme('light')}>
            默认外观
          </button>
        </>
      )}
    </div>
  );
}

export function SkyAiSidebar({
  space,
  isMobile,
  onClose,
  user,
  needsSetup,
  switcher,
}: {
  space: string;
  isMobile: boolean;
  onClose: () => void;
  user: SessionUser | null;
  needsSetup: boolean;
  switcher: ReactNode;
}) {
  const pathname = usePathname();
  const active = pathname.split('/')[1];
  const done = isMobile ? onClose : undefined;
  return (
    <div data-sky="sidebar" className="flex h-full flex-col overflow-y-auto">
      <Brand space={space} onClose={onClose} isMobile={isMobile} />
      <nav aria-label="AI 管理" className="flex flex-col gap-0.5">
        <Link href={`/docs/${encodeURIComponent(space)}`} onClick={done} className="sky-nav">
          <ArrowLeft className="h-4 w-4" strokeWidth={1.7} />
          返回文档
        </Link>
        <div className="px-2.5 pt-5 pb-1 text-[12px] font-medium text-[var(--lg-text-3)]">AI 管理</div>
        {AI_SECTIONS.filter((section) => user || !section.signedIn).map(({ id, label, Icon }) => (
          <Link
            key={id}
            href={`/${id}${spaceQuery(space)}`}
            onClick={done}
            className="sky-nav"
            aria-current={active === id ? 'page' : undefined}
          >
            <Icon className="h-4 w-4" strokeWidth={1.7} />
            {label}
            {id === 'proposals' && <PendingBadge space={space} />}
          </Link>
        ))}
      </nav>
      <div data-sky="space">{switcher}</div>
      <div className="mt-auto pt-3">
        <SkySidebarFooter user={user} needsSetup={needsSetup} isMobile={isMobile} onClose={onClose} />
      </div>
    </div>
  );
}
