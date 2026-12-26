'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { motion } from 'motion/react';
import { useTheme } from 'fumadocs-ui/provider/base';
import { Image as ImageIcon, LogIn, LogOut, Moon, PanelLeft, Search, ShieldCheck, Sparkles, Sun } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/client/api';
import { refreshSession, useSessionState, type SessionUser } from '@/lib/client/session';
import { DEFAULT_SPACE_SLUG, extractDocSubpath } from '@/lib/client/spaces';
import { APPLE_SPRING, GlassTooltip } from './ui/liquid-primitives';

export function docSlug(pathname: string) {
  const match = /^\/(?:docs|edit)(\/.*)?$/.exec(pathname);
  return match?.[1] ?? '';
}

export function ThemeSwitch() {
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const dark = mounted && resolvedTheme === 'dark';

  const toggle = (next: 'light' | 'dark') => {
    if ((next === 'dark') === dark) return;
    setTheme(next);
    toast.success('外观已切换', {
      description: next === 'dark' ? '黑曜石深色 Liquid Glass' : '暖雪花浅色 Liquid Glass',
    });
  };

  return (
    <div role="group" aria-label="切换浅色或深色外观" className="lg-theme-pill">
      <button
        type="button"
        aria-label="浅色模式"
        aria-pressed={!dark}
        className="lg-theme-opt"
        data-active={!dark}
        onClick={() => toggle('light')}
      >
        {!dark && <motion.span layoutId="lg-theme-lens" className="lg-tab-lens" transition={APPLE_SPRING} />}
        <Sun className="relative z-10 h-3.5 w-3.5" strokeWidth={1.9} />
      </button>
      <button
        type="button"
        aria-label="深色模式"
        aria-pressed={dark}
        className="lg-theme-opt"
        data-active={dark}
        onClick={() => toggle('dark')}
      >
        {dark && <motion.span layoutId="lg-theme-lens" className="lg-tab-lens" transition={APPLE_SPRING} />}
        <Moon className="relative z-10 h-3.5 w-3.5" strokeWidth={1.9} />
      </button>
    </div>
  );
}

