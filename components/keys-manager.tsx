'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  shift,
  useClick,
  useDismiss,
  useFloating,
  useInteractions,
  useRole,
} from '@floating-ui/react';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  type SortingState,
  useReactTable,
} from '@tanstack/react-table';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  EyeOff,
  KeyRound,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Sparkles,
  Terminal,
  TerminalSquare,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { isAdminRole, isOwnerRole, type ApiKeyWriteMode } from '@/lib/auth/types';
import { ApiError, api, copyPendingText, copyText, formatTime } from '@/lib/client/api';
import { setPlaygroundKey } from '@/lib/client/key-store';
import { editablePathPrefixes, spacesWithoutPaths, toggleSpacePrefixes } from '@/lib/client/key-paths';
import { loadKeyToken, readStoredKeyTokens, uploadStoredKeyTokens } from '@/lib/client/key-token-store';
import { useSessionState } from '@/lib/client/session';
import {
  DEFAULT_SPACE_SLUG,
  fetchSpaces,
  type SpaceNavItem,
} from '@/lib/client/spaces';
import { refreshStats } from '@/lib/client/stats';
import { TEAM_HREF } from '@/lib/client/team-links';
import { KeyGovernanceDialog } from './key-governance-actions';
import { ConnectPanel } from './connect-panel';
import { SpaceVisibilityIcon } from './space-switcher';
import {
  APPLE_SPRING,
  IOSSwitch,
  PrimaryActionButton,
  SegmentedControl,
} from './ui/liquid-primitives';

interface Key {
  id: string;
  userId: string;
  userName?: string;
  name: string;
  hint: string;
  scopes: string[];
  pathPrefixes: string[];
  spaceIds?: string[];
  spaceSlugs?: string[];
  writeMode?: ApiKeyWriteMode;
  /** Folders and pages a proposal-mode key may write directly right now. */
  directWrites?: number;
  recoverable: boolean;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
  rotatedAt?: string;
  expiresAt?: string;
  expired?: boolean;
  pendingRotation?: boolean;
}

const scopeHelp = [
  { id: 'read', title: 'READ', desc: '读取与搜索' },
  { id: 'write', title: 'WRITE', desc: '新建与修改' },
  { id: 'tree', title: 'TREE', desc: '移动与排序' },
  { id: 'delete', title: 'DELETE', desc: '软删除' },
  { id: 'admin', title: 'ADMIN', desc: '全部权限' },
];

const showPrefix = (prefix: string) => (prefix ? `${prefix}/*` : '*');

const canWrite = (scopes: string[]) => scopes.some((scope) => scope !== 'read');

/** Why a key's write scopes would be refused in a space, before anyone calls it. */
export function spaceWriteBlock(
  space: Pick<SpaceNavItem, 'allowMcpWrite' | 'myRole'>,
  checkOwnRole: boolean,
): { label: string; reason: string } | null {
  if (!space.allowMcpWrite) return { label: 'MCP 只读', reason: '这个空间关闭了 MCP 写入，Key 只能读取' };
  if (checkOwnRole && (space.myRole === null || space.myRole === 'viewer')) {
    return { label: '你只读', reason: '你在这个空间只有阅读权限，Key 的写入会被拒绝' };
  }
  return null;
}

type KeyLifetimeOption = '30' | '90' | '365' | 'never';

const KEY_LIFETIME_OPTIONS: { id: KeyLifetimeOption; label: string }[] = [
  { id: '30', label: '30 天' },
  { id: '90', label: '90 天' },
  { id: '365', label: '1 年' },
  { id: 'never', label: '永不过期' },
];

const formatDate = (iso: string) => new Date(iso).toLocaleDateString('zh-CN');

interface RowMenuItem {
  label: string;
  icon: React.ReactNode;
  onSelect: () => void;
  title?: string;
}

/** Keeps the key actions on screen while a narrow window scrolls the table sideways. */
const STICKY_ACTIONS =
  'sm:sticky sm:right-0 sm:z-[1] sm:w-px sm:bg-[var(--lg-sheet)] sm:shadow-[-12px_0_12px_-12px_rgba(0,0,0,0.28)]';
/* The subtle tint is translucent, so it goes over the opaque sheet instead of replacing it. */
const STICKY_ACTIONS_HEAD = `${STICKY_ACTIONS} sm:[background-image:linear-gradient(var(--lg-surface-subtle),var(--lg-surface-subtle))]`;
const STICKY_ACTIONS_CELL = `${STICKY_ACTIONS} sm:group-hover:[background-image:linear-gradient(var(--lg-surface-subtle),var(--lg-surface-subtle))]`;

