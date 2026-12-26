'use client';

import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { AnimatePresence, motion } from 'motion/react';
import { ChevronDown, FileText, PanelLeft, Search, X } from 'lucide-react';
import type { SessionUser } from '@/lib/client/session';
import { LiveSync } from './live-sync';
import { useShell } from './providers';
import { SidebarMetrics } from './sidebar-metrics';
import { TopIsland } from './top-island';
import { APPLE_SPRING, GlassTooltip } from './ui/liquid-primitives';

export type NavNode =
  | { type: 'page'; name: string; url: string }
  | { type: 'folder'; name: string; indexUrl?: string; children: NavNode[] };

function SidebarTree({
  nodes,
  pathname,
  onNavigate,
  depth = 0,
}: {
  nodes: NavNode[];
  pathname: string;
  onNavigate?: () => void;
  depth?: number;
}) {
  const [openFolders, setOpenFolders] = useState<Record<string, boolean>>({});

  return (
    <ul className={`flex flex-col gap-0.5 ${depth > 0 ? 'ms-3 border-l border-[var(--lg-hairline)] ps-2.5' : ''}`}>
      {nodes.map((node) => {
        if (node.type === 'page') {
          const active = pathname === node.url || pathname === `/edit${node.url.replace(/^\/docs/, '')}`;
          return (
            <li key={node.url}>
              <Link
                href={node.url}
                data-active={active ? 'true' : 'false'}
                onClick={onNavigate}
                className="lg-nav-item"
              >
                {depth === 0 && (
                  <FileText
                    className={`h-3.5 w-3.5 shrink-0 ${active ? 'text-[var(--lg-text)]' : 'text-[var(--lg-text-3)]'}`}
                    strokeWidth={1.8}
                  />
                )}
                <span className="truncate">{node.name}</span>
              </Link>
            </li>
          );
        }

        const isOpen = openFolders[node.name] ?? true;
        return (
          <li key={node.name} className="mt-2.5 first:mt-0">
            <button
              type="button"
              onClick={() => setOpenFolders((prev) => ({ ...prev, [node.name]: !isOpen }))}
              className="flex w-full cursor-pointer items-center justify-between rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium text-[var(--lg-text)] transition-colors hover:bg-[var(--lg-accent-soft)]"
            >
              <span className="truncate">{node.name}</span>
              <ChevronDown
                className={`h-3.5 w-3.5 shrink-0 text-[var(--lg-text-3)] transition-transform duration-200 ${
                  isOpen ? '' : '-rotate-90'
                }`}
                strokeWidth={1.8}
              />
            </button>
            {isOpen && (
              <div className="mt-0.5">
                <SidebarTree nodes={node.children} pathname={pathname} onNavigate={onNavigate} depth={depth + 1} />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function SidebarBody({
  tree,
  pathname,
  onSearch,
  onClose,
  isMobile = false,
}: {
  tree: NavNode[];
  pathname: string;
  onSearch: () => void;
  onClose: () => void;
  isMobile?: boolean;
}) {
  return (
    <div className="flex h-full flex-col px-3.5 pb-3.5 pt-4">
      {/* Brand Row: Frosted Glass Orb + NextStian + Green Dot + Collapse */}
      <div className="mb-3.5 flex items-center justify-between gap-2 px-1">
        <Link href="/docs" onClick={isMobile ? onClose : undefined} className="flex items-center gap-2.5">
          <span className="lg-orb" />
          <span className="text-[15px] font-semibold tracking-[-0.024em] text-[var(--lg-text)]">
            NextStian
          </span>
          <GlassTooltip label="MCP 服务在线">
            <span className="lg-status-dot" aria-label="服务在线" />
          </GlassTooltip>
        </Link>

        <button
          type="button"
          onClick={onClose}
          aria-label={isMobile ? '关闭导航抽屉' : '折叠左侧栏'}
          className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-[var(--lg-text-3)] transition-colors hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)]"
        >
          {isMobile ? <X className="h-4 w-4" strokeWidth={1.9} /> : <PanelLeft className="h-4 w-4" strokeWidth={1.8} />}
        </button>
      </div>

      {/* Embedded Search Capsule (Masters 01–05) */}
      <button
        type="button"
        onClick={() => {
          if (isMobile) onClose();
          onSearch();
        }}
        className="mb-5 flex w-full cursor-pointer items-center justify-between gap-2 rounded-[11px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-3 py-2 text-[12.5px] text-[var(--lg-text-3)] shadow-[var(--lg-shadow-xs)] transition-colors hover:border-[var(--lg-border-strong)] hover:text-[var(--lg-text-2)]"
      >
        <span className="inline-flex items-center gap-2">
          <Search className="h-3.5 w-3.5" strokeWidth={1.9} />
          <span>搜索文档</span>
        </span>
        <span className="lg-kbd">⌘K</span>
      </button>

      {/* Quiet Directory Tree */}
      <div className="min-h-0 flex-1 overflow-y-auto pe-0.5">
        <div className="lg-mono mb-2 px-2.5 text-[11.5px] font-medium text-[var(--lg-text-3)]">
          content/docs
        </div>
        <SidebarTree
          nodes={tree}
          pathname={pathname}
          onNavigate={isMobile ? onClose : undefined}
        />
      </div>

      {/* Bottom 2x2 Bento Telemetry Card */}
      <div className="mt-3 pt-1">
        <SidebarMetrics />
      </div>
    </div>
  );
}

/** Two-Zone Fumadocs Architectural Shell: borderless warm-snow/obsidian sidebar + unified workspace sheet. */
export function AppShell({
  tree,
  rendered,
  initialUser,
  children,
}: {
  tree: NavNode[];
  rendered: string;
  initialUser?: SessionUser | null;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const { openSearch, toggleAI, aiOpen } = useShell();
  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);

  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  function handleToggleSidebar() {
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      setMobileOpen((v) => !v);
    } else {
      setCollapsed((v) => !v);
    }
  }

  return (
    <div className="flex min-h-dvh w-full bg-[var(--lg-canvas)]">
      <LiveSync rendered={rendered} />

      {/* Left Zone: Borderless Architectural Sidebar directly on #F5F5F4 / #090A0D canvas */}
      <aside
        aria-label="文档目录"
        className={`hidden shrink-0 transition-[width,opacity] duration-200 lg:block ${
          collapsed ? 'w-0 overflow-hidden opacity-0' : 'w-[252px] opacity-100'
        }`}
      >
        <div className="sticky top-0 h-dvh w-[252px]">
          <SidebarBody
            tree={tree}
            pathname={pathname}
            onSearch={openSearch}
            onClose={() => setCollapsed(true)}
          />
        </div>
      </aside>

      {/* Mobile Frosted Drawer */}
      <AnimatePresence>
        {mobileOpen && (
          <>
            <motion.div
              aria-hidden
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16 }}
              onClick={() => setMobileOpen(false)}
              className="fixed inset-0 z-40 bg-black/25 backdrop-blur-[4px] lg:hidden"
            />
            <motion.aside
              aria-label="移动端文档目录"
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={APPLE_SPRING}
              className="fixed inset-y-0 left-0 z-50 w-[280px] border-r border-[var(--lg-border)] bg-[var(--lg-canvas)] shadow-[var(--lg-shadow-float)] lg:hidden"
            >
              <SidebarBody
                tree={tree}
                pathname={pathname}
                onSearch={openSearch}
                onClose={() => setMobileOpen(false)}
                isMobile
              />
            </motion.aside>
          </>
        )}
      </AnimatePresence>

      {/* Right Zone: Single Unified Architectural Workspace Sheet */}
      <div className="flex min-w-0 flex-1 flex-col p-2 sm:p-3 lg:ps-1">
        <div className="lg-sheet flex min-h-[calc(100dvh-16px)] flex-1 flex-col sm:min-h-[calc(100dvh-24px)]">
          <TopIsland
            onToggleSidebar={handleToggleSidebar}
            onSearch={openSearch}
            onAskAI={toggleAI}
            aiOpen={aiOpen}
            sidebarCollapsed={collapsed}
            initialUser={initialUser}
          />
          <main className="flex min-w-0 flex-1 flex-col">{children}</main>
        </div>
      </div>
    </div>
  );
}
