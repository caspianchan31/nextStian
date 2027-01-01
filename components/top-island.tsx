'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  autoUpdate,
  flip,
  FloatingFocusManager,
  FloatingPortal,
  offset,
  shift,
  useClick,
  useDismiss,
  useFloating,
  useInteractions,
  useListNavigation,
  useRole,
} from '@floating-ui/react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useTheme } from 'fumadocs-ui/provider/base';
import {
  Bell,
  ClipboardCheck,
  CloudSun,
  Image as ImageIcon,
  KeyRound,
  LockKeyhole,
  LogIn,
  LogOut,
  Moon,
  PanelLeft,
  Search,
  ShieldCheck,
  Sun,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { isAdminRole, type UserRole } from '@/lib/auth/types';
import { loginHref } from '@/lib/auth/return-to';
import { useCurrentPath } from '@/lib/client/current-path';
import { PASSWORD_PANEL_HREF } from '@/lib/client/password-change';
import { signOut, useSessionState, type SessionUser } from '@/lib/client/session';
import { DEFAULT_SPACE_SLUG, docReadingHref } from '@/lib/client/spaces';
import { useStats } from '@/lib/client/stats';
import { TEAM_HREF } from '@/lib/client/team-links';
import { SKY_THEME } from '@/lib/client/theme';
import { APPLE_SPRING } from './ui/liquid-primitives';
import { NotificationBell } from './collab/notification-bell';

function roleBadgeTone(role: UserRole): 'green' | 'amber' | undefined {
  if (role === 'owner') return 'green';
  if (role === 'admin') return 'amber';
  return undefined;
}

const MENU_ITEM_CLASS =
  'flex w-full items-center gap-2 rounded-[10px] px-2.5 py-2 text-[12.5px] font-medium text-[var(--lg-text-2)] outline-none transition-colors hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)] focus-visible:bg-[var(--lg-accent-soft)] focus-visible:text-[var(--lg-text)]';

export async function quickSignOut() {
  try {
    await signOut();
  } catch {
    toast.error('退出失败，你仍处于登录状态', { description: '请检查网络后重试。' });
  }
}

export function UserAccountMenu({
  user,
  onSignOut,
  inSidebar = false,
}: {
  user: SessionUser;
  onSignOut: () => Promise<void>;
  inSidebar?: boolean;
}) {
  const prefersReducedMotion = useReducedMotion();
  const { resolvedTheme, setTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const listRef = useRef<Array<HTMLElement | null>>([]);
  const sky = resolvedTheme === SKY_THEME;
  const canManageTeam = isAdminRole(user.role);
  const after = canManageTeam ? 1 : 0;

  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: 'bottom-end',
    whileElementsMounted: autoUpdate,
    middleware: [offset(8), flip({ padding: 8 }), shift({ padding: 8 })],
  });

  const click = useClick(context);
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: 'menu' });
  const listNavigation = useListNavigation(context, {
    listRef,
    activeIndex,
    onNavigate: setActiveIndex,
    loop: true,
  });
  const { getReferenceProps, getFloatingProps, getItemProps } = useInteractions([
    click,
    dismiss,
    role,
    listNavigation,
  ]);

  function itemProps(index: number, onClick: () => void) {
    return {
      role: 'menuitem',
      ...getItemProps({
        ref: (node: HTMLElement | null) => {
          listRef.current[index] = node;
        },
        onClick,
      }),
    };
  }

  const transition = prefersReducedMotion ? { duration: 0.01 } : APPLE_SPRING;

  return (
    <>
      <button
        ref={refs.setReference}
        type="button"
        aria-label={`账号菜单：${user.name}`}
        aria-expanded={open}
        aria-haspopup="menu"
        className={inSidebar ? 'sky-account' : 'lg-btn lg-btn-pill !h-8 max-w-[140px] !gap-1.5 !px-2.5 max-md:!w-8 max-md:!px-0 max-sm:!h-7 max-sm:!w-7'}
        {...getReferenceProps()}
      >
        <span
          className={
            inSidebar
              ? 'sky-avatar'
              : 'grid h-5 w-5 shrink-0 place-items-center rounded-full bg-[var(--lg-ink)] text-[10.5px] font-semibold text-[var(--lg-ink-fg)] max-sm:h-4 max-sm:w-4 max-sm:text-[9.5px]'
          }
        >
          {user.name.slice(0, 1).toUpperCase()}
        </span>
        <span className={inSidebar ? 'truncate' : 'truncate text-[12px] max-md:hidden'}>{user.name}</span>
      </button>

      <FloatingPortal>
        <AnimatePresence>
          {open && (
            <FloatingFocusManager context={context} modal={false}>
              <div
                ref={refs.setFloating}
                style={floatingStyles}
                className="z-[65] outline-none"
                {...getFloatingProps()}
              >
                <motion.div
                  initial={{ opacity: 0, y: -4, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: -3, scale: 0.98 }}
                  transition={transition}
                  className="lg-float w-[248px] !rounded-[16px] p-2.5"
                >
                  <div className="flex items-start gap-2.5 px-1.5 py-1">
                    <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full bg-[var(--lg-ink)] text-[12px] font-semibold text-[var(--lg-ink-fg)]">
                      {user.name.slice(0, 1).toUpperCase()}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13px] font-semibold text-[var(--lg-text)]">
                          {user.name}
                        </span>
                        <span
                          className="lg-chip !px-1.5 !py-0 !text-[10px] uppercase"
                          data-tone={roleBadgeTone(user.role)}
                        >
                          {user.role}
                        </span>
                      </div>
                      <div
                        className="lg-mono mt-0.5 truncate text-[11px] text-[var(--lg-text-3)]"
                        title={user.email}
                      >
                        {user.email}
                      </div>
                    </div>
                  </div>

                  <div className="my-2 border-t border-[var(--lg-hairline)]" />

                  <div className="flex flex-col gap-0.5">
                    <Link
                      href="/inbox"
                      {...itemProps(0, () => setOpen(false))}
                      className={MENU_ITEM_CLASS}
                    >
                      <Bell className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                      <span>通知</span>
                    </Link>

                    <Link
                      href="/reviews"
                      {...itemProps(1, () => setOpen(false))}
                      className={MENU_ITEM_CLASS}
                    >
                      <ClipboardCheck className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                      <span>评审</span>
                    </Link>

                    <Link
                      href="/keys"
                      {...itemProps(2, () => setOpen(false))}
                      className={MENU_ITEM_CLASS}
                    >
                      <KeyRound className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                      <span>API Key 与接入</span>
                    </Link>

                    {canManageTeam && (
                      <Link
                        href={TEAM_HREF}
                        {...itemProps(3, () => setOpen(false))}
                        className={MENU_ITEM_CLASS}
                      >
                        <Users className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                        <span>团队成员</span>
                      </Link>
                    )}

                    <Link
                      href="/account"
                      {...itemProps(3 + after, () => setOpen(false))}
                      className={MENU_ITEM_CLASS}
                    >
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                      <span>用户中心</span>
                    </Link>

                    <Link
                      href={PASSWORD_PANEL_HREF}
                      {...itemProps(4 + after, () => setOpen(false))}
                      className={MENU_ITEM_CLASS}
                    >
                      <LockKeyhole className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                      <span>修改密码</span>
                    </Link>

                    <button
                      type="button"
                      {...itemProps(5 + after, () => {
                        setOpen(false);
                        setTheme(sky ? 'light' : SKY_THEME);
                      })}
                      className={`${MENU_ITEM_CLASS} cursor-pointer`}
                    >
                      <CloudSun className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                      <span>{sky ? '切回默认外观' : '切换到晴空主题'}</span>
                    </button>

                    <button
                      type="button"
                      {...itemProps(6 + after, () => {
                        setOpen(false);
                        void onSignOut();
                      })}
                      className="flex w-full cursor-pointer items-center gap-2 rounded-[10px] px-2.5 py-2 text-[12.5px] font-medium text-[var(--lg-red)] outline-none transition-colors hover:bg-[var(--lg-red-soft)] focus-visible:bg-[var(--lg-red-soft)]"
                    >
                      <LogOut className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                      <span>退出登录</span>
                    </button>
                  </div>
                </motion.div>
              </div>
            </FloatingFocusManager>
          )}
        </AnimatePresence>
      </FloatingPortal>
    </>
  );
}