function RowActionsMenu({ label, disabled, items }: { label: string; disabled?: boolean; items: RowMenuItem[] }) {
  const prefersReducedMotion = useReducedMotion();
  const [open, setOpen] = useState(false);

  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: 'bottom-end',
    whileElementsMounted: autoUpdate,
    middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 })],
  });

  const click = useClick(context);
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: 'menu' });
  const { getReferenceProps, getFloatingProps } = useInteractions([click, dismiss, role]);

  const transition = prefersReducedMotion ? { duration: 0.01 } : APPLE_SPRING;

  return (
    <>
      <button
        ref={refs.setReference}
        type="button"
        disabled={disabled}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="menu"
        className="lg-btn lg-btn-icon !h-7 !w-7 shrink-0 text-[var(--lg-text-2)] hover:text-[var(--lg-text)]"
        {...getReferenceProps()}
      >
        <MoreHorizontal className="h-4 w-4" strokeWidth={1.9} />
      </button>

      <FloatingPortal>
        <AnimatePresence>
          {open && (
            <div ref={refs.setFloating} style={floatingStyles} className="z-[65]" {...getFloatingProps()}>
              <motion.div
                initial={{ opacity: 0, y: -4, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -3, scale: 0.98 }}
                transition={transition}
                className="lg-float w-[164px] !rounded-[14px] p-1.5"
              >
                {items.map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    role="menuitem"
                    disabled={disabled}
                    title={item.title}
                    onClick={() => {
                      setOpen(false);
                      item.onSelect();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-[9px] px-2.5 py-2 text-start text-[12.5px] font-medium text-[var(--lg-text-2)] transition-colors hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)] disabled:opacity-45"
                  >
                    {item.icon}
                    <span className="whitespace-nowrap">{item.label}</span>
                  </button>
                ))}
              </motion.div>
            </div>
          )}
        </AnimatePresence>
      </FloatingPortal>
    </>
  );
}

const columnHelper = createColumnHelper<Key>();

const FALLBACK_MAIN_SPACE: SpaceNavItem = {
  id: 'space_main',
  slug: DEFAULT_SPACE_SLUG,
  name: 'Main',
  description: '',
  visibility: 'public',
  allowMcpWrite: true,
  myRole: null,
  canManage: false,
};