/** Integrated top bar living inside the top of the right workspace sheet (Design Masters 01–05 + Screen B). */
export function TopIsland({
  onToggleSidebar,
  onSearch,
  onAskAI,
  aiOpen = false,
  onToggleAssets,
  assetsOpen = false,
  sidebarCollapsed = false,
  initialUser,
  activeSpace = DEFAULT_SPACE_SLUG,
  knownSpaces,
}: {
  onToggleSidebar: () => void;
  onSearch: () => void;
  onAskAI: () => void;
  aiOpen?: boolean;
  onToggleAssets?: () => void;
  assetsOpen?: boolean;
  sidebarCollapsed?: boolean;
  initialUser?: SessionUser | null;
  activeSpace?: string;
  knownSpaces?: readonly string[];
}) {
  const pathname = usePathname();
  const subpath = extractDocSubpath(pathname, knownSpaces);
  const [refract, setRefract] = useState(false);
  const session = useSessionState(initialUser);
  const activeUser = session ? session.user : (initialUser ?? null);
  /* SVG displacement in backdrop-filter only renders in Chromium. */
  useEffect(() => setRefract('userAgentData' in navigator), []);

  const encodedSpace = encodeURIComponent(activeSpace);
  const spaceSuffix = activeSpace === DEFAULT_SPACE_SLUG ? '' : `?space=${encodedSpace}`;

  const tabs = [
    { id: 'docs', label: '文档阅读', shortLabel: '文档', href: `/docs/${encodedSpace}${subpath}` },
    { id: 'edit', label: '在线编辑', shortLabel: '编辑', href: `/edit/${encodedSpace}${subpath}` },
    { id: 'proposals', label: '提案审批', shortLabel: '提案', href: `/proposals${spaceSuffix}` },
    { id: 'playground', label: 'MCP 演练台', shortLabel: '演练台', href: `/playground${spaceSuffix}` },
    { id: 'spaces', label: '空间设置', shortLabel: '空间', href: `/spaces/${encodedSpace}` },
    { id: 'keys', label: 'API Key', shortLabel: 'Keys', href: `/keys${spaceSuffix}` },
  ];
  const active = pathname.split('/')[1] || 'docs';

  async function handleQuickSignOut() {
    await api('/api/admin/session', 'DELETE').catch(() => undefined);
    await refreshSession();
    toast.info('已退出登录');
  }

  return (
    <header className="sticky top-0 z-20 rounded-t-[20px] border-b border-[var(--lg-hairline)] bg-[var(--lg-glass)] px-3.5 py-2.5 backdrop-blur-xl sm:px-5">
      <svg aria-hidden width="0" height="0" className="pointer-events-none absolute">
        <filter id="lg-refraction" x="0%" y="0%" width="100%" height="100%" colorInterpolationFilters="sRGB">
          <feTurbulence type="fractalNoise" baseFrequency="0.008 0.025" numOctaves="1" seed="7" result="noise" />
          <feGaussianBlur in="noise" stdDeviation="2.2" result="map" />
          <feDisplacementMap in="SourceGraphic" in2="map" scale="8" xChannelSelector="R" yChannelSelector="G" />
        </filter>
      </svg>

      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Left: Sidebar toggle (+ mobile brand identity + active space slug) */}
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onToggleSidebar}
            aria-label="切换目录侧栏"
            className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--lg-text-2)] transition-colors hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)]"
          >
            <PanelLeft className="h-4 w-4" strokeWidth={1.8} />
          </button>

          <Link
            href={`/docs/${encodedSpace}`}
            className={`flex items-center gap-2 ${sidebarCollapsed ? '' : 'lg:hidden'}`}
          >
            <span className="lg-orb !h-5 !w-5" />
            <span className="text-[13.5px] font-semibold tracking-[-0.02em] text-[var(--lg-text)]">
              NextStian
            </span>
            <span className="lg-status-dot !h-1.5 !w-1.5" />
          </Link>

          <span
            className={`lg-mono hidden max-w-[140px] truncate text-[12px] text-[var(--lg-text-3)] ${
              sidebarCollapsed ? '' : 'xl:inline'
            }`}
          >
            {activeSpace}
          </span>
        </div>

        {/* Center: Apple iOS 26 Liquid Glass Segmented Lens Nav */}
        <nav
          className={`lg-tabs ${refract ? 'lg-refract' : ''} max-[860px]:order-3 max-[860px]:grid max-[860px]:w-full max-[860px]:grid-cols-6`}
          aria-label="主视图"
        >
          {tabs.map(({ id, label, shortLabel, href }) => {
            const isCurrent = active === id;
            return (
              <Link
                key={id}
                href={href}
                className="lg-tab !px-2.5 max-[860px]:!px-1 max-[860px]:py-1.5 max-[860px]:text-[11px] xl:!px-3"
                aria-current={isCurrent ? 'page' : undefined}
              >
                {isCurrent && (
                  <motion.span layoutId="lg-tab-lens" className="lg-tab-lens" transition={APPLE_SPRING} />
                )}
                <span className="relative z-10 max-sm:hidden">{label}</span>
                <span className="relative z-10 sm:hidden">{shortLabel}</span>
              </Link>
            );
          })}
        </nav>

        {/* Right: Assets frosted pill + Ask AI frosted pill + Session Pill + Sun/Moon switcher */}
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={onSearch}
            aria-label="打开命令面板"
            className="lg-btn lg-btn-pill lg-btn-icon lg:hidden"
          >
            <Search className="h-3.5 w-3.5 text-[var(--lg-text-2)]" strokeWidth={1.9} />
          </button>

          {onToggleAssets && (
            <button
              type="button"
              onClick={onToggleAssets}
              aria-label="打开空间附件与图片库"
              aria-expanded={assetsOpen}
              className={`lg-btn lg-btn-pill !h-8 !px-3 max-md:!w-8 max-md:!px-0 ${
                assetsOpen ? '!border-transparent !bg-[var(--lg-ink)] !text-[var(--lg-ink-fg)]' : ''
              }`}
            >
              <ImageIcon className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
              <span className="max-md:hidden">附件库</span>
            </button>
          )}

          <button
            type="button"
            onClick={onAskAI}
            aria-label="打开 Ask AI 检索抽屉"
            aria-expanded={aiOpen}
            className={`lg-btn lg-btn-pill !h-8 !px-3 max-sm:!w-8 max-sm:!px-0 ${
              aiOpen ? '!border-transparent !bg-[var(--lg-ink)] !text-[var(--lg-ink-fg)]' : ''
            }`}
          >
            <Sparkles className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
            <span className="max-sm:hidden">Ask AI</span>
          </button>

          {activeUser ? (
            <div className="inline-flex items-center gap-1">
              <GlassTooltip label={`${activeUser.name} (${activeUser.role.toUpperCase()}) · ${activeUser.email}`}>
                <Link
                  href="/keys"
                  className="lg-btn lg-btn-pill !h-8 max-w-[140px] !gap-1.5 !px-2.5 max-md:!px-2"
                >
                  <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-[var(--lg-ink)] text-[10.5px] font-semibold text-[var(--lg-ink-fg)]">
                    {activeUser.name.slice(0, 1).toUpperCase()}
                  </span>
                  <span className="truncate text-[12px] max-md:hidden">{activeUser.name}</span>
                </Link>
              </GlassTooltip>
              <GlassTooltip label="退出登录">
                <button
                  type="button"
                  aria-label="退出登录"
                  onClick={() => void handleQuickSignOut()}
                  className="lg-btn lg-btn-pill lg-btn-icon !h-8 !w-8 text-[var(--lg-text-2)] hover:text-[var(--lg-text)]"
                >
                  <LogOut className="h-3.5 w-3.5" strokeWidth={1.9} />
                </button>
              </GlassTooltip>
            </div>
          ) : session?.needsSetup ? (
            <Link href="/setup" className="lg-btn lg-btn-pill !h-8 !px-3 max-sm:!w-8 max-sm:!px-0">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
              <span className="max-sm:hidden">初始化</span>
            </Link>
          ) : (
            <Link href="/login" className="lg-btn lg-btn-pill !h-8 !px-3 max-sm:!w-8 max-sm:!px-0">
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
