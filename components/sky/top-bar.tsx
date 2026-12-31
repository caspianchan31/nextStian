'use client';

import { useEffect, useState, type ReactNode } from 'react';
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
  useRole,
} from '@floating-ui/react';
import { Check, ChevronRight, Copy, FileCode2, Image as ImageIcon, Menu, MoreHorizontal, PanelLeft, Search, Sparkles } from 'lucide-react';
import { NotificationBell } from '@/components/collab/notification-bell';
import { copyPageMarkdown } from '@/components/doc-actions';
import { PageIcon } from '@/components/page-icon';
import type { PageCrumb } from '@/lib/client/page-tree';
import { DEFAULT_SPACE_SLUG, extractDocSubpath } from '@/lib/client/spaces';
import { useStats } from '@/lib/client/stats';

const SECTION_TITLES: Record<string, string> = {
  proposals: '待审改动',
  keys: '访问密钥',
  playground: '连接测试',
  spaces: '空间设置',
  account: '用户中心',
  inbox: '通知',
  reviews: '评审',
  cite: '引用',
};

function MoreMenu({ children }: { children: (close: () => void) => ReactNode }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: 'bottom-end',
    whileElementsMounted: autoUpdate,
    middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 })],
  });
  const { getReferenceProps, getFloatingProps } = useInteractions([useClick(context), useDismiss(context), useRole(context)]);
  useEffect(() => setOpen(false), [pathname]);

  return (
    <>
      <button ref={refs.setReference} type="button" aria-label="更多操作" className="sky-icon-btn" {...getReferenceProps()}>
        <MoreHorizontal className="h-[18px] w-[18px]" />
      </button>
      {open && (
        <FloatingPortal>
          <FloatingFocusManager context={context} modal={false}>
            <div
              ref={refs.setFloating}
              style={floatingStyles}
              className="lg-float z-[65] flex w-[200px] flex-col gap-0.5 p-1.5"
              {...getFloatingProps()}
            >
              {children(() => setOpen(false))}
            </div>
          </FloatingFocusManager>
        </FloatingPortal>
      )}
    </>
  );
}