export function KeysManager({ initialSpaces }: { initialSpaces?: SpaceNavItem[] } = {}) {
  const session = useSessionState();
  const currentUser = session?.user ?? null;
  const isAdmin = currentUser ? isAdminRole(currentUser.role) : false;

  const [spaces, setSpaces] = useState<SpaceNavItem[]>(
    initialSpaces && initialSpaces.length > 0 ? initialSpaces : [FALLBACK_MAIN_SPACE],
  );
  const [selectedSpaceIds, setSelectedSpaceIds] = useState<string[]>(() => {
    const list = initialSpaces && initialSpaces.length > 0 ? initialSpaces : [FALLBACK_MAIN_SPACE];
    const main = list.find((s) => s.slug === DEFAULT_SPACE_SLUG) ?? list[0];
    return main ? [main.id] : ['space_main'];
  });
  const [keys, setKeys] = useState<Key[]>([]);
  const [name, setName] = useState('Claude Code');
  const [prefixes, setPrefixes] = useState('*');
  const [scopes, setScopes] = useState<string[]>(['read']);
  const [writeMode, setWriteMode] = useState<ApiKeyWriteMode>('propose');
  const [lifetime, setLifetime] = useState<KeyLifetimeOption>('365');
  // `manual` marks an existing key shown for selecting by hand because the clipboard refused the write.
  const [issued, setIssued] = useState<{ token: string; key: Key; manual?: boolean } | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  // Copies left in this browser by older versions that the server has not taken over yet.
  const [localTokens, setLocalTokens] = useState<Record<string, string>>({});
  const [copiedKeyId, setCopiedKeyId] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [governing, setGoverning] = useState<{ action: 'rotate' | 'transfer'; key: Key } | null>(null);
  useEffect(() => {
    if (!confirming) return;
    const timer = setTimeout(() => setConfirming(null), 4000);
    return () => clearTimeout(timer);
  }, [confirming]);
  const [sorting, setSorting] = useState<SortingState>([{ id: 'createdAt', desc: true }]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setKeys((await api<{ keys: Key[] }>('/api/admin/keys')).keys);
  }, []);
  useEffect(() => {
    load().catch((error) => toast.error((error as Error).message));
  }, [load]);

  useEffect(() => {
    const userId = currentUser?.id;
    setIssued(null);
    setLocalTokens(userId ? readStoredKeyTokens(userId) : {});
    if (!userId) return;
    let active = true;
    uploadStoredKeyTokens(userId, (id, token) => api('/api/admin/keys/secret', 'PUT', { id, token }))
      .then(async ({ uploaded, remaining }) => {
        if (uploaded > 0) await load();
        if (active) setLocalTokens(remaining);
      })
      .catch((error) => toast.error((error as Error).message));
    return () => {
      active = false;
    };
  }, [currentUser?.id, load]);

  useEffect(() => {
    let active = true;
    fetchSpaces()
      .then((list) => {
        if (!active || !Array.isArray(list) || list.length === 0) return;
        const navList: SpaceNavItem[] = list.map((s) => ({
          id: s.id,
          slug: s.slug,
          name: s.name,
          description: s.description,
          visibility: s.visibility,
          allowMcpWrite: s.allowMcpWrite,
          myRole: s.myRole,
          canManage: s.canManage,
        }));
        setSpaces(navList);
        setSelectedSpaceIds((prev) => {
          const valid = prev.filter((id) => navList.some((s) => s.id === id));
          if (valid.length > 0) return valid;
          const main = navList.find((s) => s.slug === DEFAULT_SPACE_SLUG) ?? navList[0];
          return main ? [main.id] : [];
        });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const spaceSlugById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of spaces) map.set(s.id, s.slug);
    return map;
  }, [spaces]);

  const current = keys.find((key) => key.id === selected && !key.revokedAt);
  const editingKey = keys.find((key) => key.id === editingId && !key.revokedAt);

  const beginEditKey = useCallback((key: Key) => {
    setEditingId(key.id);
    setName(key.name);
    setScopes(key.scopes);
    setWriteMode(key.writeMode === 'propose' ? 'propose' : 'direct');
    setPrefixes(editablePathPrefixes(key.pathPrefixes, key.spaceSlugs ?? []));
    setSelectedSpaceIds(key.spaceIds && key.spaceIds.length > 0 ? key.spaceIds : ['space_main']);
    window.setTimeout(() => document.getElementById('key-name')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 0);
  }, []);

  const resetKeyForm = useCallback(() => {
    setEditingId(null);
    setName('Claude Code');
    setScopes(['read']);
    setWriteMode('propose');
    setLifetime('365');
    setPrefixes('*');
    const main = spaces.find((space) => space.slug === DEFAULT_SPACE_SLUG) ?? spaces[0];
    setSelectedSpaceIds(main ? [main.id] : []);
  }, [spaces]);

  const copyKey = useCallback(async (key: Key) => {
    const token = loadKeyToken(key, localTokens);
    try {
      await copyPendingText(token);
      setCopiedKeyId(key.id);
      window.setTimeout(() => setCopiedKeyId((current) => (current === key.id ? null : current)), 1800);
      toast.success('Key 已复制到剪贴板', { description: key.name });
    } catch {
      try {
        setIssued({ token: await token, key, manual: true });
        toast.error('浏览器不允许写入剪贴板，请手动选中页面上显示的 Key');
      } catch (error) {
        toast.error(
          error instanceof ApiError && error.status === 422
            ? '服务端无法解密这份副本（BETTER_AUTH_SECRET 可能已更换）。Key 仍可使用，需要副本请重新签发。'
            : (error as Error).message,
        );
      }
    }
  }, [localTokens]);

  function toggleScope(id: string, next: boolean) {
    if (id === 'admin' && !isAdmin) return;
    setScopes((prev) => (next ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((item) => item !== id)));
  }

  function toggleSpace(spaceId: string) {
    const checked = !selectedSpaceIds.includes(spaceId);
    if (!checked && selectedSpaceIds.length <= 1) return;
    const slug = spaceSlugById.get(spaceId);
    if (slug) {
      const previousSlugs = selectedSpaceIds.flatMap((id) => spaceSlugById.get(id) ?? []);
      setPrefixes((prev) => toggleSpacePrefixes(prev, previousSlugs, slug, checked));
    }
    setSelectedSpaceIds((prev) => (checked ? [...prev, spaceId] : prev.filter((id) => id !== spaceId)));
  }

  const uncoveredSlugs = spacesWithoutPaths(
    prefixes,
    selectedSpaceIds.flatMap((id) => spaceSlugById.get(id) ?? []),
  );

  /* An admin editing someone else's key cannot tell that person's space roles from here. */
  const checkOwnRole = !editingKey || editingKey.userId === currentUser?.id;
  const writeBlockedSpaces = canWrite(scopes)
    ? spaces.filter((space) => selectedSpaceIds.includes(space.id) && spaceWriteBlock(space, checkOwnRole))
    : [];

  const revokeKey = useCallback(
    async (key: Key) => {
      if (confirming !== key.id) return setConfirming(key.id);
      try {
        await api('/api/admin/keys', 'DELETE', { id: key.id });
        if (issued?.key.id === key.id) setIssued(null);
        if (editingId === key.id) resetKeyForm();
        await Promise.all([load(), refreshStats()]);
        toast.success('Key 已吊销（即时生效）', { description: key.name });
      } catch (error) {
        toast.error((error as Error).message);
      } finally {
        setConfirming(null);
      }
    },
    [confirming, editingId, issued, load, resetKeyForm],
  );

  const dropLocalCopy = useCallback((id: string) => {
    setLocalTokens((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  const applyRotatedKey = useCallback(
    async (result: { token: string; key: Key }) => {
      dropLocalCopy(result.key.id);
      setIssued(result);
      setSelected(result.key.id);
      await load().catch((error) => toast.error((error as Error).message));
    },
    [dropLocalCopy, load],
  );

  const applyTransferredKey = useCallback(
    async (key: Key) => {
      dropLocalCopy(key.id);
      setIssued((prev) => (prev?.key.id === key.id ? null : prev));
      await Promise.all([load(), refreshStats()]).catch((error) => toast.error((error as Error).message));
    },
    [dropLocalCopy, load],
  );

  const columns = useMemo(
    () => [
      columnHelper.accessor('name', {
        header: 'Agent / 标识',
        cell: (info) => {
          const key = info.row.original;
          const revoked = Boolean(key.revokedAt);
          const isWriter = key.scopes.includes('write') || key.scopes.includes('admin');
          return (
            <div className="flex items-center gap-3">
              <span
                className={`grid h-8 w-8 shrink-0 place-items-center rounded-[9px] border ${
                  revoked
                    ? 'border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text-3)]'
                    : isWriter
                      ? 'border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text)]'
                      : 'border-transparent bg-[var(--lg-ink)] text-[var(--lg-ink-fg)]'
                }`}
              >
                {isWriter ? (
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={1.9} />
                ) : (
                  <Terminal className="h-3.5 w-3.5" strokeWidth={2} />
                )}
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate font-semibold text-[var(--lg-text)]">{key.name}</span>
                  {!revoked && !key.expired && <span className="lg-status-dot !h-1.5 !w-1.5" title="活跃中" />}
                  {!revoked && key.expired && (
                    <span className="lg-chip whitespace-nowrap !text-[10px]" data-tone="red">
                      已过期
                    </span>
                  )}
                  {!revoked && key.pendingRotation && (
                    <span className="lg-chip whitespace-nowrap !text-[10px]" data-tone="amber">
                      待负责人轮换
                    </span>
                  )}
                </div>
                <div className="lg-mono text-[11px] text-[var(--lg-text-3)]">{key.hint}…</div>
                {key.rotatedAt && (
                  <div className="text-[11px] text-[var(--lg-text-3)]">轮换于 {formatTime(key.rotatedAt)}</div>
                )}
                {!revoked && key.userId === currentUser?.id && !key.recoverable && !key.pendingRotation && !localTokens[key.id] && (
                  <div
                    className="text-[11px] text-[var(--lg-text-3)]"
                    title="如果当时签发它的浏览器里还留着明文，用那个浏览器打开本页即可补传"
                  >
                    创建于旧版本，无法找回，请轮换或重新签发
                  </div>
                )}
              </div>
            </div>
          );
        },
      }),
      columnHelper.accessor('userName', {
        header: '归属成员',
        cell: (info) => (
          <span className="whitespace-nowrap text-[12.5px] font-medium text-[var(--lg-text-2)]">
            {info.getValue() || info.row.original.userId}
          </span>
        ),
      }),
      columnHelper.display({
        id: 'spaces',
        header: '授权空间',
        enableSorting: false,
        cell: (info) => {
          const key = info.row.original;
          const slugs =
            key.spaceSlugs && key.spaceSlugs.length > 0
              ? key.spaceSlugs
              : key.spaceIds && key.spaceIds.length > 0
                ? key.spaceIds.map((id) => spaceSlugById.get(id) ?? (id === 'space_main' ? DEFAULT_SPACE_SLUG : id))
                : [DEFAULT_SPACE_SLUG];
          return (
            <div className="flex flex-wrap gap-1">
              {slugs.map((slug) => (
                <span key={slug} className="lg-chip lg-mono !px-2 !py-0.5 !text-[10.5px]">
                  {slug}
                </span>
              ))}
            </div>
          );
        },
      }),
      columnHelper.accessor('pathPrefixes', {
        header: '路径范围',
        enableSorting: false,
        cell: (info) => (
          <div className="flex flex-wrap gap-1">
            {info.getValue().map((prefix) => (
              <span key={prefix || '*'} className="lg-mono text-[12px] text-[var(--lg-text-2)]">
                {showPrefix(prefix)}
              </span>
            ))}
          </div>
        ),
      }),
      columnHelper.accessor('scopes', {
        header: '权限 / 写入模式',
        enableSorting: false,
        cell: (info) => {
          const mode: ApiKeyWriteMode = info.row.original.writeMode === 'propose' ? 'propose' : 'direct';
          return (
            <div className="flex flex-wrap items-center gap-1.5">
              {canWrite(info.getValue()) && (
                <span
                  className="lg-chip !px-2 !py-0.5 !text-[10.5px]"
                  data-tone={mode === 'propose' ? 'amber' : undefined}
                >
                  {mode === 'propose' ? '先提案' : '直写'}
                </span>
              )}
              {mode === 'propose' && (info.row.original.directWrites ?? 0) > 0 && (
                <a
                  href="#direct-write"
                  className="lg-chip !px-2 !py-0.5 !text-[10.5px]"
                  data-tone="green"
                  title="这些目录或页面可以直接写入"
                >
                  白名单 {info.row.original.directWrites} 项
                </a>
              )}
              {info.getValue().map((scope) => (
                <span
                  key={scope}
                  className="lg-chip !px-2 !py-0.5 !text-[10.5px] uppercase"
                  data-tone={scope === 'read' ? 'green' : scope === 'delete' ? 'red' : undefined}
                >
                  {scope}
                </span>
              ))}
            </div>
          );
        },
      }),
      columnHelper.accessor('createdAt', {
        header: '签发 / 到期',
        cell: (info) => {
          const key = info.row.original;
          return (
            <div className="flex flex-col whitespace-nowrap text-end max-sm:text-start">
              <span className="lg-mono whitespace-nowrap text-[12px] text-[var(--lg-text-2)]">
                {formatTime(key.createdAt)}
              </span>
              {key.lastUsedAt && !key.revokedAt && (
                <span className="whitespace-nowrap text-[11px] text-[var(--lg-text-3)]">
                  最近 {formatTime(key.lastUsedAt)}
                </span>
              )}
              {!key.revokedAt && (
                <span
                  className={`whitespace-nowrap text-[11px] ${
                    key.expired ? 'font-semibold text-[var(--lg-red)]' : 'text-[var(--lg-text-3)]'
                  }`}
                >
                  {!key.expiresAt
                    ? '永不过期'
                    : key.expired
                      ? `已于 ${formatDate(key.expiresAt)} 过期`
                      : `${formatDate(key.expiresAt)} 到期`}
                </span>
              )}
            </div>
          );
        },
      }),
      columnHelper.display({
        id: 'actions',
        header: '操作',
        cell: (info) => {
          const key = info.row.original;
          if (key.revokedAt) {
            return (
              <div className="flex justify-end whitespace-nowrap">
                <span className="lg-chip whitespace-nowrap" data-tone="red">
                  已吊销
                </span>
              </div>
            );
          }
          return (
            <div className="flex items-center justify-end gap-1.5 whitespace-nowrap max-sm:flex-wrap max-sm:justify-start">
              <button
                type="button"
                className={`lg-btn lg-btn-sm shrink-0 whitespace-nowrap ${
                  selected === key.id ? '!border-[var(--lg-ink)] !bg-[var(--lg-accent-soft)]' : ''
                }`}
                onClick={() => setSelected(selected === key.id ? null : key.id)}
              >
                接入
              </button>
              {key.userId === currentUser?.id && !key.pendingRotation && (key.recoverable || localTokens[key.id]) && (
                <button
                  type="button"
                  className="lg-btn lg-btn-sm shrink-0 whitespace-nowrap"
                  onClick={() => void copyKey(key)}
                >
                  {copiedKeyId === key.id ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copiedKeyId === key.id ? '已复制' : '复制 Key'}
                </button>
              )}
              <RowActionsMenu
                label={`更多 Key 操作：${key.name}`}
                items={[
                  {
                    label: '编辑权限',
                    icon: <Pencil className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />,
                    title: '修改这把 Key 的权限、路径和授权空间',
                    onSelect: () => beginEditKey(key),
                  },
                  ...(key.userId === currentUser?.id
                    ? [
                        {
                          label: '轮换',
                          icon: <RefreshCw className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />,
                          onSelect: () => setGoverning({ action: 'rotate', key }),
                        },
                      ]
                    : []),
                  ...(isAdmin
                    ? [
                        {
                          label: '变更负责人',
                          icon: <Users className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />,
                          onSelect: () => setGoverning({ action: 'transfer', key }),
                        },
                      ]
                    : []),
                ]}
              />
              <button
                type="button"
                className="lg-btn-destructive shrink-0 whitespace-nowrap"
                data-confirming={confirming === key.id ? 'true' : 'false'}
                onClick={() => void revokeKey(key)}
                onBlur={() => setConfirming(null)}
              >
                {confirming === key.id ? '确认吊销' : '吊销'}
              </button>
            </div>
          );
        },
      }),
    ],
    [beginEditKey, confirming, copyKey, copiedKeyId, currentUser?.id, isAdmin, localTokens, revokeKey, selected, spaceSlugById],
  );

  const table = useReactTable({
    data: keys,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  return (
    <div className="flex flex-col gap-6 px-5 pb-8 sm:px-7">
      <a href="#connect" className="self-start text-[12.5px] font-medium text-[var(--lg-text-2)] underline underline-offset-4">
        接入 AI 客户端不用签发 Key，跳到一键提示词和安装步骤 ↓
      </a>
      {isAdmin && (
        <p className="text-[12.5px] text-[var(--lg-text-2)]">
          邀请、成员和角色在{' '}
          <Link href={TEAM_HREF} className="font-medium text-[var(--lg-text)] underline underline-offset-4">
            团队成员
          </Link>{' '}
          页管理。
        </p>
      )}
      {/* Issue Key Container (Design Master 05) */}
      <form
        className="flex flex-col gap-4 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-5"
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          try {
            const payload = {
              name,
              scopes,
              writeMode,
              spaceIds: selectedSpaceIds,
              pathPrefixes: prefixes
                .split(/[\n,，]/)
                .map((item) => item.trim())
                .filter(Boolean),
            };
            if (editingId) {
              const result = await api<{ key: Key }>('/api/admin/keys', 'PUT', { id: editingId, ...payload });
              resetKeyForm();
              setSelected(result.key.id);
              toast.success('Key 权限已更新', { description: `${result.key.name}（原 Key 继续有效）` });
            } else {
              const result = await api<{ token: string; key: Key }>('/api/admin/keys', 'POST', {
                ...payload,
                expiresInDays: lifetime === 'never' ? null : Number(lifetime),
              });
              setIssued(result);
              setSelected(result.key.id);
              toast.success('API Key 已签发', { description: `${result.key.name}（${result.key.scopes.join(', ')}）` });
            }
            await Promise.all([load(), refreshStats()]);
          } catch (error) {
            toast.error((error as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="flex items-center justify-between gap-3">
          <div>
            <div className="text-[13px] font-semibold text-[var(--lg-text)]">
              {editingKey ? `编辑 ${editingKey.name} 的权限` : '签发新的 API Key'}
            </div>
            {editingKey && (
              <p className="mt-0.5 text-[11.5px] text-[var(--lg-text-3)]">
                只更新权限配置，Key 明文和连接配置保持不变。
              </p>
            )}
          </div>
          {editingKey && (
            <button type="button" className="lg-btn lg-btn-sm" onClick={resetKeyForm}>
              取消编辑
            </button>
          )}
        </div>
        <div className="grid gap-3.5 md:grid-cols-2">
          <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
            Agent 名称
            <input
              id="key-name"
              className="lg-input"
              value={name}
              maxLength={60}
              onChange={(event) => setName(event.target.value)}
            />
          </label>

          <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
            允许路径前缀
            <input
              id="key-prefix"
              className="lg-input lg-mono"
              placeholder="*（全部路径）或 mcp/*"
              value={prefixes}
              onChange={(event) => setPrefixes(event.target.value)}
            />
          </label>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[12px] font-medium text-[var(--lg-text)]">
              授权空间（可多选，默认仅授权 main）
            </span>
            <span className="lg-mono text-[11px] text-[var(--lg-text-3)]">
              已选 {selectedSpaceIds.length} / {spaces.length}
            </span>
          </div>
          <div className="flex flex-wrap gap-2" role="group" aria-label="授权空间">
            {spaces.map((space) => {
              const checked = selectedSpaceIds.includes(space.id);
              const block = spaceWriteBlock(space, checkOwnRole);
              return (
                <button
                  key={space.id}
                  type="button"
                  aria-pressed={checked}
                  title={block?.reason}
                  onClick={() => toggleSpace(space.id)}
                  className={`inline-flex cursor-pointer items-center gap-2 rounded-full px-3 py-1.5 text-[12px] transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--lg-focus-ring)] ${
                    checked
                      ? 'border-[1.5px] border-[#18181B] bg-[var(--lg-sheet)] font-semibold text-[var(--lg-text)] shadow-[var(--lg-shadow-xs)] dark:border-[#F4F4F5] dark:bg-[var(--lg-surface-elevated)]'
                      : 'border border-[var(--lg-border)] bg-[var(--lg-sheet)]/60 font-medium text-[var(--lg-text-2)] hover:border-[var(--lg-border-strong)] hover:text-[var(--lg-text)]'
                  }`}
                >
                  <SpaceVisibilityIcon
                    visibility={space.visibility}
                    className="h-3.5 w-3.5 shrink-0 text-[var(--lg-text-3)]"
                  />
                  <span className="lg-mono !text-[12px]">{space.slug}</span>
                  {block && (
                    <span className="rounded-full bg-[var(--lg-surface-subtle)] px-1.5 py-px text-[10.5px] font-medium text-[var(--lg-text-3)]">
                      {block.label}
                    </span>
                  )}
                  {checked && (
                    <Check className="h-3.5 w-3.5 shrink-0 text-[var(--lg-text)]" strokeWidth={2.3} />
                  )}
                </button>
              );
            })}
          </div>
          {uncoveredSlugs.length > 0 && (
            <p role="alert" className="text-[11.5px] text-amber-700 dark:text-amber-400">
              路径前缀没有覆盖 {uncoveredSlugs.join('、')}，这把 Key 读不到其中任何页面，签发或改动空间、路径前缀时保存会被拒绝。填 * 放行所选空间的全部路径，或追加 {uncoveredSlugs.map((slug) => `${slug}/*`).join(', ')}。
            </p>
          )}
          {writeBlockedSpaces.length > 0 && (
            <p role="status" className="text-[11.5px] text-amber-700 dark:text-amber-400">
              {writeBlockedSpaces
                .map((space) => `${space.slug}：${spaceWriteBlock(space, checkOwnRole)!.reason}`)
                .join('；')}
              。可以照常签发，在这些空间里只有读取生效。
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[11px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-3.5 py-2.5 shadow-[var(--lg-shadow-xs)]">
          <div className="min-w-0">
            <div className="text-[12px] font-semibold text-[var(--lg-text)]">写入方式</div>
            <p className="mt-0.5 text-[11.5px] text-[var(--lg-text-3)]">
              {writeMode === 'propose'
                ? '先提交提案：Agent 的改动进入提案队列，有人审核通过后才写入页面。'
                : '直接写入：Agent 有写入权限时直接生成新版本，并刷新 /llms.txt。'}
            </p>
          </div>
          <SegmentedControl
            value={writeMode}
            onChange={setWriteMode}
            layoutId="key-write-mode-pill"
            ariaLabel="切换 API Key 写入策略"
            options={[
              { id: 'propose', label: '先提交提案' },
              { id: 'direct', label: '直接写入' },
            ]}
          />
        </div>

        {!editingKey && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[11px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-3.5 py-2.5 shadow-[var(--lg-shadow-xs)]">
            <div className="min-w-0">
              <div className="text-[12px] font-semibold text-[var(--lg-text)]">有效期</div>
              <p className="mt-0.5 text-[11.5px] text-[var(--lg-text-3)]">
                {lifetime === 'never'
                  ? '永不过期：一直有效，直到被吊销。'
                  : '到期后 REST 和 MCP 都会拒绝这把 Key，到期前 7 天站内通知提醒你。轮换时沿用同样的有效期。'}
              </p>
            </div>
            <SegmentedControl
              value={lifetime}
              onChange={setLifetime}
              layoutId="key-lifetime-pill"
              ariaLabel="选择 API Key 有效期"
              options={KEY_LIFETIME_OPTIONS}
            />
          </div>
        )}

        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-5">
          {scopeHelp.map((scope) => {
            const disabled = scope.id === 'admin' && !isAdmin;
            const active = !disabled && scopes.includes(scope.id);
            return (
              <div
                key={scope.id}
                title={disabled ? '只有站点管理员能签发 ADMIN 权限' : undefined}
                className={`flex items-center justify-between gap-2 rounded-[11px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-3 py-2.5 shadow-[var(--lg-shadow-xs)] ${
                  disabled ? 'opacity-55' : ''
                }`}
              >
                <div className="min-w-0 text-[12px]">
                  <span className="lg-mono font-semibold text-[var(--lg-text)]">{scope.title}</span>
                  <span className="mx-1 text-[var(--lg-text-3)]">·</span>
                  <span className="text-[11.5px] text-[var(--lg-text-2)]">
                    {disabled ? '仅站点管理员可签发' : scope.desc}
                  </span>
                </div>
                <IOSSwitch
                  checked={active}
                  disabled={disabled}
                  onChange={(next) => toggleScope(scope.id, next)}
                  label={`授予 ${scope.title} 权限`}
                />
              </div>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-0.5">
          <span className="text-[12px] text-[var(--lg-text-3)]">
            有效权限 = Key 授权 ∩ 归属成员当前角色 · 鉴权只比对 SHA-256 哈希
          </span>
          <PrimaryActionButton
            type="submit"
            loading={busy}
            disabled={!name.trim() || scopes.length === 0 || selectedSpaceIds.length === 0}
          >
            {editingKey ? <Check className="h-3.5 w-3.5" strokeWidth={2.3} /> : <Plus className="h-3.5 w-3.5" strokeWidth={2.3} />}
            <span>{editingKey ? '保存权限修改' : '签发新 Key'}</span>
          </PrimaryActionButton>
        </div>
      </form>

      {/* One-time Issued Secret Box */}
      {issued && (
        <motion.div
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={APPLE_SPRING}
          className="flex flex-col gap-3 rounded-[14px] border border-[var(--lg-border-strong)] bg-[var(--lg-surface-subtle)] p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13.5px] font-semibold text-[var(--lg-text)]">
                {issued.manual ? '请手动选中复制' : 'API Key 已签发'}：{issued.key.name}
              </span>
              {canWrite(issued.key.scopes) && (
                <span
                  className="lg-chip !text-[10.5px]"
                  data-tone={issued.key.writeMode === 'propose' ? 'amber' : undefined}
                >
                  {issued.key.writeMode === 'propose' ? '先提交提案' : '直接写入'}
                </span>
              )}
            </div>
            <span className="lg-chip" data-tone="amber">
              仅创建者可取回
            </span>
          </div>

          <div className="rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-3.5 py-2.5">
            <code className="lg-mono select-all break-all text-[12.5px] font-medium text-[var(--lg-text)]">
              {issued.token}
            </code>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="lg-btn lg-btn-sm lg-btn-primary"
              onClick={() =>
                copyText(issued.token).then(
                  () => {
                    setCopiedToken(true);
                    setTimeout(() => setCopiedToken(false), 1800);
                    toast.success('Key 已复制到剪贴板');
                  },
                  () => toast.error('复制失败，请手动选中复制'),
                )
              }
            >
              {copiedToken ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedToken ? '已复制' : '复制 Key'}
            </button>
            <Link
              className="lg-btn lg-btn-sm"
              href="/playground"
              onClick={() => setPlaygroundKey(issued.token)}
            >
              <TerminalSquare className="h-3.5 w-3.5" />
              带入演练台
            </Link>
            <button type="button" className="lg-btn lg-btn-sm" onClick={() => setIssued(null)}>
              <EyeOff className="h-3.5 w-3.5" />
              收起
            </button>
          </div>
        </motion.div>
      )}

      {/* Issued Keys Hairline Table */}
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between">
          <span className="text-[13.5px] font-semibold tracking-tight text-[var(--lg-text)]">
            {isOwnerRole(currentUser?.role ?? 'member') ? '全部 API Key' : isAdmin ? '你能管理的 API Key' : '我的 API Key'} · 共{' '}
            {keys.length} 把
          </span>
        </div>
        {isAdmin && !isOwnerRole(currentUser?.role ?? 'member') && (
          <p className="text-[11.5px] text-[var(--lg-text-3)]">
            管理员只看得到自己的 Key，以及授权空间都由你管理的成员 Key。站点所有者能看到全部。
          </p>
        )}
        <p className="text-[11.5px] text-[var(--lg-text-3)]">
          自己创建的 Key 可以在任何浏览器登录后复制：服务端加密保存一份副本，只有创建者能取回，每次取回记入审计。旧版本签发的 Key，如果某个浏览器里还留着明文，用它打开本页会自动补传；哪里都没有的无法找回，请重新签发。
        </p>

        {keys.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] py-12 text-center">
            <KeyRound className="h-6 w-6 text-[var(--lg-text-3)]" strokeWidth={1.7} />
            <div className="text-[13.5px] font-medium text-[var(--lg-text)]">还没有签发任何 API Key</div>
            <p className="text-[12px] text-[var(--lg-text-3)]">在上方开启所需权限开关即可签发。</p>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-sheet)]">
            <table className="w-full min-w-[860px] border-separate border-spacing-0 max-sm:block max-sm:min-w-0">
              <thead className="max-sm:hidden">
                {table.getHeaderGroups().map((headerGroup) => (
                  <tr key={headerGroup.id} className="bg-[var(--lg-surface-subtle)]">
                    {headerGroup.headers.map((header) => {
                      const canSort = header.column.getCanSort();
                      const sorted = header.column.getIsSorted();
                      const isRight = header.id === 'createdAt' || header.id === 'actions';
                      return (
                        <th
                          key={header.id}
                          className={`whitespace-nowrap border-b border-[var(--lg-border)] px-4 py-3 text-[12px] font-semibold ${
                            isRight ? 'text-end' : 'text-start'
                          } ${sorted ? 'text-[var(--lg-text)]' : 'text-[var(--lg-text-3)]'} ${
                            header.id === 'actions' ? STICKY_ACTIONS_HEAD : ''
                          }`}
                        >
                          {header.isPlaceholder ? null : canSort ? (
                            <button
                              type="button"
                              onClick={header.column.getToggleSortingHandler()}
                              className={`inline-flex cursor-pointer items-center gap-1 whitespace-nowrap transition-colors hover:text-[var(--lg-text)] ${
                                isRight ? 'flex-row-reverse' : ''
                              }`}
                            >
                              {flexRender(header.column.columnDef.header, header.getContext())}
                              {sorted === 'asc' && <ArrowUp className="h-3 w-3" />}
                              {sorted === 'desc' && <ArrowDown className="h-3 w-3" />}
                            </button>
                          ) : (
                            flexRender(header.column.columnDef.header, header.getContext())
                          )}
                        </th>
                      );
                    })}
                  </tr>
                ))}
              </thead>
              <tbody className="max-sm:block">
                {table.getRowModel().rows.map((row, rowIndex, allRows) => {
                  const isLast = rowIndex === allRows.length - 1;
                  return (
                    <tr
                      key={row.id}
                      className={`group transition-colors hover:bg-[var(--lg-surface-subtle)] max-sm:block max-sm:border-b max-sm:border-[var(--lg-hairline)] max-sm:py-2 ${
                        row.original.revokedAt ? 'opacity-50' : ''
                      }`}
                    >
                      {row.getVisibleCells().map((cell) => {
                        const nowrapCell =
                          cell.column.id === 'userName' ||
                          cell.column.id === 'createdAt' ||
                          cell.column.id === 'actions';
                        return (
                          <td
                            key={cell.id}
                            className={`px-4 py-3.5 align-middle text-[13px] max-sm:block max-sm:!border-b-0 max-sm:!py-1.5 ${
                              nowrapCell ? 'whitespace-nowrap' : ''
                            } ${isLast ? '' : 'border-b border-[var(--lg-hairline)]'} ${
                              cell.column.id === 'actions' ? STICKY_ACTIONS_CELL : ''
                            }`}
                          >
                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ConnectPanel
        keyName={current?.name}
        token={current && issued?.key.id === current.id ? issued.token : undefined}
        missingTokenNote={
          !current
            ? undefined
            : current.pendingRotation
              ? '这把 Key 移交后还没有轮换，旧密钥已失效。请负责人点“轮换”生成新密钥。'
              : current.userId === currentUser?.id && (current.recoverable || localTokens[current.id])
              ? '下面是占位符。在上方列表点“复制 Key”取回明文后替换，或配置环境变量 NEXTSTIAN_API_KEY。'
              : current.userId === currentUser?.id
                ? '这把 Key 的明文无法取回。请用你保存过的密钥替换占位符，没有保存就轮换或重新签发。'
                : '只有创建者能取回这把 Key 的明文。请让创建者复制后替换占位符。'
        }
      />

      {governing && (
        <KeyGovernanceDialog
          action={governing.action}
          apiKey={governing.key}
          onClose={() => setGoverning(null)}
          onRotated={applyRotatedKey}
          onTransferred={applyTransferredKey}
        />
      )}
    </div>
  );
}
