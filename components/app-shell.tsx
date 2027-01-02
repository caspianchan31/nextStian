'use client';

import {
  useCallback,
  createContext,
  Fragment,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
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
import { AnimatePresence, motion } from 'motion/react';
import { ChevronRight, FileText, History, MoreHorizontal, PanelLeft, Plus, Search, Star, X } from 'lucide-react';
import { toast } from 'sonner';
import { isAdminRole } from '@/lib/auth/types';
import { api, ApiError, copyText } from '@/lib/client/api';
import {
  closeAssetDrawer,
  toggleAssetDrawer,
  useAssetDrawerState,
} from '@/lib/client/assets';
import { useSessionState, type SessionUser } from '@/lib/client/session';
import {
  DEFAULT_SPACE_SLUG,
  extractSpaceFromPathname,
  setRememberedSpace,
  useRememberedSpace,
  type SpaceNavItem,
  type SpaceSummary,
} from '@/lib/client/spaces';
import {
  canDragTreePage,
  collectPageNodes,
  findPageCrumbs,
  folderLink,
  indexTree,
  locksSelfOut,
  MOVE_TO_ROOT,
  pageAfterDelete,
  pageLink,
  pageMenuAccess,
  pathAfterLinkChange,
  resolveMoveChoice,
  splitPageLink,
  treeRowKey,
  treeStepPlans,
  visibleRecentPages,
  type PageFolderNode,
  type PageMenuAction,
  type PageTreeNode,
  type TreeDropPlan,
  type TreePlacement,
} from '@/lib/client/page-tree';
import { createFolderHome } from '@/lib/client/folder-home';
import { fetchBacklinks, type BacklinkListing } from '@/lib/client/links';
import type { AccessSubject, EffectiveAccess } from '@/lib/docs/effective-access';
import type { GrantCandidate } from '@/lib/docs/grant-subjects';
import {
  adoptFavoriteIds,
  emptyPagePreferences,
  forgetPage,
  isFavoritePage,
  pagePreferenceKey,
  readPagePreferences,
  readSidebarCollapsed,
  rememberRecentPage,
  toggleFavorite,
  writePagePreferences,
  writeSidebarCollapsed,
  type PagePreferences,
  type RecentPagePreference,
} from '@/lib/client/page-preferences';
import { publishPageIcons } from '@/lib/client/page-icons';
import { AssetDrawer } from './asset-drawer';
import { ConflictDialog } from './collab/conflict-dialog';
import { useSearchShortcutLabel } from './command-palette';
import { GrantExpiryField } from './grant-expiry-field';
import { endOfDayIso, todayInputValue } from '@/lib/client/governance';
import { LiveSync } from './live-sync';
import { PageIcon } from './page-icon';
import {
  PageTreeDndProvider,
  PageTreeDragOff,
  TreeDropIndicator,
  usePageTreeAutoScroll,
  usePageTreeDnd,
  usePageTreeRootDrop,
  usePageTreeRow,
} from './page-tree-dnd';
import { useShell } from './providers';
import { SkyAskBar } from './sky/ask-bar';
import { isAiSection, SkyAiSidebar, SkyShellContext, SkySidebarFooter, SkySidebarHeader, useIsSky } from './sky/shell';
import { SkyTopBar } from './sky/top-bar';
import { SpaceSwitcher } from './space-switcher';
import { TopIsland } from './top-island';
import { APPLE_SPRING, GlassTooltip, PrimaryActionButton } from './ui/liquid-primitives';
import { ModalDialog } from './ui/modal-dialog';

export type NavNode = PageTreeNode;

export type PageActionKind = 'permissions' | 'rename' | 'link' | 'move' | 'delete';
export type PageActionNode = Extract<NavNode, { type: 'page' }>;
type PageLinkNode = Pick<PageActionNode, 'id' | 'name' | 'url' | 'path'>;

function docsPathForDocument(space: string, path: string) {
  const withoutExtension = path.replace(/\.(?:md|mdx)$/i, '');
  const segments = withoutExtension.split('/').filter(Boolean).map(encodeURIComponent);
  return `/docs/${encodeURIComponent(space)}${segments.length > 0 ? `/${segments.join('/')}` : ''}`;
}

const WIDER_ACCESS_REASONS: Record<string, string> = {
  restricted_ancestor: '页面会离开受限的父页面，更多成员将能看到它和它的子页面。',
  api_key_access: '有 API Key 或应用授权原本读不到这些页面，移动后可以读取。',
};

/** Mirrors the destination rule of `moveDoc` for parent-picker moves. */
function pagePathForParent(node: PageActionNode, parent: PageActionNode | null) {
  const directoryOf = (path: string) => {
    const segments = path.replace(/\.(?:md|mdx)$/i, '').split('/');
    if (segments.at(-1)?.toLowerCase() === 'index') segments.pop();
    return segments;
  };
  const segments = node.path.split('/');
  const file = segments.at(-1) ?? node.path;
  const isIndex = /^index\.(?:md|mdx)$/i.test(file);
  if (isIndex && segments.length === 1) return node.path;
  return [
    ...(parent ? directoryOf(parent.path) : []),
    ...(isIndex ? [segments.at(-2)!] : []),
    file,
  ].join('/');
}

function pageParentOptions(nodes: NavNode[], node: PageActionNode) {
  const pages = collectPageNodes(nodes);
  const descendants = new Set<string>();
  const byParent = new Map<string, PageActionNode[]>();
  for (const page of pages) {
    if (!page.parentId) continue;
    const siblings = byParent.get(page.parentId) ?? [];
    siblings.push(page);
    byParent.set(page.parentId, siblings);
  }
  const visit = (parentId: string) => {
    for (const child of byParent.get(parentId) ?? []) {
      if (child.id && !descendants.has(child.id)) {
        descendants.add(child.id);
        visit(child.id);
      }
    }
  };
  if (node.id) visit(node.id);
  const breadcrumbs = new Map<string, string>();
  const byId = new Map(pages.filter((page) => page.id).map((page) => [page.id!, page]));
  for (const page of pages) {
    const trail: string[] = [];
    const seen = new Set<string>();
    let current: PageActionNode | undefined = page;
    while (current && current.id && !seen.has(current.id)) {
      seen.add(current.id);
      trail.unshift(current.name);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    if (page.id) breadcrumbs.set(page.id, trail.join(' / '));
  }
  return { pages, descendants, breadcrumbs };
}

type FolderAction = 'home' | 'child';

/** Sidebar actions that need the shell: menu steps up and down, and the menu of a directory without a home page. */
type SidebarTreeActions = {
  onStep: (node: PageActionNode, placement: TreePlacement) => void;
  onFolderAction: (action: FolderAction, folder: PageFolderNode & { path: string }) => void;
};

const SidebarTreeActionsContext = createContext<SidebarTreeActions | null>(null);

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** Esc closes the phone drawer, and Tab wraps inside it, like in a modal dialog. */
function keepDrawerKeys(event: ReactKeyboardEvent<HTMLElement>, close: () => void) {
  const drawer = event.currentTarget;
  // Menus and dialogs opened from the drawer live in portals and handle their own keys.
  if (!drawer.contains(event.target as Node)) return;
  if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
    event.preventDefault();
    close();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusable = [...drawer.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((element) => element.getClientRects().length > 0);
  const first = focusable[0];
  const last = focusable.at(-1);
  if (!first || !last) return;
  if (event.shiftKey && (document.activeElement === first || document.activeElement === drawer)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

type RowMenuItem = { label: string; danger?: boolean; run: () => void };

function RowMenu({ label, items, note }: { label: string; items: RowMenuItem[]; note?: string | null }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const listRef = useRef<Array<HTMLElement | null>>([]);
  const { refs, floatingStyles, context } = useFloating<HTMLButtonElement>({
    open,
    onOpenChange: (next, _event, reason) => {
      setOpen(next);
      if (reason === 'escape-key') refs.domReference.current?.focus();
    },
    placement: 'bottom-end',
    whileElementsMounted: autoUpdate,
    middleware: [offset(4), flip({ padding: 8 }), shift({ padding: 8 })],
  });
  const { getReferenceProps, getFloatingProps, getItemProps } = useInteractions([
    useClick(context),
    useDismiss(context),
    useRole(context, { role: 'menu' }),
    useListNavigation(context, { listRef, activeIndex, onNavigate: setActiveIndex, loop: true }),
  ]);

  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  return (
    <>
      <button
        ref={refs.setReference}
        type="button"
        aria-label={label}
        className={`lg-mobile-touch-visible absolute end-1 top-1/2 flex h-7 w-7 -translate-y-1/2 cursor-pointer touch-manipulation items-center justify-center rounded-md text-[var(--lg-text-3)] transition hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)] focus-visible:opacity-100 group-hover:opacity-100 ${
          open ? 'opacity-100' : 'opacity-0'
        }`}
        {...getReferenceProps()}
      >
        <MoreHorizontal className="h-3.5 w-3.5" strokeWidth={2} />
      </button>
      {open && (
        <FloatingPortal>
          <FloatingFocusManager context={context} modal={false} returnFocus={false}>
            <div
              ref={refs.setFloating}
              style={floatingStyles}
              className="z-[65] flex min-w-[132px] flex-col gap-0.5 rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] p-1 shadow-[var(--lg-shadow-float)] outline-none"
              {...getFloatingProps()}
            >
              {items.map((item, index) => (
                <button
                  key={item.label}
                  ref={(element) => {
                    listRef.current[index] = element;
                  }}
                  type="button"
                  role="menuitem"
                  tabIndex={activeIndex === index ? 0 : -1}
                  className={`rounded-md px-2.5 py-1.5 text-start text-[12px] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--lg-ink)] ${
                    item.danger
                      ? 'text-[var(--lg-red)] hover:bg-[var(--lg-red-soft)] focus:bg-[var(--lg-red-soft)]'
                      : 'text-[var(--lg-text)] hover:bg-[var(--lg-accent-soft)] focus:bg-[var(--lg-accent-soft)]'
                  }`}
                  {...getItemProps({
                    onClick: () => {
                      // Focus the trigger first so a dialog opened from here can give focus back.
                      refs.domReference.current?.focus();
                      setOpen(false);
                      item.run();
                    },
                  })}
                >
                  {item.label}
                </button>
              ))}
              {note && (
                <p className="max-w-[180px] px-2.5 py-1 text-[11px] leading-snug text-[var(--lg-text-3)]">{note}</p>
              )}
            </div>
          </FloatingFocusManager>
        </FloatingPortal>
      )}
    </>
  );
}

function PageActionsMenu({
  node,
  onPageAction,
  onCreateChild,
}: {
  node: PageActionNode;
  onPageAction: (action: PageActionKind, node: PageActionNode) => void;
  onCreateChild: (node: PageActionNode) => void;
}) {
  const dnd = usePageTreeDnd();
  const actions = useContext(SidebarTreeActionsContext);
  const entries: Record<PageMenuAction, RowMenuItem> = {
    permissions: { label: '权限设置', run: () => onPageAction('permissions', node) },
    child: { label: '新建子页面', run: () => onCreateChild(node) },
    rename: { label: '改标题', run: () => onPageAction('rename', node) },
    link: { label: '改链接', run: () => onPageAction('link', node) },
    move: { label: '移动到…', run: () => onPageAction('move', node) },
    delete: { label: '删除', danger: true, run: () => onPageAction('delete', node) },
  };
  const copyLink: RowMenuItem = {
    label: '复制链接',
    run: () =>
      void copyText(new URL(node.url, window.location.origin).href).then(
        () => toast.success('已复制页面链接'),
        () => toast.error('复制失败，浏览器拒绝了剪贴板访问'),
      ),
  };
  const access = pageMenuAccess(node);
  const steps = dnd && actions && node.id ? treeStepPlans(dnd.index, node.id) : {};
  const items = [copyLink, ...access.actions.flatMap((action) => {
    if (action !== 'move') return [entries[action]];
    return [
      ...(steps.up ? [{ label: '上移', run: () => actions!.onStep(node, steps.up!) }] : []),
      ...(steps.down ? [{ label: '下移', run: () => actions!.onStep(node, steps.down!) }] : []),
      entries.move,
    ];
  })];
  return <RowMenu label={`页面操作：${node.name}`} items={items} note={access.note} />;
}

function FolderActionsMenu({ folder }: { folder: PageFolderNode & { path: string } }) {
  const actions = useContext(SidebarTreeActionsContext);
  if (!actions) return null;
  return (
    <RowMenu
      label={`目录操作：${folder.name}`}
      items={[
        { label: '在此目录新建页面', run: () => actions.onFolderAction('child', folder) },
        { label: '创建目录首页', run: () => actions.onFolderAction('home', folder) },
      ]}
      note="创建首页后，目录就能像页面一样改标题、移动和设置权限。"
    />
  );
}

/** One sidebar row. Writers on a mouse or trackpad can drag its link and drop pages on it. */
function TreeRowFrame({
  node,
  anchor,
  className = '',
  children,
}: {
  node: NavNode;
  anchor?: PageActionNode;
  className?: string;
  children: (handleRef: RefObject<HTMLAnchorElement | null>) => ReactNode;
}) {
  const { rowRef, handleRef, instruction } = usePageTreeRow(treeRowKey(node), anchor);
  return (
    <div ref={rowRef} className={`group relative rounded-lg ${className}`}>
      {children(handleRef)}
      <TreeDropIndicator instruction={instruction} />
    </div>
  );
}

function isOpenPage(pathname: string, url: string) {
  return pathname === url || pathname === `/edit${url.replace(/^\/docs/, '')}`;
}

/** On an edit page, a page link opens that page in the editor too. */
function pageHref(pathname: string, url: string) {
  return /^\/edit(?:\/|$)/.test(pathname) ? `/edit${url.replace(/^\/docs/, '')}` : url;
}

/** The arrow cell of a tree row. Rows without children leave the cell empty so titles line up. */
function TreeToggle({ open, label, onToggle }: { open: boolean; label: string; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-expanded={open}
      data-open={open || undefined}
      onClick={onToggle}
      className="lg-tree-toggle"
    >
      <ChevronRight strokeWidth={1.8} />
    </button>
  );
}

function PageRowActions({
  node,
  isFavorite,
  onToggleFavorite,
  canWrite,
  onPageAction,
  onCreateChild,
}: {
  node: PageActionNode;
  isFavorite: (node: PageLinkNode) => boolean;
  onToggleFavorite: (node: PageLinkNode) => void;
  canWrite: boolean;
  onPageAction: (action: PageActionKind, node: PageActionNode) => void;
  onCreateChild: (node: PageActionNode) => void;
}) {
  return (
    <>
      <button
        type="button"
        aria-label={isFavorite(node) ? `取消收藏：${node.name}` : `收藏：${node.name}`}
        title={isFavorite(node) ? '取消收藏' : '收藏页面'}
        onClick={() => onToggleFavorite(node)}
        className={`lg-mobile-touch-visible absolute ${canWrite ? 'end-8' : 'end-1'} top-1/2 inline-flex h-7 w-7 -translate-y-1/2 touch-manipulation items-center justify-center rounded-md text-[var(--lg-text-3)] opacity-0 transition focus-visible:opacity-100 group-hover:opacity-100 hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-amber)]`}
      >
        <Star
          className={isFavorite(node) ? 'fill-[var(--lg-amber)] text-[var(--lg-amber)]' : ''}
          size={13}
          strokeWidth={1.8}
        />
      </button>
      {canWrite && <PageActionsMenu node={node} onPageAction={onPageAction} onCreateChild={onCreateChild} />}
    </>
  );
}

function SidebarTree({
  nodes,
  pathname,
  space,
  onNavigate,
  onPageOpen,
  isFavorite,
  onToggleFavorite,
  expandedFolders,
  onToggleFolder,
  folderPath = '',
  canWrite,
  onPageAction,
  onCreateChild,
  depth = 0,
}: {
  nodes: NavNode[];
  pathname: string;
  space: string;
  onNavigate?: () => void;
  onPageOpen: (node: PageLinkNode) => void;
  isFavorite: (node: PageLinkNode) => boolean;
  onToggleFavorite: (node: PageLinkNode) => void;
  expandedFolders: Record<string, boolean>;
  onToggleFolder: (key: string, open: boolean) => void;
  folderPath?: string;
  canWrite: boolean;
  onPageAction: (action: PageActionKind, node: PageActionNode) => void;
  onCreateChild: (node: PageActionNode) => void;
  depth?: number;
}) {
  return (
    <ul className={`flex flex-col gap-0.5 ${depth > 0 ? 'ms-3.5 border-l border-[var(--lg-hairline)] ps-1.5' : ''}`}>
      {nodes.map((node) => {
        if (node.type === 'page') {
          const active = isOpenPage(pathname, node.url);
          const pageKey = `${space}:page:${node.id ?? node.url}`;
          const hasChildren = Boolean(node.children && node.children.length > 0);
          const isOpen = expandedFolders[pageKey] ?? true;
          return (
            <li key={node.id ?? node.url}>
              <TreeRowFrame node={node} anchor={node}>
                {(handleRef) => (
                  <>
                {hasChildren && (
                  <TreeToggle
                    open={isOpen}
                    label={isOpen ? `收起子页面：${node.name}` : `展开子页面：${node.name}`}
                    onToggle={() => onToggleFolder(pageKey, !isOpen)}
                  />
                )}
                <Link
                  ref={handleRef}
                  href={pageHref(pathname, node.url)}
                  draggable={canWrite && canDragTreePage(node) ? true : undefined}
                  data-tree-row
                  data-row-actions={canWrite ? 2 : 1}
                  data-active={active ? 'true' : 'false'}
                  onClick={() => {
                    onPageOpen(node);
                    onNavigate?.();
                  }}
                  className="lg-nav-item pe-9"
                >
                  <PageIcon icon={node.icon} kind={hasChildren ? 'parent' : 'page'} />
                  <span className="truncate">{node.name}</span>
                </Link>
                <PageRowActions
                  node={node}
                  isFavorite={isFavorite}
                  onToggleFavorite={onToggleFavorite}
                  canWrite={canWrite}
                  onPageAction={onPageAction}
                  onCreateChild={onCreateChild}
                />
                  </>
                )}
              </TreeRowFrame>
              {hasChildren && isOpen && (
                <div className="mt-0.5">
                  <SidebarTree
                    nodes={node.children!}
                    pathname={pathname}
                    space={space}
                    onNavigate={onNavigate}
                    onPageOpen={onPageOpen}
                    isFavorite={isFavorite}
                    onToggleFavorite={onToggleFavorite}
                    expandedFolders={expandedFolders}
                    onToggleFolder={onToggleFolder}
                    folderPath={folderPath}
                    canWrite={canWrite}
                    onPageAction={onPageAction}
                    onCreateChild={onCreateChild}
                    depth={depth + 1}
                  />
                </div>
              )}
            </li>
          );
        }

        const nextFolderPath = folderPath ? `${folderPath}/${node.name}` : node.name;
        const folderKey = `${space}:${nextFolderPath}`;
        const isOpen = expandedFolders[folderKey] ?? true;
        const home = node.index;
        const hasChildren = node.children.length > 0;
        const icon = <PageIcon icon={node.icon} kind="folder" />;
        const overviewUrl = home ? null : folderLink(space, node);
        return (
          <li key={node.name} className="mt-2.5 first:mt-0">
            {home ? (
              <TreeRowFrame node={node} anchor={home}>
                {(handleRef) => (
                  <>
                {hasChildren && (
                  <TreeToggle
                    open={isOpen}
                    label={isOpen ? `收起目录：${node.name}` : `展开目录：${node.name}`}
                    onToggle={() => onToggleFolder(folderKey, !isOpen)}
                  />
                )}
                <Link
                  ref={handleRef}
                  href={pageHref(pathname, home.url)}
                  draggable={canWrite && canDragTreePage(home) ? true : undefined}
                  data-tree-row
                  data-folder-home
                  data-row-actions={canWrite ? 2 : 1}
                  data-active={isOpenPage(pathname, home.url) ? 'true' : 'false'}
                  onClick={() => {
                    onPageOpen(home);
                    onNavigate?.();
                  }}
                  className="lg-nav-item pe-9 text-[12.5px] font-medium text-[var(--lg-text)]"
                >
                  {icon}
                  <span className="truncate">{node.name}</span>
                </Link>
                <PageRowActions
                  node={home}
                  isFavorite={isFavorite}
                  onToggleFavorite={onToggleFavorite}
                  canWrite={canWrite}
                  onPageAction={onPageAction}
                  onCreateChild={onCreateChild}
                />
                  </>
                )}
              </TreeRowFrame>
            ) : overviewUrl && node.path ? (
              <TreeRowFrame node={node}>
                {() => (
                  <>
                    {hasChildren && (
                      <TreeToggle
                        open={isOpen}
                        label={isOpen ? `收起目录：${node.name}` : `展开目录：${node.name}`}
                        onToggle={() => onToggleFolder(folderKey, !isOpen)}
                      />
                    )}
                    <Link
                      href={overviewUrl}
                      draggable={false}
                      data-tree-row
                      data-folder-title
                      data-active={isOpenPage(pathname, overviewUrl) ? 'true' : 'false'}
                      onClick={() => onNavigate?.()}
                      className={`lg-nav-item text-[12.5px] font-medium text-[var(--lg-text)] ${canWrite ? 'pe-9' : ''}`}
                    >
                      {icon}
                      <span className="truncate">{node.name}</span>
                    </Link>
                    {canWrite && <FolderActionsMenu folder={{ ...node, path: node.path! }} />}
                  </>
                )}
              </TreeRowFrame>
            ) : (
              <button
                type="button"
                aria-expanded={isOpen}
                data-tree-row
                data-folder-title
                onClick={() => onToggleFolder(folderKey, !isOpen)}
                className="lg-nav-item cursor-pointer text-start text-[12.5px] font-medium text-[var(--lg-text)]"
              >
                <span aria-hidden="true" data-open={isOpen || undefined} className="lg-tree-toggle">
                  <ChevronRight strokeWidth={1.8} />
                </span>
                {icon}
                <span className="truncate">{node.name}</span>
              </button>
            )}
            {isOpen && (
              <div className="mt-0.5">
                <SidebarTree
                  nodes={node.children}
                  pathname={pathname}
                  space={space}
                  onNavigate={onNavigate}
                  onPageOpen={onPageOpen}
                  isFavorite={isFavorite}
                  onToggleFavorite={onToggleFavorite}
                  expandedFolders={expandedFolders}
                  onToggleFolder={onToggleFolder}
                  folderPath={nextFolderPath}
                  canWrite={canWrite}
                  onPageAction={onPageAction}
                  onCreateChild={onCreateChild}
                  depth={depth + 1}
                />
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function SidebarBody({
  spaces,
  activeSpace,
  canCreateSpace,
  tree,
  pathname,
  onSearch,
  onClose,
  onSpacesSync,
  onSpaceCreated,
  onQuickCreate,
  onPageOpen,
  onToggleFavorite,
  isFavorite,
  expandedFolders,
  onToggleFolder,
  recentPages,
  favoritePages,
  canWrite,
  onPageAction,
  onCreateChild,
  isMobile = false,
}: {
  spaces: SpaceNavItem[];
  activeSpace: string;
  canCreateSpace: boolean;
  tree: NavNode[];
  pathname: string;
  onSearch: () => void;
  onClose: () => void;
  onSpacesSync: (next: SpaceNavItem[]) => void;
  onSpaceCreated: (created: SpaceSummary) => void;
  onQuickCreate: () => void;
  onPageOpen: (node: PageLinkNode) => void;
  onToggleFavorite: (node: PageLinkNode) => void;
  isFavorite: (node: PageLinkNode) => boolean;
  expandedFolders: Record<string, boolean>;
  onToggleFolder: (key: string, open: boolean) => void;
  recentPages: RecentPagePreference[];
  favoritePages: PageActionNode[];
  canWrite: boolean;
  onPageAction: (action: PageActionKind, node: PageActionNode) => void;
  onCreateChild: (node: PageActionNode) => void;
  isMobile?: boolean;
}) {
  const rootDrop = usePageTreeRootDrop();
  const treeScrollRef = usePageTreeAutoScroll();
  const shortcut = useSearchShortcutLabel();
  const sky = useContext(SkyShellContext);
  const spaceName = spaces.find((item) => item.slug === activeSpace)?.name || activeSpace;
  const switcher = (
    <SpaceSwitcher
      spaces={spaces}
      activeSlug={activeSpace}
      canCreateSpace={canCreateSpace}
      onSpacesSync={onSpacesSync}
      onSpaceCreated={onSpaceCreated}
      onNavigate={isMobile ? onClose : undefined}
    />
  );
  if (sky && isAiSection(pathname)) {
    return (
      <SkyAiSidebar
        space={activeSpace}
        isMobile={isMobile}
        onClose={onClose}
        user={sky.user}
        needsSetup={sky.needsSetup}
        switcher={switcher}
      />
    );
  }
  return (
    <div data-sky="sidebar" className="flex h-full flex-col overflow-y-auto px-3.5 pb-3.5 pt-4">
      {sky ? (
        <SkySidebarHeader
          space={activeSpace}
          canWrite={canWrite}
          isMobile={isMobile}
          onClose={onClose}
          onSearch={onSearch}
          onQuickCreate={onQuickCreate}
        />
      ) : (
      <>
      {/* Brand Row: Frosted Glass Orb + NextStian + Green Dot + Collapse */}
      <div className="mb-3 flex items-center justify-between gap-2 px-1">
        <Link
          href={`/docs/${encodeURIComponent(activeSpace)}`}
          onClick={isMobile ? onClose : undefined}
          className="flex items-center gap-2.5"
        >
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
      </>
      )}

      {/* Liquid Glass Space Switcher (Screen B top-left) */}
      <div data-sky="space">{switcher}</div>

      {/* Embedded Search Capsule (Masters 01–05) */}
      {!sky && (
      <button
        type="button"
        onClick={() => {
          if (isMobile) onClose();
          onSearch();
        }}
        className="mb-4 flex w-full cursor-pointer items-center justify-between gap-2 rounded-[11px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-3 py-2 text-[12.5px] text-[var(--lg-text-3)] shadow-[var(--lg-shadow-xs)] transition-colors hover:border-[var(--lg-border-strong)] hover:text-[var(--lg-text-2)]"
      >
        <span className="inline-flex items-center gap-2">
          <Search className="h-3.5 w-3.5" strokeWidth={1.9} />
          <span>搜索文档</span>
        </span>
        {shortcut && !isMobile && <span className="lg-kbd">{shortcut}</span>}
      </button>
      )}

      {(favoritePages.length > 0 || recentPages.length > 0) && (
        <div data-page-shortcuts className="mb-4 max-h-[30%] min-h-0 space-y-3 overflow-y-auto">
          {favoritePages.length > 0 && (
            <section aria-label="收藏页面">
              <div className="mb-1.5 flex items-center gap-1.5 px-2.5 text-[11px] font-medium text-[var(--lg-text-3)]">
                <Star className="h-3 w-3 text-[var(--lg-amber)]" strokeWidth={1.8} />
                <span>收藏</span>
              </div>
              <div className="flex flex-col gap-0.5">
                {favoritePages.map((page) => (
                  <Link
                    key={page.id ?? page.url}
                    href={pageHref(pathname, page.url)}
                    onClick={() => {
                      onPageOpen(page);
                      if (isMobile) onClose();
                    }}
                    className="lg-nav-item"
                  >
                    <Star className="h-3.5 w-3.5 shrink-0 fill-[var(--lg-amber)] text-[var(--lg-amber)]" strokeWidth={1.8} />
                    <span className="truncate">{page.name}</span>
                  </Link>
                ))}
              </div>
            </section>
          )}
          {recentPages.length > 0 && (
            <section aria-label="最近页面">
              <div className="mb-1.5 flex items-center gap-1.5 px-2.5 text-[11px] font-medium text-[var(--lg-text-3)]">
                <History className="h-3 w-3" strokeWidth={1.8} />
                <span>最近打开</span>
              </div>
              <div className="flex flex-col gap-0.5">
                {recentPages.slice(0, 6).map((page) => (
                  <Link
                    key={page.id ?? pagePreferenceKey(page.space, page.path)}
                    href={pageHref(pathname, page.url)}
                    onClick={() => {
                      onPageOpen(page);
                      if (isMobile) onClose();
                    }}
                    className="lg-nav-item"
                  >
                    <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--lg-text-3)]" strokeWidth={1.8} />
                    <span className="truncate">{page.name}</span>
                  </Link>
                ))}
              </div>
            </section>
          )}
        </div>
      )}

      {/* Quiet Directory Tree */}
      <div ref={treeScrollRef} data-sky="tree" className="min-h-[160px] flex-1 overflow-y-auto pe-0.5">
        <div
          ref={rootDrop.ref}
          data-page-drop-root
          data-dragging={rootDrop.dragging || undefined}
          className={`mb-2 flex items-center gap-1.5 rounded-lg px-2.5 text-[12px] font-medium text-[var(--lg-text-3)] ${
            rootDrop.over ? 'bg-[var(--lg-accent-soft)] ring-2 ring-inset ring-[var(--lg-ink)]' : ''
          }`}
        >
          <span className="truncate text-[var(--lg-text-2)]" title={spaceName}>页面</span>
          {rootDrop.dragging && <span className="truncate text-[11px]">拖到这里移到根目录</span>}
          {canWrite && !sky && (
            <button
              type="button"
              aria-label="新建页面"
              title="新建页面"
              onClick={onQuickCreate}
              className="ms-auto inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--lg-text-3)] transition-colors hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)]"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
            </button>
          )}
        </div>
        {tree.length > 0 ? (
          <SidebarTree
            nodes={tree}
            pathname={pathname}
            space={activeSpace}
            onNavigate={isMobile ? onClose : undefined}
            onPageOpen={onPageOpen}
            isFavorite={isFavorite}
            onToggleFavorite={onToggleFavorite}
            expandedFolders={expandedFolders}
            onToggleFolder={onToggleFolder}
            canWrite={canWrite}
            onPageAction={onPageAction}
            onCreateChild={onCreateChild}
          />
        ) : (
          <div className="px-2.5 py-2 text-[12px] text-[var(--lg-text-3)]">
            该空间暂无页面
          </div>
        )}
      </div>

      {sky && (
        <SkySidebarFooter user={sky.user} needsSetup={sky.needsSetup} isMobile={isMobile} onClose={onClose} />
      )}
    </div>
  );
}

type PageActionOutcome = { nextPath?: string; title?: string; deleted?: true };

type LinkPreview = {
  to: string;
  oldUrl: string;
  newUrl: string;
  pages: Array<{ title: string; oldUrl: string; newUrl: string }>;
  referencedBy: Array<{ title: string; url: string }>;
};

const PAGE_ACTION_TITLES: Record<Exclude<PageActionKind, 'permissions'>, string> = {
  rename: '修改标题',
  link: '修改链接',
  move: '移动页面',
  delete: '删除页面',
};

const LINK_ERRORS: Record<string, string> = {
  bad_request: '链接只能使用文字、数字、“-”“_”和“.”，不能带空格、“/”、扩展名，也不能叫 index。',
  already_exists: '这个链接已被其他页面占用，请换一个。',
};

const readableUrl = (url: string) => {
  try {
    return decodeURI(url);
  } catch {
    return url;
  }
};

/** Pages the reader can open that link to the page about to be deleted. Never blocks the delete. */
function DeleteBacklinks({ space, docId, onNavigate }: { space: string; docId: string; onNavigate: () => void }) {
  const [listing, setListing] = useState<BacklinkListing | null | undefined>(undefined);
  useEffect(() => {
    let active = true;
    setListing(undefined);
    fetchBacklinks(space, docId).then(
      (result) => active && setListing(result),
      () => active && setListing(null),
    );
    return () => {
      active = false;
    };
  }, [space, docId]);

  const count = listing ? listing.pages.length + listing.more : 0;
  return (
    <div aria-live="polite" className="flex flex-col gap-1.5 text-[12.5px] text-[var(--lg-text-2)]">
      {listing === undefined ? (
        <p className="text-[var(--lg-text-3)]">正在查找链接到这个页面的页面…</p>
      ) : listing === null ? (
        <p className="text-[var(--lg-text-3)]">没能查到哪些页面链接到这里，不影响删除。</p>
      ) : count === 0 ? (
        <p>
          你能看到的页面里没有链接到这里的。
          {!listing.complete && '链接索引还在更新，结果可能不全。'}
        </p>
      ) : (
        <>
          <p className="font-medium text-[var(--lg-text)]">有 {count} 个页面链接到这里，删除后这些链接会失效：</p>
          <ul className="flex max-h-[168px] flex-col gap-1 overflow-y-auto">
            {listing.pages.map((page) => {
              const trail = [...(page.spaceSlug === space ? [] : [page.spaceName]), ...page.breadcrumbs];
              return (
                <li key={page.docId} className="min-w-0">
                  <Link
                    href={page.url}
                    onClick={onNavigate}
                    className="flex min-w-0 flex-col rounded-[8px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-2.5 py-1.5 transition-colors hover:border-[var(--lg-border-strong)]"
                  >
                    <span className="truncate font-medium text-[var(--lg-text)]">{page.title}</span>
                    {trail.length > 0 && (
                      <span className="truncate text-[11.5px] text-[var(--lg-text-3)]">{trail.join(' / ')}</span>
                    )}
                  </Link>
                </li>
              );
            })}
          </ul>
          <p className="text-[11.5px] text-[var(--lg-text-3)]">
            {listing.more > 0 && `还有 ${listing.more} 个未列出。`}
            {!listing.complete && '链接索引还在更新，列表可能不全。'}
            只列出你能看到的页面。
          </p>
        </>
      )}
    </div>
  );
}

function PageActionDialog({
  space,
  tree,
  action,
  node,
  initialParentId,
  initialPlacement,
  onClose,
  onCompleted,
}: {
  space: string;
  tree: NavNode[];
  action: Exclude<PageActionKind, 'permissions'>;
  initialParentId?: string | null;
  /** Where a drop put the page among its new siblings. Dropped once another parent is picked. */
  initialPlacement?: Partial<{ beforeId: string; afterId: string }>;
  node: PageActionNode;
  onClose: () => void;
  onCompleted: (outcome: PageActionOutcome) => void;
}) {
  const link = useMemo(() => splitPageLink(node.path), [node.path]);
  const [pageTitle, setPageTitle] = useState(node.name);
  const [slug, setSlug] = useState(link?.slug ?? '');
  const [preview, setPreview] = useState<LinkPreview | null>(null);
  const startChoice = initialParentId === undefined ? '' : (initialParentId ?? MOVE_TO_ROOT);
  const [moveChoice, setMoveChoice] = useState(startChoice);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [widerAccess, setWiderAccess] = useState<string[] | null>(null);
  const [conflictCode, setConflictCode] = useState<'version_conflict' | 'not_found' | null>(null);
  const title = PAGE_ACTION_TITLES[action];
  useEffect(() => {
    setMoveChoice(startChoice);
    setWiderAccess(null);
  }, [node.id, node.path, startChoice, tree]);
  const parentOptions = useMemo(
    () => (action === 'move' ? pageParentOptions(tree, node) : null),
    [action, node, tree],
  );
  const move = action === 'move' ? resolveMoveChoice(node, moveChoice) : null;
  const targetParent = move?.parentId
    ? (parentOptions?.pages.find((page) => page.id === move.parentId) ?? null)
    : null;
  const moveTargetPath = move ? pagePathForParent(node, targetParent) : node.path;
  const moveTargetBreadcrumb = targetParent
    ? `${parentOptions?.breadcrumbs.get(targetParent.id ?? '') ?? targetParent.name} / ${node.name}`
    : `根目录 / ${node.name}`;
  const atRoot = resolveMoveChoice(node, MOVE_TO_ROOT) === null;
  const currentLocation = node.parentId
    ? (parentOptions?.breadcrumbs.get(node.parentId) ?? '当前父页面')
    : atRoot
      ? '根目录'
      : `目录 ${link?.folder}`;
  const blocked =
    (action === 'move' && !move) ||
    (action === 'rename' && (!pageTitle.trim() || pageTitle.trim() === node.name)) ||
    (action === 'link' && (!slug.trim() || slug.trim() === link?.slug));
  const linkRequest = { space, from: node.path, slug: slug.trim() };

  async function submit(confirmWiderAccess = false) {
    setBusy(true);
    setError(null);
    const version = node.version === undefined ? {} : { expectedVersion: node.version };
    const confirmed = confirmWiderAccess ? { confirmWiderAccess: true } : {};
    try {
      if (action === 'delete') {
        await api('/api/admin/doc', 'DELETE', { space, path: node.path, ...version });
        toast.success('页面已删除');
        onCompleted({ deleted: true });
      } else if (action === 'rename') {
        await api('/api/admin/doc', 'PATCH', { space, path: node.path, title: pageTitle.trim(), ...version });
        toast.success('标题已修改，链接未变');
        onCompleted({ title: pageTitle.trim() });
      } else if (action === 'link' && !preview) {
        setPreview(await api<LinkPreview>('/api/admin/doc', 'PATCH', { ...linkRequest, preview: true, ...version }));
      } else if (action === 'link' && preview) {
        const result = await api<{ path: string }>('/api/admin/doc', 'PATCH', { ...linkRequest, ...version, ...confirmed });
        toast.success('链接已修改，旧链接会自动跳转');
        onCompleted({ nextPath: result.path });
      } else if (move) {
        const result = await api<{ path: string }>('/api/admin/doc', 'PATCH', {
          space,
          from: node.path,
          to: moveTargetPath,
          parentId: move.parentId,
          ...(moveChoice === startChoice ? initialPlacement : {}),
          ...version,
          ...confirmed,
        });
        toast.success('页面已移动');
        onCompleted({ nextPath: result.path });
      }
    } catch (err) {
      const code = err instanceof ApiError ? err.body.error : undefined;
      if (code === 'confirmation_required') {
        setWiderAccess((err as ApiError).body.reasons ?? []);
      } else if (node.id && node.version !== undefined && (code === 'version_conflict' || code === 'not_found')) {
        // A page moved or deleted by someone else answers `not_found` by its old path.
        setConflictCode(code);
      } else {
        setWiderAccess(null);
        setError(
          code === 'has_children'
            ? '这个页面还有子页面（可能包括你看不到的受限页面）。请先移动或删除子页面，再删除它。'
            : (action === 'link' && code && LINK_ERRORS[code]) || (err as Error).message || `${title}失败`,
        );
      }
    } finally {
      setBusy(false);
    }
  }

  if (conflictCode && node.id && node.version !== undefined) {
    // The tree is out of date either way, so both buttons refresh it.
    const refresh = () => onCompleted({});
    return (
      <ConflictDialog
        documentId={node.id}
        baseVersion={node.version}
        operation={action}
        refusedAsMissing={conflictCode === 'not_found'}
        onRefresh={refresh}
        onClose={refresh}
      />
    );
  }

  return (
    <ModalDialog
      role={widerAccess ? 'alertdialog' : 'dialog'}
      labelledBy={widerAccess ? 'wider-access-title' : 'page-action-title'}
      describedBy={widerAccess ? 'wider-access-body' : undefined}
      className="max-w-[440px]"
      view={widerAccess ? 'wider-access' : preview ? 'preview' : 'form'}
      busy={busy}
      onClose={widerAccess ? () => setWiderAccess(null) : onClose}
      onSubmit={() => void submit(Boolean(widerAccess))}
    >
      {widerAccess ? (
        <Fragment key="wider-access">
        <h2 id="wider-access-title" className="text-[17px] font-semibold text-[var(--lg-text)]">
          确认扩大可见范围
        </h2>
        <p className="mt-1 break-all text-[12.5px] text-[var(--lg-text-2)]">
          {node.path} → {action === 'link' ? preview?.to : moveTargetPath}
        </p>
        <div id="wider-access-body" className="mt-4 flex flex-col gap-1.5 rounded-[10px] bg-[var(--lg-red-soft)] px-3 py-2.5 text-[12.5px] text-[var(--lg-red)]">
          {widerAccess.map((reason) => (
            <p key={reason}>{WIDER_ACCESS_REASONS[reason] ?? '操作后会有更多人能看到这个页面。'}</p>
          ))}
        </div>
        <div className="mt-5 flex justify-end gap-2.5">
          <button type="button" className="lg-btn" onClick={() => setWiderAccess(null)} disabled={busy} data-autofocus>
            返回
          </button>
          <PrimaryActionButton type="submit" loading={busy}>
            {action === 'link' ? '仍要修改链接' : '仍要移动'}
          </PrimaryActionButton>
        </div>
        </Fragment>
      ) : (
        <Fragment key="form">
        <div className="mb-5">
          <div className="lg-mono text-[11px] text-[var(--lg-text-3)]">页面操作 · {space}</div>
          <h2 id="page-action-title" className="mt-1 text-[17px] font-semibold text-[var(--lg-text)]">
            {title}
          </h2>
          <p className="mt-1 break-all text-[12.5px] text-[var(--lg-text-2)]">{node.name}</p>
        </div>

        {action === 'rename' && (
          <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
            页面标题
            <input className="lg-input" value={pageTitle} onChange={(event) => setPageTitle(event.target.value)} data-autofocus />
            <span className="break-all text-[11.5px] font-normal text-[var(--lg-text-3)]">
              只改标题。链接保持 {readableUrl(pageLink(space, node.path))}，要改链接请用“改链接”。
            </span>
          </label>
        )}

        {action === 'link' && !preview && (
          <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
            链接最后一段
            <input className="lg-input lg-mono" value={slug} onChange={(event) => setSlug(event.target.value)} data-autofocus />
            <span className="break-all text-[11.5px] font-normal text-[var(--lg-text-3)]">
              当前链接：{readableUrl(pageLink(space, node.path))}
            </span>
          </label>
        )}

        {action === 'link' && preview && (
          <div className="flex flex-col gap-3 text-[12.5px] text-[var(--lg-text-2)]">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5">
              <dt>旧链接</dt>
              <dd className="lg-mono break-all">{readableUrl(preview.oldUrl)}</dd>
              <dt>新链接</dt>
              <dd className="lg-mono break-all font-medium text-[var(--lg-text)]">{readableUrl(preview.newUrl)}</dd>
            </dl>
            <ul className="flex list-disc flex-col gap-1.5 rounded-[10px] bg-[var(--lg-accent-soft)] py-2.5 pe-3 ps-7">
              <li>
                {preview.pages.length > 1
                  ? `本页和 ${preview.pages.length - 1} 个子页面的链接会改变。`
                  : '只有本页的链接会改变。'}
              </li>
              <li>旧链接会跳转到新链接。没有查看权限的人打开旧链接仍是 404。</li>
              <li>
                {preview.referencedBy.length > 0
                  ? `本空间有 ${preview.referencedBy.length} 个页面引用了旧链接：${preview.referencedBy
                      .slice(0, 5)
                      .map((page) => page.title)
                      .join('、')}${preview.referencedBy.length > 5 ? ' 等' : ''}。`
                  : '本空间里你能看到的页面没有引用旧链接。'}
              </li>
              <li>API 和 MCP 按文件路径访问，旧路径会失效；按路径前缀授权的 Key 可能需要调整。</li>
            </ul>
          </div>
        )}

        {action === 'move' && (
          <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
            目标父页面
            <select className="lg-input" value={moveChoice} onChange={(event) => setMoveChoice(event.target.value)} data-autofocus>
              <option value="" disabled>
                请选择目标位置…
              </option>
              <option value={MOVE_TO_ROOT} disabled={atRoot}>
                根目录{atRoot ? '（当前位置）' : ''}
              </option>
              {parentOptions?.pages
                .filter((page) => page.id && page.id !== node.id && !parentOptions.descendants.has(page.id))
                .map((page) => (
                  <option key={page.id} value={page.id} disabled={page.canEdit === false || page.id === node.parentId}>
                    {parentOptions.breadcrumbs.get(page.id!) ?? page.name}
                    {page.id === node.parentId ? '（当前位置）' : page.canEdit === false ? '（无写权限）' : ''}
                  </option>
                ))}
            </select>
            <span className="text-[11.5px] font-normal text-[var(--lg-text-2)]">
              {move ? `移动后：${moveTargetBreadcrumb}` : `当前位置：${currentLocation}`}
            </span>
            {move && (
              <span className="break-all text-[11.5px] font-normal text-[var(--lg-text-3)]">
                新链接：{readableUrl(pageLink(space, moveTargetPath))}
                {moveTargetPath !== node.path ? '（旧链接会跳转过来）' : ''}
              </span>
            )}
          </label>
        )}

        {action === 'delete' && (
          <div className="flex flex-col gap-3">
            <p className="rounded-[10px] bg-[var(--lg-red-soft)] px-3 py-2.5 text-[12.5px] text-[var(--lg-red)]">
              页面会移到本空间的回收站。删错了可以到空间设置里的“回收站”恢复。
            </p>
            {node.id && <DeleteBacklinks space={space} docId={node.id} onNavigate={onClose} />}
          </div>
        )}

        {error && <p className="mt-3 text-[12px] text-[var(--lg-red)]">{error}</p>}
        <div className="mt-5 flex justify-end gap-2.5">
          {action === 'link' && preview && (
            <button type="button" className="lg-btn me-auto" onClick={() => setPreview(null)} disabled={busy}>
              上一步
            </button>
          )}
          <button
            type="button"
            className="lg-btn"
            onClick={onClose}
            disabled={busy}
            data-autofocus={action === 'delete' ? true : undefined}
          >
            取消
          </button>
          <PrimaryActionButton
            type="submit"
            loading={busy}
            disabled={blocked}
            className={action === 'delete' ? '!bg-[var(--lg-red)] !bg-none !text-white' : ''}
          >
            {action === 'delete'
              ? '删除页面'
              : action === 'rename'
                ? '保存标题'
                : action === 'link'
                  ? preview
                    ? '确认修改链接'
                    : '查看影响'
                  : '移动页面'}
          </PrimaryActionButton>
        </div>
        </Fragment>
      )}
    </ModalDialog>
  );
}
type PageAccessMode = 'inherit' | 'restricted';
type PagePermissionRole = 'viewer' | 'editor' | 'manager';
type PagePermissionSubjectType = 'user' | 'api_key';
type PagePermissionGrantState = {
  subjectType: PagePermissionSubjectType;
  subjectId: string;
  role: PagePermissionRole;
  expiresAt?: string | null;
  expiresOn?: string;
};

const ACCESS_LEVELS = { none: '无法访问', viewer: '可查看', editor: '可编辑', manager: '可管理' } as const;

const KEY_WRITE_MODES = { direct: '直接写入', propose: '先提交提案', allowlist: '先提交提案，本页在直写白名单内' } as const;

const SELF_LOCKOUT_MESSAGE =
  '保存后你将无法访问本页。请在页面授权里加上你自己（还要继续管理权限请选“可管理”），再保存。';

function accessReason(subject: AccessSubject): string {
  if (subject.reason === 'space_admin') return '空间管理员，不受页面限制';
  if (subject.reason === 'page_grant') return '本页授权';
  if (subject.reason === 'space_role') return `空间角色 ${subject.spaceRole ?? '（非成员）'}`;
  if (!subject.blockedBy) return '空间角色或 Key 范围不允许';
  return subject.blockedBy.self ? '本页限制未授权' : `被父页面「${subject.blockedBy.title}」的限制挡住`;
}

function EffectiveAccessSummary({ effective }: { effective: EffectiveAccess }) {
  const { viewer, restrictions, subjects } = effective;
  const parents = restrictions.filter((item) => !item.self);
  return (
    <section aria-label="继承来源和最终有效权限" className="mb-4 rounded-[10px] bg-[var(--lg-surface-subtle)] px-3 py-3 text-[12px] leading-relaxed text-[var(--lg-text-2)]">
      <h3 className="font-medium text-[var(--lg-text)]">继承来源</h3>
      <p>
        {parents.length > 0
          ? `继承父页面的限制：${parents.map((item) => `「${item.title}」`).join(' → ')}${restrictions.some((item) => item.self) ? '，本页另有限制' : ''}。`
          : restrictions.length > 0
            ? '本页单独限制。'
            : '没有页面限制，按空间权限访问。'}
        {parents.length > 0 && '能打开本页须通过每一层限制；能否编辑只看本页设置和空间角色。'}
      </p>
      <h3 className="mt-2.5 font-medium text-[var(--lg-text)]">最终有效权限</h3>
      <p>
        你：<strong className="font-semibold text-[var(--lg-text)]">{ACCESS_LEVELS[viewer.level]}</strong>
      </p>
      {subjects && (
        <ul className="mt-1.5 flex max-h-44 flex-col divide-y divide-[var(--lg-hairline)] overflow-y-auto">
          {subjects.map((subject) => (
            <li key={`${subject.subjectType}:${subject.subjectId}`} className="flex items-start justify-between gap-3 py-1.5">
              <span className="min-w-0 break-words">
                <span className="text-[var(--lg-text)]">{subject.name}</span>
                {subject.subjectType === 'api_key' ? '（API Key）' : ''}
                <span className="block text-[11px] text-[var(--lg-text-3)]">{accessReason(subject)}</span>
                {subject.writeMode && subject.level !== 'none' && subject.level !== 'viewer' && (
                  <span className="block text-[11px] text-[var(--lg-text-3)]">写入方式：{KEY_WRITE_MODES[subject.writeMode]}</span>
                )}
              </span>
              <span className="shrink-0 font-medium text-[var(--lg-text)]">{ACCESS_LEVELS[subject.level]}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-1.5 text-[11px] text-[var(--lg-text-3)]">
        按已保存的设置计算。
        {subjects && '名单含空间成员和本页授权对象，不含公开访问者和只在父页面授权的对象。API Key 还受授权范围和路径范围限制。'}
      </p>
    </section>
  );
}

function PagePermissionDialog({
  space,
  spaceName,
  node,
  onClose,
}: {
  space: string;
  spaceName: string;
  node: PageActionNode;
  onClose: () => void;
}) {
  const [accessMode, setAccessMode] = useState<PageAccessMode>('inherit');
  const [grants, setGrants] = useState<PagePermissionGrantState[]>([]);
  const [effective, setEffective] = useState<EffectiveAccess | null>(null);
  const [candidates, setCandidates] = useState<GrantCandidate[] | null>(null);
  const [grantSelf, setGrantSelf] = useState<Parameters<typeof locksSelfOut>[0] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const manager = !effective || effective.viewer.level === 'manager';
  const restricted = accessMode === 'restricted';

  useEffect(() => {
    if (!node.id) {
      setLoading(false);
      setLoadError('当前页面缺少稳定 ID，请刷新后重试');
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoaded(false);
    setLoadError(null);
    void api<{
      accessMode: PageAccessMode;
      grants: PagePermissionGrantState[];
      effective?: EffectiveAccess;
      candidates?: GrantCandidate[] | null;
      self?: Parameters<typeof locksSelfOut>[0] | null;
    }>(
      `/api/admin/doc/permissions?space=${encodeURIComponent(space)}&documentId=${encodeURIComponent(node.id)}`,
    )
      .then((result) => {
        if (cancelled) return;
        setAccessMode(result.accessMode);
        setGrants(result.grants ?? []);
        setEffective(result.effective ?? null);
        setCandidates(result.candidates ?? null);
        setGrantSelf(result.self ?? null);
        setLoaded(true);
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) setLoadError((err as Error).message || '读取页面权限失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [node.id, space, attempt]);

  function updateGrant(index: number, patch: Partial<PagePermissionGrantState>) {
    setGrants((current) => current.map((grant, position) => (position === index ? { ...grant, ...patch } : grant)));
  }

  async function save() {
    if (!node.id || !loaded) return;
    if (restricted && grants.some((grant) => !grant.subjectId)) {
      setError('请为每条授权选择对象，或移除空白行');
      return;
    }
    if (grants.some((grant) => grant.expiresOn && grant.expiresOn < todayInputValue())) {
      setError('到期日不能早于今天');
      return;
    }
    if (grantSelf && locksSelfOut(grantSelf, accessMode, grants)) {
      setError(SELF_LOCKOUT_MESSAGE);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api(`/api/admin/doc/permissions?space=${encodeURIComponent(space)}&documentId=${encodeURIComponent(node.id)}`, 'PUT', {
        accessMode,
        grants: grants.map(({ subjectType, subjectId, role, expiresOn }) => ({
          subjectType,
          subjectId,
          role,
          ...(expiresOn === undefined ? {} : { expiresAt: expiresOn ? endOfDayIso(expiresOn) : null }),
        })),
      });
      toast.success('页面权限已保存');
      onClose();
    } catch (err) {
      setError(
        err instanceof ApiError && err.body.reasons?.includes('self_lockout')
          ? SELF_LOCKOUT_MESSAGE
          : err instanceof ApiError && err.body.error === 'bad_request'
            ? '有授权对象不是本空间成员或可用的 API Key，请移除该行后再保存。'
            : (err as Error).message || '保存页面权限失败',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalDialog
      labelledBy="page-permission-title"
      className="max-w-[600px]"
      view={loading ? 'loading' : loaded ? 'ready' : 'failed'}
      busy={busy}
      onClose={onClose}
      onSubmit={() => void save()}
    >
      <div className="mb-5">
        <div className="text-[11px] text-[var(--lg-text-3)]">页面权限 · {spaceName}</div>
        <h2 id="page-permission-title" className="mt-1 text-[17px] font-semibold text-[var(--lg-text)]">
          {node.name}
        </h2>
        <p className="mt-1 break-all text-[12.5px] text-[var(--lg-text-2)]">{node.path}</p>
      </div>

      {loading ? (
        <p className="rounded-[10px] bg-[var(--lg-accent-soft)] px-3 py-3 text-[12.5px] text-[var(--lg-text-2)]">正在读取当前权限…</p>
      ) : !loaded ? (
        <div role="alert" className="rounded-[10px] bg-[var(--lg-red-soft)] px-3 py-3 text-[12.5px] text-[var(--lg-text)]">
          <p>没能读取本页的权限设置，为免误改，暂不显示表单。</p>
          {loadError && <p className="mt-1 text-[12px] text-[var(--lg-text-2)]">{loadError}</p>}
        </div>
      ) : (
        <>
          {effective && <EffectiveAccessSummary effective={effective} />}
          {!manager && <p className="mb-3 text-[12px] text-[var(--lg-text-2)]">只有本页的管理者能修改权限。</p>}
          <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
            访问模式
            <select
              aria-label="页面访问模式"
              className="lg-input"
              disabled={!manager}
              value={accessMode}
              onChange={(event) => setAccessMode(event.target.value as PageAccessMode)}
              data-autofocus
            >
              <option value="inherit">继承（跟随父页面和空间权限）</option>
              <option value="restricted">仅限下方授权对象</option>
            </select>
          </label>

          <div className="mt-4 flex items-center justify-between gap-3">
            <div>
              <div className="text-[12px] font-medium text-[var(--lg-text)]">页面授权</div>
              <p className="mt-0.5 text-[11.5px] text-[var(--lg-text-3)]">用户或 API Key 的权限不能超过其空间和路径范围。</p>
            </div>
            <button
              type="button"
              disabled={!manager || !restricted}
              className="lg-btn lg-btn-sm shrink-0"
              onClick={() =>
                setGrants((current) => [...current, { subjectType: 'user', subjectId: '', role: 'viewer', expiresOn: '' }])
              }
            >
              添加授权
            </button>
          </div>

          <fieldset disabled={!manager} className="mt-3 min-w-0 space-y-2">
            {!restricted ? (
              <p className="rounded-[10px] border border-dashed border-[var(--lg-border)] px-3 py-3 text-[12px] leading-relaxed text-[var(--lg-text-3)]">
                继承模式下单独授权不起作用。要指定谁能访问，请先把访问模式改为“仅限下方授权对象”。
                {grants.length > 0 && `保存后会清除本页原有的 ${grants.length} 条单独授权。`}
              </p>
            ) : grants.length === 0 ? (
              <p className="rounded-[10px] border border-dashed border-[var(--lg-border)] px-3 py-3 text-[12px] text-[var(--lg-text-3)]">暂无单独授权对象</p>
            ) : (
              grants.map((grant, index) => {
                const options = (candidates ?? []).filter((item) => item.subjectType === grant.subjectType);
                const unlisted = grant.subjectId !== '' && !options.some((item) => item.subjectId === grant.subjectId);
                return (
                <div key={index} className="grid gap-2 rounded-[10px] border border-[var(--lg-border)] p-2.5 sm:grid-cols-[104px_minmax(0,1fr)_144px_auto] sm:items-center">
                  <select
                    aria-label={`授权对象类型 ${index + 1}`}
                    className="lg-input !py-1.5 text-[12px]"
                    value={grant.subjectType}
                    onChange={(event) =>
                      updateGrant(index, {
                        subjectType: event.target.value as PagePermissionSubjectType,
                        subjectId: '',
                        expiresAt: null,
                        expiresOn: '',
                      })
                    }
                  >
                    <option value="user">成员</option>
                    <option value="api_key">API Key</option>
                  </select>
                  <select
                    aria-label={`授权对象 ${index + 1}`}
                    className="lg-input !py-1.5 text-[12px]"
                    value={grant.subjectId}
                    onChange={(event) =>
                      updateGrant(index, { subjectId: event.target.value, expiresAt: null, expiresOn: grant.expiresOn ?? '' })
                    }
                  >
                    <option value="" disabled>
                      {options.length === 0
                        ? '没有可选对象'
                        : grant.subjectType === 'user'
                          ? '选择成员…'
                          : '选择 API Key…'}
                    </option>
                    {unlisted && (
                      <option value={grant.subjectId}>
                        {grant.subjectId}
                        {candidates ? '（不在本空间或已停用）' : ''}
                      </option>
                    )}
                    {options.map((item) => (
                      <option
                        key={item.subjectId}
                        value={item.subjectId}
                        disabled={grants.some(
                          (other, position) =>
                            position !== index &&
                            other.subjectType === item.subjectType &&
                            other.subjectId === item.subjectId,
                        )}
                      >
                        {item.label}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label={`授权角色 ${index + 1}`}
                    className="lg-input !py-1.5 text-[12px]"
                    value={grant.role}
                    onChange={(event) => updateGrant(index, { role: event.target.value as PagePermissionRole })}
                  >
                    <option value="viewer">可查看</option>
                    <option value="editor">可编辑</option>
                    <option value="manager">可管理</option>
                  </select>
                  <button
                    type="button"
                    aria-label={`移除授权 ${index + 1}`}
                    className="lg-btn lg-btn-sm !text-[var(--lg-red)]"
                    onClick={() => setGrants((current) => current.filter((_, position) => position !== index))}
                  >
                    移除
                  </button>
                  <GrantExpiryField
                    label={`授权到期日 ${index + 1}`}
                    expiresAt={grant.expiresAt}
                    value={grant.expiresOn}
                    onChange={(expiresOn) => updateGrant(index, { expiresOn })}
                  />
                </div>
                );
              })
            )}
          </fieldset>
        </>
      )}

      {error && <p className="mt-3 text-[12px] text-[var(--lg-red)]">{error}</p>}
      <div className="mt-5 flex justify-end gap-2.5">
        <button type="button" className="lg-btn" onClick={onClose} disabled={busy}>
          {loading || loaded ? '取消' : '关闭'}
        </button>
        {loading || loaded ? (
          <PrimaryActionButton type="submit" loading={busy} disabled={!loaded || !manager}>
            保存权限
          </PrimaryActionButton>
        ) : (
          node.id && (
            <button type="button" className="lg-btn" data-autofocus onClick={() => setAttempt((count) => count + 1)}>
              重试
            </button>
          )
        )}
      </div>
    </ModalDialog>
  );
}

/** Two-Zone Fumadocs Architectural Shell: borderless warm-snow/obsidian sidebar + unified workspace sheet. */
export function AppShell({
  tree,
  rendered,
  initialUser,
  spaces: initialSpaces = [],
  treesBySpace = {},
  signaturesBySpace = {},
  initialSky = false,
  children,
}: {
  tree: NavNode[];
  rendered: string;
  initialUser?: SessionUser | null;
  spaces?: SpaceNavItem[];
  treesBySpace?: Record<string, NavNode[]>;
  signaturesBySpace?: Record<string, string>;
  initialSky?: boolean;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const { openSearch } = useShell();
  const sky = useIsSky(initialSky);
  const session = useSessionState(initialUser);
  const activeUser = session ? session.user : (initialUser ?? null);
  const canCreateSpace = activeUser ? isAdminRole(activeUser.role) : false;

  const [collapsed, setCollapsed] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const { open: assetsOpen, insertHandler } = useAssetDrawerState();
  const [spaces, setSpaces] = useState<SpaceNavItem[]>(initialSpaces);
  const [pagePreferences, setPagePreferences] = useState<PagePreferences>(() => emptyPagePreferences());
  const rememberedSpace = useRememberedSpace();

  useEffect(() => {
    setPagePreferences(readPagePreferences());
    setCollapsed(readSidebarCollapsed());
  }, []);

  const collapseSidebar = useCallback((next: boolean) => {
    setCollapsed(next);
    writeSidebarCollapsed(next);
  }, []);

  const updatePagePreferences = useCallback((update: (previous: PagePreferences) => PagePreferences) => {
    setPagePreferences((previous) => {
      const next = update(previous);
      if (next !== previous) writePagePreferences(next);
      return next;
    });
  }, []);

  useEffect(() => {
    setSpaces(initialSpaces);
  }, [initialSpaces]);

  const knownSlugs = useMemo(() => spaces.map((item) => item.slug), [spaces]);

  // Sync `?space=` query parameter into rememberedSpace for non-space-prefixed routes (`/keys`, `/playground`).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const paramSpace = new URLSearchParams(window.location.search).get('space')?.trim().toLowerCase();
    if (paramSpace && (knownSlugs.length === 0 || knownSlugs.includes(paramSpace))) {
      setRememberedSpace(paramSpace);
    }
  }, [pathname, knownSlugs]);

  const routeSpace = useMemo(
    () => extractSpaceFromPathname(pathname, knownSlugs),
    [pathname, knownSlugs],
  );

  useEffect(() => {
    if (routeSpace) {
      setRememberedSpace(routeSpace);
    }
  }, [routeSpace]);

  const activeSpace = useMemo(() => {
    if (routeSpace) return routeSpace;
    if (knownSlugs.includes(rememberedSpace)) return rememberedSpace;
    if (knownSlugs.includes(DEFAULT_SPACE_SLUG)) return DEFAULT_SPACE_SLUG;
    return knownSlugs[0] ?? DEFAULT_SPACE_SLUG;
  }, [knownSlugs, rememberedSpace, routeSpace]);

  const activeTree = treesBySpace[activeSpace] ?? (activeSpace === DEFAULT_SPACE_SLUG ? tree : []);
  useEffect(() => {
    publishPageIcons({ [DEFAULT_SPACE_SLUG]: tree, ...treesBySpace });
  }, [tree, treesBySpace]);
  const activeSignature =
    signaturesBySpace[activeSpace] ?? (activeSpace === DEFAULT_SPACE_SLUG ? rendered : '');
  const activePages = useMemo(() => collectPageNodes(activeTree), [activeTree]);
  const activeSpaceName = spaces.find((item) => item.slug === activeSpace)?.name || activeSpace;
  const openPage = useMemo(() => activePages.find((page) => isOpenPage(pathname, page.url)), [activePages, pathname]);
  const favoritePages = useMemo(
    () => activePages.filter((page) => isFavoritePage(pagePreferences, activeSpace, page)),
    [activePages, activeSpace, pagePreferences],
  );
  const recentPages = useMemo(
    () =>
      visibleRecentPages(
        pagePreferences.recent,
        activeSpace,
        activePages,
        (page) => page === openPage || favoritePages.includes(page),
      ),
    [activePages, activeSpace, favoritePages, openPage, pagePreferences.recent],
  );

  useEffect(() => {
    updatePagePreferences((previous) => adoptFavoriteIds(previous, activeSpace, activePages));
  }, [activePages, activeSpace, updatePagePreferences]);
  const breadcrumbs = useMemo(
    () => findPageCrumbs(activeTree, pathname),
    [activeTree, pathname],
  );

  const canWriteActiveSpace = useMemo(() => {
    if (!activeUser) return false;
    if (activeUser.role === 'owner') return true;
    const item = spaces.find((s) => s.slug === activeSpace);
    const role = item?.myRole;
    return role === 'owner' || role === 'admin' || role === 'editor';
  }, [activeSpace, activeUser, spaces]);

  const handleQuickCreate = useCallback(() => {
    router.push(`/edit/${encodeURIComponent(activeSpace)}?new=1&from=${encodeURIComponent(pathname)}`);
  }, [activeSpace, pathname, router]);

  const handleCreateChild = useCallback(
    (node: PageActionNode) => {
      if (!node.id) {
        toast.error('当前页面缺少稳定 ID，请刷新后重试');
        return;
      }
      setMobileOpen(false);
      router.push(
        `/edit/${encodeURIComponent(activeSpace)}?new=1&parentId=${encodeURIComponent(node.id)}&from=${encodeURIComponent(pathname)}`,
      );
    },
    [activeSpace, pathname, router],
  );

  const isFavorite = useCallback(
    (node: PageLinkNode) => isFavoritePage(pagePreferences, activeSpace, node),
    [activeSpace, pagePreferences],
  );

  const handleToggleFavorite = useCallback(
    (node: PageLinkNode) => {
      updatePagePreferences((previous) => toggleFavorite(previous, activeSpace, node));
    },
    [activeSpace, updatePagePreferences],
  );

  const handlePageOpen = useCallback(
    (node: PageLinkNode) => {
      updatePagePreferences((previous) =>
        rememberRecentPage(previous, {
          space: activeSpace,
          path: node.path,
          name: node.name,
          url: node.url,
          ...(node.id ? { id: node.id } : {}),
        }),
      );
    },
    [activeSpace, updatePagePreferences],
  );

  useEffect(() => {
    if (openPage) handlePageOpen(openPage);
  }, [handlePageOpen, openPage]);

  const handleToggleFolder = useCallback(
    (key: string, open: boolean) => {
      updatePagePreferences((previous) => ({
        ...previous,
        folders: { ...previous.folders, [key]: open },
      }));
    },
    [updatePagePreferences],
  );

  const [pageAction, setPageAction] = useState<{
    action: PageActionKind;
    node: PageActionNode;
    initialParentId?: string | null;
    initialPlacement?: Partial<{ beforeId: string; afterId: string }>;
  } | null>(null);

  const handlePageAction = useCallback((action: PageActionKind, node: PageActionNode) => {
    setMobileOpen(false);
    setPageAction({ action, node });
  }, []);

  const treeIndex = useMemo(() => indexTree(activeTree), [activeTree]);

  const reorderPage = useCallback(
    async (node: PageActionNode, placement: TreePlacement) => {
      try {
        await api('/api/admin/doc', 'PATCH', {
          space: activeSpace,
          from: node.path,
          to: node.path,
          ...placement,
          ...(node.version === undefined ? {} : { expectedVersion: node.version }),
        });
        toast.success('已调整顺序');
      } catch (error) {
        const code = error instanceof ApiError ? error.body.error : undefined;
        toast.error(
          code === 'version_conflict' || code === 'not_found'
            ? '目录已被其他人改动，已刷新，请再试一次。'
            : (error as Error).message || '调整顺序失败',
        );
      }
      router.refresh();
    },
    [activeSpace, router],
  );

  const handleTreeDrop = useCallback(
    (node: PageActionNode, plan: TreeDropPlan) => {
      if (plan.type === 'reorder') {
        void reorderPage(node, 'beforeId' in plan ? { beforeId: plan.beforeId } : { afterId: plan.afterId });
        return;
      }
      setMobileOpen(false);
      setPageAction({
        action: 'move',
        node,
        initialParentId: plan.parentId,
        initialPlacement: plan.beforeId ? { beforeId: plan.beforeId } : plan.afterId ? { afterId: plan.afterId } : undefined,
      });
    },
    [reorderPage],
  );

  const sidebarTreeActions = useMemo<SidebarTreeActions>(
    () => ({
      onStep: (node, placement) => void reorderPage(node, placement),
      onFolderAction: (action, folder) => {
        setMobileOpen(false);
        if (action === 'child') {
          router.push(
            `/edit/${encodeURIComponent(activeSpace)}?new=1&folder=${encodeURIComponent(folder.path)}&from=${encodeURIComponent(pathname)}`,
          );
          return;
        }
        createFolderHome(activeSpace, folder.path, folder.name).then(
          () => {
            toast.success('已创建目录首页', { description: '链接不变，现在可以像普通页面一样编辑、移动和设置权限。' });
            router.refresh();
          },
          (error: Error) => toast.error(error.message),
        );
      },
    }),
    [activeSpace, pathname, reorderPage, router],
  );

  useEffect(() => {
    setMobileOpen(false);
  }, [pathname]);

  const drawerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!mobileOpen) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const drawer = drawerRef.current;
    (drawer?.querySelector<HTMLElement>('[aria-label="关闭导航抽屉"]') ?? drawer)?.focus();
    const desktop = window.matchMedia('(min-width: 1024px)');
    const closeOnDesktop = () => {
      if (desktop.matches) setMobileOpen(false);
    };
    desktop.addEventListener('change', closeOnDesktop);
    return () => {
      desktop.removeEventListener('change', closeOnDesktop);
      // A dialog or the search opened from the drawer keeps the focus.
      const other = document.querySelector('[role="dialog"]:not([data-mobile-drawer]), [role="alertdialog"]');
      if (opener?.isConnected && !other) opener.focus();
    };
  }, [mobileOpen]);

  useEffect(() => {
    if (typeof document === 'undefined' || !mobileOpen) return;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [mobileOpen]);

  const handleSpaceCreated = useCallback((created: SpaceSummary) => {
    setSpaces((prev) => {
      if (prev.some((item) => item.slug === created.slug)) return prev;
      const next: SpaceNavItem[] = [
        ...prev,
        {
          id: created.id,
          slug: created.slug,
          name: created.name,
          description: created.description,
          visibility: created.visibility,
          allowMcpWrite: created.allowMcpWrite,
          myRole: created.myRole,
          canManage: created.canManage,
        },
      ];
      next.sort((a, b) => {
        if (a.slug === DEFAULT_SPACE_SLUG) return -1;
        if (b.slug === DEFAULT_SPACE_SLUG) return 1;
        return a.slug.localeCompare(b.slug);
      });
      return next;
    });
  }, []);

  function handleToggleSidebar() {
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      setMobileOpen((v) => !v);
    } else {
      collapseSidebar(!collapsed);
    }
  }

  return (
    <SkyShellContext value={sky ? { user: activeUser, needsSetup: Boolean(session?.needsSetup) } : null}>
    <SidebarTreeActionsContext value={sidebarTreeActions}>
    <PageTreeDndProvider space={activeSpace} index={treeIndex} canWrite={canWriteActiveSpace} onDrop={handleTreeDrop}>
    <div className="flex min-h-dvh w-full bg-[var(--lg-canvas)]">
      <LiveSync rendered={activeSignature} spaceSlug={activeSpace} />

      {/* Left Zone: Borderless Architectural Sidebar directly on #F5F5F4 / #090A0D canvas */}
      <aside
        aria-label="文档目录"
        inert={collapsed}
        className={`hidden shrink-0 transition-[width,opacity] duration-200 lg:block ${
          collapsed ? 'w-0 overflow-hidden opacity-0' : 'w-[264px] opacity-100'
        }`}
      >
        <div className="sticky top-0 h-dvh w-[264px]">
          <SidebarBody
            spaces={spaces}
            activeSpace={activeSpace}
            canCreateSpace={canCreateSpace}
            tree={activeTree}
            pathname={pathname}
            onSearch={openSearch}
            onClose={() => collapseSidebar(true)}
            onSpacesSync={setSpaces}
            onSpaceCreated={handleSpaceCreated}
            onQuickCreate={handleQuickCreate}
            onPageOpen={handlePageOpen}
            onToggleFavorite={handleToggleFavorite}
            isFavorite={isFavorite}
            expandedFolders={pagePreferences.folders}
            onToggleFolder={handleToggleFolder}
            recentPages={recentPages}
            favoritePages={favoritePages}
            canWrite={canWriteActiveSpace}
            onPageAction={handlePageAction}
            onCreateChild={handleCreateChild}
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
              ref={drawerRef}
              role="dialog"
              aria-modal="true"
              data-mobile-drawer
              aria-label="移动端文档目录"
              tabIndex={-1}
              onKeyDown={(event) => keepDrawerKeys(event, () => setMobileOpen(false))}
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={APPLE_SPRING}
              className="lg-mobile-drawer fixed inset-y-0 left-0 z-50 border-r border-[var(--lg-border)] bg-[var(--lg-canvas)] shadow-[var(--lg-shadow-float)] outline-none lg:hidden"
            >
              <PageTreeDragOff>
              <SidebarBody
                spaces={spaces}
                activeSpace={activeSpace}
                canCreateSpace={canCreateSpace}
                tree={activeTree}
                pathname={pathname}
                onSearch={openSearch}
                onClose={() => setMobileOpen(false)}
                onSpacesSync={setSpaces}
                onSpaceCreated={handleSpaceCreated}
                onQuickCreate={handleQuickCreate}
                onPageOpen={handlePageOpen}
                onToggleFavorite={handleToggleFavorite}
                isFavorite={isFavorite}
                expandedFolders={pagePreferences.folders}
                onToggleFolder={handleToggleFolder}
                recentPages={recentPages}
                favoritePages={favoritePages}
                canWrite={canWriteActiveSpace}
                onPageAction={handlePageAction}
                onCreateChild={handleCreateChild}
                isMobile
              />
              </PageTreeDragOff>
            </motion.aside>
          </>
        )}
      </AnimatePresence>

      {/* Right Zone: Single Unified Architectural Workspace Sheet */}
      <div data-sky="stage" inert={mobileOpen} className="flex min-w-0 flex-1 flex-col p-2 sm:p-3 lg:ps-1">
        <div className="lg-sheet flex min-h-[calc(100dvh-16px)] flex-1 flex-col sm:min-h-[calc(100dvh-24px)]">
          {sky ? (
            <SkyTopBar
              onToggleSidebar={handleToggleSidebar}
              onSearch={() => openSearch()}
              onToggleAssets={toggleAssetDrawer}
              assetsOpen={assetsOpen}
              sidebarCollapsed={collapsed}
              signedIn={Boolean(activeUser)}
              activeSpace={activeSpace}
              knownSpaces={knownSlugs}
              breadcrumbs={breadcrumbs}
            />
          ) : (
          <TopIsland
            onToggleSidebar={handleToggleSidebar}
            onSearch={() => openSearch()}
            onToggleAssets={toggleAssetDrawer}
            assetsOpen={assetsOpen}
            sidebarCollapsed={collapsed}
            initialUser={initialUser}
            activeSpace={activeSpace}
            activeSpaceName={activeSpaceName}
            knownSpaces={knownSlugs}
          />
          )}
          <main
            className={`flex min-w-0 flex-1 flex-col transition-[padding] duration-200 ${
              assetsOpen ? 'xl:pe-[380px]' : ''
            }`}
          >
            {children}
            {sky && pathname.startsWith('/docs/') && <SkyAskBar onSubmit={openSearch} />}
          </main>
        </div>
      </div>

      {pageAction && (
        pageAction.action === 'permissions' ? (
          <PagePermissionDialog
            space={activeSpace}
            spaceName={activeSpaceName}
            node={pageAction.node}
            onClose={() => setPageAction(null)}
          />
        ) : (
          <PageActionDialog
            space={activeSpace}
            tree={activeTree}
            action={pageAction.action}
            node={pageAction.node}
            initialParentId={pageAction.initialParentId}
            initialPlacement={pageAction.initialPlacement}
            onClose={() => setPageAction(null)}
            onCompleted={({ nextPath, title, deleted }) => {
              const currentPage = pageAction.node;
              updatePagePreferences((previous) => {
                if (deleted) return forgetPage(previous, activeSpace, currentPage);
                const fromKey = pagePreferenceKey(activeSpace, currentPage.path);
                const isCurrent = (item: RecentPagePreference) =>
                  item.id && currentPage.id ? item.id === currentPage.id : pagePreferenceKey(item.space, item.path) === fromKey;
                if (title) {
                  return {
                    ...previous,
                    recent: previous.recent.map((item) => (isCurrent(item) ? { ...item, name: title } : item)),
                  };
                }
                if (!nextPath) return previous;
                const toKey = pagePreferenceKey(activeSpace, nextPath);
                return {
                  ...previous,
                  favorites: previous.favorites.map((item) => (item === fromKey ? toKey : item)),
                  recent: previous.recent.map((item) =>
                    isCurrent(item) ? { ...item, path: nextPath, url: docsPathForDocument(activeSpace, nextPath) } : item,
                  ),
                };
              });
              const editedPath = `/edit${currentPage.url.replace(/^\/docs/, '')}`;
              setPageAction(null);
              if (nextPath) {
                // Other pages stay put: a moved descendant is redirected by the server on refresh.
                const target = pathAfterLinkChange(pathname, currentPage, activeSpace, nextPath);
                if (target) router.push(target);
                else router.refresh();
              } else if (deleted && pathname === editedPath) {
                router.push(`/edit/${encodeURIComponent(activeSpace)}`);
              } else if (deleted && pathname === currentPage.url) {
                router.replace(pageAfterDelete(activeTree, activeSpace, currentPage));
                router.refresh();
              } else {
                router.refresh();
              }
            }}
          />
        )
      )}

      <AssetDrawer
        open={assetsOpen}
        onClose={closeAssetDrawer}
        spaceSlug={activeSpace}
        canWrite={canWriteActiveSpace}
        onInsertMarkdown={insertHandler}
      />
    </div>
    </PageTreeDndProvider>
    </SidebarTreeActionsContext>
    </SkyShellContext>
  );
}