export function docSlug(pathname: string) {
  const match = /^\/(?:docs|edit)(\/.*)?$/.exec(pathname);
  return match?.[1] ?? '';
}

export function ThemeSwitch() {
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const dark = mounted && resolvedTheme === 'dark';
  const light = !dark && !(mounted && resolvedTheme === SKY_THEME);

  const toggle = (next: 'light' | 'dark') => {
    if (resolvedTheme === next) return;
    setTheme(next);
  };

  return (
    <div
      role="group"
      aria-label="切换浅色或深色外观"
      className="lg-theme-pill max-sm:!h-7 max-sm:!p-[2px]"
    >
      <button
        type="button"
        aria-label="浅色模式"
        aria-pressed={light}
        className="lg-theme-opt max-sm:!h-[22px] max-sm:!w-[22px]"
        data-active={light}
        onClick={() => toggle('light')}
      >
        {light && <motion.span layoutId="lg-theme-lens" className="lg-tab-lens" transition={APPLE_SPRING} />}
        <Sun className="relative z-10 h-3.5 w-3.5 max-sm:h-3 max-sm:w-3" strokeWidth={1.9} />
      </button>
      <button
        type="button"
        aria-label="深色模式"
        aria-pressed={dark}
        className="lg-theme-opt max-sm:!h-[22px] max-sm:!w-[22px]"
        data-active={dark}
        onClick={() => toggle('dark')}
      >
        {dark && <motion.span layoutId="lg-theme-lens" className="lg-tab-lens" transition={APPLE_SPRING} />}
        <Moon className="relative z-10 h-3.5 w-3.5 max-sm:h-3 max-sm:w-3" strokeWidth={1.9} />
      </button>
    </div>
  );
}