export function SkyTopBar({
  onToggleSidebar,
  onSearch,
  onAskAI,
  onToggleAssets,
  assetsOpen,
  sidebarCollapsed,
  signedIn,
  activeSpace,
  knownSpaces,
  breadcrumbs,
}: {
  onToggleSidebar: () => void;
  onSearch: () => void;
  onAskAI: () => void;
  onToggleAssets: () => void;
  assetsOpen: boolean;
  sidebarCollapsed: boolean;
  signedIn: boolean;
  activeSpace: string;
  knownSpaces: readonly string[];
  breadcrumbs: PageCrumb[];
}) {
  const pathname = usePathname();
  const [copied, setCopied] = useState(false);
  const pending = useStats(activeSpace)?.pendingProposals ?? 0;
  const section = pathname.split('/')[1] || 'docs';
  const isDocs = section === 'docs';
  const isPage = isDocs || section === 'edit';
  const hasPage = isPage && breadcrumbs.length > 0;
  const subpath = extractDocSubpath(pathname, knownSpaces);
  const space = encodeURIComponent(activeSpace);
  const llmsHref = activeSpace === DEFAULT_SPACE_SLUG ? '/llms.txt' : `/llms.txt?space=${space}`;
  const title = isPage ? (breadcrumbs.at(-1)?.name ?? (section === 'edit' ? '编辑' : '文档')) : (SECTION_TITLES[section] ?? '');
  const modes = [
    { id: 'docs', label: '阅读', href: `/docs/${space}${subpath}` },
    { id: 'edit', label: '编辑', href: `/edit/${space}${subpath}` },
  ];

  async function copy() {
    if (!(await copyPageMarkdown(`/docs/${space}${subpath}.md`))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  return (
    <header
      data-top-bar
      data-sky="topbar"
      className="sticky top-0 z-20 grid h-[54px] shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 px-3 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] md:px-4"
    >
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          onClick={onToggleSidebar}
          aria-label="切换目录侧栏"
          className={`sky-icon-btn ${sidebarCollapsed ? '' : 'lg:!hidden'}`}
        >
          <Menu className="h-[19px] w-[19px] lg:hidden" />
          <PanelLeft className="h-4 w-4 max-lg:hidden" />
        </button>
        {sidebarCollapsed && (
          <button type="button" onClick={onSearch} aria-label="打开命令面板" className="sky-icon-btn max-lg:!hidden">
            <Search className="h-4 w-4" />
          </button>
        )}
        {isPage ? (
          <nav aria-label="页面位置" className="flex min-w-0 items-center gap-1.5 text-[13px] text-[var(--lg-text-3)] max-md:hidden">
            {breadcrumbs.map((crumb, index) => (
              <span key={`${crumb.name}-${index}`} className="flex min-w-0 items-center gap-1.5">
                {index > 0 && <ChevronRight className="h-[13px] w-[13px] shrink-0" />}
                {crumb.icon && <PageIcon icon={crumb.icon} kind={crumb.kind} />}
                {crumb.url && index < breadcrumbs.length - 1 ? (
                  <Link href={crumb.url} className="truncate hover:text-[var(--lg-text)]">
                    {crumb.name}
                  </Link>
                ) : (
                  <span className={`truncate ${index === breadcrumbs.length - 1 ? 'font-medium text-[var(--lg-text)]' : ''}`}>
                    {crumb.name}
                  </span>
                )}
              </span>
            ))}
          </nav>
        ) : (
          <div className="flex min-w-0 items-baseline gap-2.5 max-md:hidden">
            <span className="truncate text-[15px] font-semibold text-[var(--lg-text)]">{title}</span>
            {section === 'proposals' && pending > 0 && (
              <span className="shrink-0 text-[13px] text-[var(--lg-text-3)]">{pending} 条等你审</span>
            )}
          </div>
        )}
      </div>

      <div className="flex min-w-0 justify-center">
        <span className="truncate text-[15px] font-semibold text-[var(--lg-text)] md:hidden">{title}</span>
        {isPage && (
          <nav aria-label="阅读或编辑" className="sky-seg max-md:!hidden">
            {modes.map((mode) => (
              <Link key={mode.id} href={mode.href} aria-current={section === mode.id ? 'page' : undefined}>
                {mode.label}
              </Link>
            ))}
          </nav>
        )}
      </div>

      <div className="flex items-center justify-end gap-1">
        {isDocs && hasPage && (
          <button type="button" className="lg-btn max-xl:!hidden" onClick={copy}>
            {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? '已复制' : '复制 Markdown'}
          </button>
        )}
        <button
          type="button"
          onClick={onToggleAssets}
          aria-label="打开空间附件与图片库"
          title="附件库"
          aria-expanded={assetsOpen}
          className="sky-icon-btn max-md:!hidden"
        >
          <ImageIcon className="h-4 w-4" />
        </button>
        {!isDocs && (
          <button type="button" onClick={onAskAI} aria-label="打开 Ask AI 检索抽屉" title="Ask AI 检索" className="sky-icon-btn max-md:!hidden">
            <Sparkles className="h-4 w-4" />
          </button>
        )}
        {signedIn && <NotificationBell />}
        <MoreMenu>
          {(close) => (
            <>
              {isPage &&
                modes.map((mode) => (
                  <Link
                    key={mode.id}
                    href={mode.href}
                    className="sky-nav md:!hidden"
                    aria-current={section === mode.id ? 'page' : undefined}
                    onClick={close}
                  >
                    {mode.label}
                  </Link>
                ))}
              {hasPage && (
                <button
                  type="button"
                  className="sky-nav"
                  onClick={() => {
                    close();
                    void copy();
                  }}
                >
                  <Copy className="h-4 w-4" />
                  复制 Markdown
                </button>
              )}
              <a className="sky-nav" href={llmsHref} target="_blank" rel="noreferrer">
                <FileCode2 className="h-4 w-4" />
                llms.txt
              </a>
              <button
                type="button"
                className="sky-nav"
                onClick={() => {
                  close();
                  onToggleAssets();
                }}
              >
                <ImageIcon className="h-4 w-4" />
                附件库
              </button>
              <button
                type="button"
                className="sky-nav"
                onClick={() => {
                  close();
                  onAskAI();
                }}
              >
                <Sparkles className="h-4 w-4" />
                Ask AI 检索
              </button>
            </>
          )}
        </MoreMenu>
      </div>
    </header>
  );
}