/** Integrated top bar living inside the top of the right workspace sheet (Design Masters 01–05 + Screen B). */
export function TopIsland({
  onToggleSidebar,
  onSearch,
  onToggleAssets,
  assetsOpen = false,
  sidebarCollapsed = false,
  initialUser,
  activeSpace = DEFAULT_SPACE_SLUG,
  activeSpaceName,
  knownSpaces,
}: {
  onToggleSidebar: () => void;
  onSearch: () => void;
  onToggleAssets?: () => void;
  assetsOpen?: boolean;
  sidebarCollapsed?: boolean;
  initialUser?: SessionUser | null;
  activeSpace?: string;
  activeSpaceName?: string;
  knownSpaces?: readonly string[];
}) {
  const pathname = usePathname();
  const currentPath = useCurrentPath();
  const [refract, setRefract] = useState(false);
  const session = useSessionState(initialUser);
  const activeUser = session ? session.user : (initialUser ?? null);
  /* SVG displacement in backdrop-filter only renders in Chromium. */
  useEffect(() => setRefract('userAgentData' in navigator), []);

  const encodedSpace = encodeURIComponent(activeSpace);
  const spaceSuffix = activeSpace === DEFAULT_SPACE_SLUG ? '' : `?space=${encodedSpace}`;
  const pending = useStats(activeSpace)?.pendingProposals ?? 0;

  const tabs = [
    { id: 'docs', label: '阅读', href: docReadingHref(pathname, activeSpace, knownSpaces), badge: 0 },
    ...(activeUser ? [{ id: 'proposals', label: '提案', href: `/proposals${spaceSuffix}`, badge: pending }] : []),
    { id: 'playground', label: '演练台', href: `/playground${spaceSuffix}`, badge: 0 },
  ];
  const section = pathname.split('/')[1] || 'docs';
  const active = section === 'edit' ? 'docs' : section;

  return (
    <header data-top-bar className="sticky top-0 z-20 rounded-t-[20px] border-b border-[var(--lg-hairline)] bg-[var(--lg-glass)] px-3 py-2 backdrop-blur-xl sm:px-5 sm:py-2.5">
      <svg aria-hidden width="0" height="0" className="pointer-events-none absolute">
        <filter id="lg-refraction" x="0%" y="0%" width="100%" height="100%" colorInterpolationFilters="sRGB">
          <feTurbulence type="fractalNoise" baseFrequency="0.008 0.025" numOctaves="1" seed="7" result="noise" />
          <feGaussianBlur in="noise" stdDeviation="2.2" result="map" />
          <feDisplacementMap in="SourceGraphic" in2="map" scale="8" xChannelSelector="R" yChannelSelector="G" />
        </filter>
      </svg>

      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Left: Sidebar toggle (+ mobile/collapsed brand identity + active space slug) */}
        <div className="flex min-w-0 items-center gap-1.5 sm:gap-2 xl:flex-1">
          <button
            type="button"
            onClick={onToggleSidebar}
            aria-label="切换目录侧栏"
            className={`inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--lg-text-2)] transition-colors hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)] max-sm:h-7 max-sm:w-7 ${
              sidebarCollapsed ? '' : 'lg:hidden'
            }`}
          >
            <PanelLeft className="h-4 w-4" strokeWidth={1.8} />
          </button>

          <Link
            href={`/docs/${encodedSpace}`}
            className={`flex items-center gap-1.5 sm:gap-2 ${sidebarCollapsed ? '' : 'lg:hidden'}`}
          >
            <span className="lg-orb !h-[18px] !w-[18px] sm:!h-5 sm:!w-5" />
            <span className="text-[13.5px] font-semibold tracking-[-0.02em] text-[var(--lg-text)] max-[420px]:hidden">
              NextStian
            </span>
            <span className="lg-status-dot !h-1.5 !w-1.5" />
          </Link>

          <span
            title={activeSpace}
            className={`max-w-[140px] truncate text-[12px] text-[var(--lg-text-3)] ${
              sidebarCollapsed ? 'hidden xl:inline' : 'hidden'
            }`}
          >
            {activeSpaceName || activeSpace}
          </span>
        </div>

        {/* Center: Apple iOS 26 Liquid Glass Segmented Lens Nav */}
        <nav
          className={`lg-tabs ${refract ? 'lg-refract' : ''} max-[860px]:order-3 max-[860px]:grid max-[860px]:w-full ${
            tabs.length === 3 ? 'max-[860px]:grid-cols-3' : 'max-[860px]:grid-cols-2'
          }`}
          aria-label="主视图"
        >
          {tabs.map(({ id, label, href, badge }) => {
            const isCurrent = active === id;
            return (
              <Link
                key={id}
                href={href}
                className="lg-tab !px-3 max-[860px]:!px-1 max-[860px]:py-1.5 max-[860px]:text-[11px] xl:!px-3.5"
                aria-current={isCurrent ? 'page' : undefined}
              >
                {isCurrent && (
                  <motion.span layoutId="lg-tab-lens" className="lg-tab-lens" transition={APPLE_SPRING} />
                )}
                <span className="relative z-10">{label}</span>
                {badge > 0 && (
                  <span
                    data-pending-badge
                    className="relative z-10 inline-grid h-4 min-w-4 place-items-center rounded-full bg-[var(--lg-amber-soft)] px-1 text-[10px] font-semibold tabular-nums text-[var(--lg-amber)]"
                  >
                    {badge > 99 ? '99+' : badge}
                    <span className="sr-only"> 条待审</span>
                  </span>
                )}
              </Link>
            );
          })}
        </nav>

        {/* Right: Search + Assets frosted pill + Account Popover + Sun/Moon switcher */}
        <div className="flex shrink-0 items-center justify-end gap-1 sm:gap-1.5 xl:flex-1">
          <button
            type="button"
            onClick={onSearch}
            aria-label="打开命令面板"
            className={`lg-btn lg-btn-pill lg-btn-icon max-sm:!h-7 max-sm:!w-7 ${sidebarCollapsed ? '' : 'lg:hidden'}`}
          >
            <Search className="h-3.5 w-3.5 text-[var(--lg-text-2)]" strokeWidth={1.9} />
          </button>

          {onToggleAssets && (
            <button
              type="button"
              onClick={onToggleAssets}
              title="附件库"
              aria-expanded={assetsOpen}
              className={`lg-btn lg-btn-pill !h-8 !px-3 max-md:!w-8 max-md:!px-0 max-sm:!h-7 max-sm:!w-7 ${
                assetsOpen ? '!border-transparent !bg-[var(--lg-ink)] !text-[var(--lg-ink-fg)]' : ''
              }`}
            >
              <ImageIcon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
              <span className="max-md:sr-only">附件库</span>
            </button>
          )}

          {activeUser && <NotificationBell />}

          {activeUser ? (
            <UserAccountMenu user={activeUser} onSignOut={quickSignOut} />
          ) : session?.needsSetup ? (
            <Link
              href="/setup"
              className="lg-btn lg-btn-pill !h-8 !px-3 max-sm:!h-7 max-sm:!w-7 max-sm:!px-0"
            >
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
              <span className="max-sm:hidden">初始化</span>
            </Link>
          ) : (
            <Link
              href={loginHref(currentPath)}
              className="lg-btn lg-btn-pill !h-8 !px-3 max-sm:!h-7 max-sm:!w-7 max-sm:!px-0"
            >
              <LogIn className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
              <span className="max-sm:hidden">登录</span>
            </Link>
          )}

          <ThemeSwitch />
        </div>
      </div>
    </header>
  );
}
