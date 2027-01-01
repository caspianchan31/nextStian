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
  Link2,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  ShieldBan,
  ShieldCheck,
  Sparkles,
  Terminal,
  TerminalSquare,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { isAdminRole, isOwnerRole, type ApiKeyWriteMode, type UserRole } from '@/lib/auth/types';
import { INVITE_ACCESS_TEXT } from '@/lib/client/invite-access';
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
import { KeyGovernanceDialog, RevokeAccessDialog } from './key-governance-actions';
import { ConnectPanel } from './connect-panel';
import { SpaceVisibilityIcon } from './space-switcher';
import { ModalDialog } from './ui/modal-dialog';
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
  recoverable: boolean;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
  rotatedAt?: string;
  expiresAt?: string;
  expired?: boolean;
  pendingRotation?: boolean;
}

interface Invitation {
  id: string;
  email: string | null;
  role: UserRole;
  spaceRole: keyof typeof INVITE_ACCESS_TEXT;
  createdBy: string;
  createdByName?: string;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  status: 'pending' | 'accepted' | 'revoked' | 'expired';
}

interface TeamUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  activeKeyCount: number;
  disabledAt: string | null;
  createdAt: string;
}

function generateTemporaryPassword(length = 16): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*';
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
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

const ROLE_LABELS: Record<UserRole, string> = { owner: '站点所有者', admin: '管理员', member: '成员' };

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

const INVITE_STATUS_META: Record<
  Invitation['status'],
  { label: string; tone?: 'green' | 'amber' | 'red' }
> = {
  pending: { label: '待接受', tone: 'green' },
  accepted: { label: '已接受' },
  revoked: { label: '已吊销', tone: 'red' },
  expired: { label: '已过期', tone: 'amber' },
};

function MemberActionsMenu({
  member,
  isBusy,
  onResetPassword,
  onRevokeAccess,
  onToggleStatus,
  onRemove,
}: {
  member: TeamUser;
  isBusy: boolean;
  onResetPassword: () => void;
  onRevokeAccess: () => void;
  onToggleStatus: () => void;
  onRemove: () => void;
}) {
  const prefersReducedMotion = useReducedMotion();
  const [open, setOpen] = useState(false);
  const isDisabled = Boolean(member.disabledAt);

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
        disabled={isBusy}
        aria-label={`更多成员操作：${member.name}`}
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
            <div
              ref={refs.setFloating}
              style={floatingStyles}
              className="z-[65]"
              {...getFloatingProps()}
            >
              <motion.div
                initial={{ opacity: 0, y: -4, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -3, scale: 0.98 }}
                transition={transition}
                className="lg-float w-[164px] !rounded-[14px] p-1.5"
              >
                <button
                  type="button"
                  role="menuitem"
                  disabled={isBusy}
                  onClick={() => {
                    setOpen(false);
                    onResetPassword();
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-[9px] px-2.5 py-2 text-start text-[12.5px] font-medium text-[var(--lg-text-2)] transition-colors hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)] disabled:opacity-45"
                >
                  <KeyRound className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />
                  <span className="whitespace-nowrap">重置密码</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  disabled={isBusy}
                  onClick={() => {
                    setOpen(false);
                    onRevokeAccess();
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-[9px] px-2.5 py-2 text-start text-[12.5px] font-medium text-[var(--lg-red)] transition-colors hover:bg-[var(--lg-red-soft)] disabled:opacity-45"
                >
                  <ShieldBan className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />
                  <span className="whitespace-nowrap">紧急撤销访问</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  disabled={isBusy}
                  title={
                    isDisabled
                      ? '重新启用该成员账号'
                      : '停用后将立即吊销该成员的全部会话、API Key 与未用邀请'
                  }
                  onClick={() => {
                    setOpen(false);
                    onToggleStatus();
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-[9px] px-2.5 py-2 text-start text-[12.5px] font-medium text-[var(--lg-text-2)] transition-colors hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)] disabled:opacity-45"
                >
                  {isDisabled ? (
                    <>
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />
                      <span className="whitespace-nowrap">启用成员</span>
                    </>
                  ) : (
                    <>
                      <ShieldBan className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />
                      <span className="whitespace-nowrap">停用成员</span>
                    </>
                  )}
                </button>

                <div className="my-1 border-t border-[var(--lg-hairline)]" />

                <button
                  type="button"
                  role="menuitem"
                  disabled={isBusy}
                  onClick={() => {
                    setOpen(false);
                    onRemove();
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-[9px] px-2.5 py-2 text-start text-[12.5px] font-medium text-[var(--lg-red)] transition-colors hover:bg-[var(--lg-red-soft)] disabled:opacity-45"
                >
                  <Trash2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.85} />
                  <span className="whitespace-nowrap">删除账号</span>
                </button>
              </motion.div>
            </div>
          )}
        </AnimatePresence>
      </FloatingPortal>
    </>
  );
}

function TeamInvitationsSection({ currentUserRole, currentUserId }: { currentUserRole: UserRole; currentUserId: string }) {
  const canInviteAdmin = isOwnerRole(currentUserRole);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [users, setUsers] = useState<TeamUser[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'member' | 'admin'>('member');
  const [spaceRole, setSpaceRole] = useState<'viewer' | 'editor'>('viewer');
  const [expiresInDays, setExpiresInDays] = useState<'1' | '7' | '30'>('7');
  const [createdInvite, setCreatedInvite] = useState<{ url: string; email: string | null; access: string } | null>(null);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [confirmDisableId, setConfirmDisableId] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<TeamUser | null>(null);
  const [resetTarget, setResetTarget] = useState<TeamUser | null>(null);
  const [resetPassword, setResetPassword] = useState('');
  const [resetBusy, setResetBusy] = useState(false);
  const [copiedResetPwd, setCopiedResetPwd] = useState(false);
  /** The password the server accepted. Only that one can be copied, so nobody sends one that never took effect. */
  const [appliedPassword, setAppliedPassword] = useState<string | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<TeamUser | null>(null);
  const [busy, setBusy] = useState(false);
  const [memberBusyId, setMemberBusyId] = useState<string | null>(null);
  const [origin, setOrigin] = useState('http://127.0.0.1:3000');

  useEffect(() => setOrigin(window.location.origin), []);
  useEffect(() => {
    if (!canInviteAdmin && role === 'admin') {
      setRole('member');
    }
  }, [canInviteAdmin, role]);

  const loadTeam = useCallback(async () => {
    const [invRes, userRes] = await Promise.all([
      api<{ invitations: Invitation[] }>('/api/admin/invitations'),
      api<{ users: TeamUser[] }>('/api/admin/users'),
    ]);
    setInvitations(invRes.invitations);
    setUsers(userRes.users);
  }, []);

  useEffect(() => {
    loadTeam().catch((error) => toast.error((error as Error).message));
  }, [loadTeam]);

  async function handleRevokeInvitation(inv: Invitation) {
    if (confirmRevokeId !== inv.id) {
      setConfirmRevokeId(inv.id);
      return;
    }
    try {
      await api('/api/admin/invitations', 'DELETE', { id: inv.id });
      await loadTeam();
      toast.success('邀请已吊销');
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setConfirmRevokeId(null);
    }
  }

  async function handleToggleUserRole(target: TeamUser) {
    const nextRole = target.role === 'admin' ? 'member' : 'admin';
    setMemberBusyId(target.id);
    try {
      await api('/api/admin/users', 'PATCH', { id: target.id, action: 'role', role: nextRole });
      await loadTeam();
      toast.success(
        nextRole === 'member'
          ? `已将 ${target.name} 降为成员，并自动撤销其未用邀请`
          : `已将 ${target.name} 设为管理员`,
      );
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setMemberBusyId(null);
    }
  }

  async function handleToggleUserStatus(target: TeamUser) {
    const isDisabled = Boolean(target.disabledAt);
    if (!isDisabled && confirmDisableId !== target.id) {
      setConfirmDisableId(target.id);
      return;
    }
    setMemberBusyId(target.id);
    try {
      await api('/api/admin/users', 'PATCH', {
        id: target.id,
        action: isDisabled ? 'enable' : 'disable',
      });
      await loadTeam();
      toast.success(
        isDisabled
          ? `已重新启用成员 ${target.name}`
          : `已停用成员 ${target.name}（会话、API Key 与未用邀请已全部吊销）`,
      );
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setMemberBusyId(null);
      setConfirmDisableId(null);
    }
  }

  async function handleRemoveUser(target: TeamUser) {
    setMemberBusyId(target.id);
    try {
      await api('/api/admin/users', 'DELETE', { id: target.id });
      if (resetTarget?.id === target.id) {
        setResetTarget(null);
        setResetPassword('');
      }
      await loadTeam();
      toast.success(`已删除账号 ${target.name}`);
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setMemberBusyId(null);
      setRemoveTarget(null);
    }
  }

  async function handleResetPasswordSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!resetTarget || resetPassword.length < 8 || appliedPassword !== null) return;
    setResetBusy(true);
    try {
      await api('/api/admin/users', 'PATCH', {
        id: resetTarget.id,
        action: 'reset-password',
        password: resetPassword,
      });
      await loadTeam();
      setAppliedPassword(resetPassword);
      toast.success(`已重置 ${resetTarget.name} 的密码，并吊销其旧会话、API Key 与未用邀请`);
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setResetBusy(false);
    }
  }

  const confirmDisableTarget = users.find((u) => u.id === confirmDisableId && !u.disabledAt) ?? null;

  const canChangeRoles = isOwnerRole(currentUserRole);
  const canManageMember = (member: TeamUser) =>
    member.id !== currentUserId &&
    member.role !== 'owner' &&
    (isOwnerRole(currentUserRole) || member.role === 'member');

  return (
    <section className="flex flex-col gap-5 border-t border-[var(--lg-hairline)] pt-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 text-[15px] font-bold tracking-[-0.02em] text-[var(--lg-text)]">
            <Users className="h-4 w-4 text-[var(--lg-text-2)]" strokeWidth={1.9} />
            <span>成员与一次性邀请管理</span>
          </h2>
          <p className="mt-0.5 text-[12.5px] text-[var(--lg-text-2)]">
            生成高熵一次性邀请链接（数据库仅存 SHA-256 哈希），管理团队成员与角色权限。
          </p>
        </div>
        <span className="lg-chip">{users.length} 名成员</span>
      </div>

      {/* Create Invitation Form */}
      <form
        className="flex flex-col gap-4 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-5"
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          try {
            const res = await api<{ token: string; invitePath: string; invitation: Invitation }>(
              '/api/admin/invitations',
              'POST',
              {
                email: email.trim() || null,
                role,
                spaceRole: role === 'member' ? spaceRole : undefined,
                expiresInDays: Number(expiresInDays),
              },
            );
            setCreatedInvite({
              url: `${origin}${res.invitePath}`,
              email: res.invitation.email,
              access: INVITE_ACCESS_TEXT[res.invitation.spaceRole].label,
            });
            setEmail('');
            setSpaceRole('viewer');
            await loadTeam();
            toast.success('一次性邀请链接已生成');
          } catch (error) {
            toast.error((error as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="grid gap-3.5 md:grid-cols-[minmax(0,1fr)_auto_auto] md:items-end">
          <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
            绑定邮箱（可选，留空允许受邀者自填邮箱）
            <input
              type="email"
              className="lg-input"
              placeholder="teammate@example.com"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>

          <div className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-[var(--lg-text)]">账号类型</span>
            <SegmentedControl
              value={role}
              onChange={(next) => {
                if (next === 'admin' && !canInviteAdmin) return;
                setRole(next);
              }}
              layoutId="invite-role-pill"
              ariaLabel="选择账号类型"
              options={
                canInviteAdmin
                  ? [
                      { id: 'member', label: '成员' },
                      { id: 'admin', label: '管理员' },
                    ]
                  : [{ id: 'member', label: '成员' }]
              }
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-[12px] font-medium text-[var(--lg-text)]">有效期</span>
            <SegmentedControl
              value={expiresInDays}
              onChange={setExpiresInDays}
              layoutId="invite-expiry-pill"
              ariaLabel="选择邀请有效期"
              options={[
                { id: '1', label: '1 天' },
                { id: '7', label: '7 天' },
                { id: '30', label: '30 天' },
              ]}
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {role === 'member' && (
            <SegmentedControl
              value={spaceRole}
              onChange={setSpaceRole}
              layoutId="invite-access-pill"
              ariaLabel="选择对方能做什么"
              options={[
                { id: 'viewer', label: INVITE_ACCESS_TEXT.viewer.label },
                { id: 'editor', label: INVITE_ACCESS_TEXT.editor.label },
              ]}
            />
          )}
          <p className="text-[12px] text-[var(--lg-text-2)]">
            对方{INVITE_ACCESS_TEXT[role === 'admin' ? 'admin' : spaceRole].description}
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="text-[12px] text-[var(--lg-text-3)]">
            链接只能用一次 · 不能邀请站点所有者{canInviteAdmin ? '' : ' · 只有站点所有者能邀请管理员'}
          </span>
          <PrimaryActionButton type="submit" loading={busy}>
            <UserPlus className="h-3.5 w-3.5" strokeWidth={2} />
            <span>生成邀请链接</span>
          </PrimaryActionButton>
        </div>
      </form>

      {/* One-time Invite Link Display */}
      {createdInvite && (
        <motion.div
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={APPLE_SPRING}
          className="flex flex-col gap-3 rounded-[14px] border border-[var(--lg-border-strong)] bg-[var(--lg-surface-subtle)] p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2 text-[13px] font-semibold text-[var(--lg-text)]">
              <Link2 className="h-4 w-4 text-[var(--lg-text-2)]" />
              <span>
                邀请链接已生成（{createdInvite.access}
                {createdInvite.email ? ` · ${createdInvite.email}` : ''}）
              </span>
            </span>
            <span className="lg-chip" data-tone="amber">
              仅显示一次
            </span>
          </div>

          <div className="rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-3.5 py-2.5">
            <code className="lg-mono select-all break-all text-[12px] text-[var(--lg-text)]">
              {createdInvite.url}
            </code>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="lg-btn lg-btn-sm lg-btn-primary"
              onClick={() =>
                copyText(createdInvite.url).then(
                  () => {
                    setCopiedInvite(true);
                    setTimeout(() => setCopiedInvite(false), 1800);
                    toast.success('邀请链接已复制到剪贴板');
                  },
                  () => toast.error('复制失败，请手动选中复制'),
                )
              }
            >
              {copiedInvite ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copiedInvite ? '已复制' : '复制链接'}
            </button>
            <button type="button" className="lg-btn lg-btn-sm" onClick={() => setCreatedInvite(null)}>
              <EyeOff className="h-3.5 w-3.5" />
              我已发送
            </button>
          </div>
        </motion.div>
      )}

      {/* Invitations & Members Grid */}
      <div className="grid gap-5 xl:grid-cols-2">
        {/* Invitations Table */}
        <div className="flex min-w-0 flex-col gap-2.5">
          <div className="text-[13px] font-semibold text-[var(--lg-text)]">
            邀请记录 · {invitations.length}
          </div>
          {invitations.length === 0 ? (
            <div className="rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-6 text-center text-[12.5px] text-[var(--lg-text-3)]">
              暂无邀请记录
            </div>
          ) : (
            <div className="overflow-x-auto rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-sheet)]">
              <table className="w-full min-w-[420px] border-separate border-spacing-0 max-sm:block max-sm:min-w-0">
                <thead className="max-sm:hidden">
                  <tr className="bg-[var(--lg-surface-subtle)]">
                    <th className="whitespace-nowrap border-b border-[var(--lg-border)] px-3.5 py-2.5 text-start text-[11.5px] font-semibold text-[var(--lg-text-3)]">
                      受邀邮箱 / 角色
                    </th>
                    <th className="whitespace-nowrap border-b border-[var(--lg-border)] px-3.5 py-2.5 text-start text-[11.5px] font-semibold text-[var(--lg-text-3)]">
                      状态
                    </th>
                    <th className="whitespace-nowrap border-b border-[var(--lg-border)] px-3.5 py-2.5 text-end text-[11.5px] font-semibold text-[var(--lg-text-3)]">
                      操作
                    </th>
                  </tr>
                </thead>
                <tbody className="max-sm:block">
                  {invitations.map((inv, idx) => {
                    const meta = INVITE_STATUS_META[inv.status];
                    const isLast = idx === invitations.length - 1;
                    return (
                      <tr key={inv.id} className={`max-sm:block max-sm:border-b max-sm:border-[var(--lg-hairline)] max-sm:py-1.5 ${inv.status !== 'pending' ? 'opacity-65' : ''}`}>
                        <td className={`break-all px-3.5 py-3 text-[12.5px] max-sm:block max-sm:!border-b-0 max-sm:!py-1 ${isLast ? '' : 'border-b border-[var(--lg-hairline)]'}`}>
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-[var(--lg-text)]">
                              {inv.email ?? '任意受邀邮箱'}
                            </span>
                            <span className="lg-chip !text-[10px]">{INVITE_ACCESS_TEXT[inv.spaceRole].label}</span>
                          </div>
                          <div className="mt-0.5 text-[11px] text-[var(--lg-text-3)]">
                            有效期至 {formatTime(inv.expiresAt)}
                          </div>
                        </td>
                        <td className={`px-3.5 py-3 max-sm:block max-sm:!border-b-0 max-sm:!py-1 ${isLast ? '' : 'border-b border-[var(--lg-hairline)]'}`}>
                          <span className="lg-chip" data-tone={meta.tone}>
                            {meta.label}
                          </span>
                        </td>
                        <td className={`whitespace-nowrap px-3.5 py-3 text-end max-sm:block max-sm:!border-b-0 max-sm:!py-1 max-sm:text-start ${isLast ? '' : 'border-b border-[var(--lg-hairline)]'}`}>
                          {inv.status === 'pending' ? (
                            <button
                              type="button"
                              className="lg-btn-destructive shrink-0 whitespace-nowrap"
                              data-confirming={confirmRevokeId === inv.id ? 'true' : 'false'}
                              onClick={() => void handleRevokeInvitation(inv)}
                              onBlur={() => setConfirmRevokeId(null)}
                            >
                              {confirmRevokeId === inv.id ? '确认吊销' : '吊销'}
                            </button>
                          ) : (
                            <span className="text-[11.5px] text-[var(--lg-text-3)]">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Members Table */}
        <div className="flex min-w-0 flex-col gap-2.5">
          <div className="text-[13px] font-semibold text-[var(--lg-text)]">
            团队成员 · {users.length}
          </div>
          <div className="overflow-x-auto rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-sheet)]">
            <table className="w-full min-w-[420px] border-separate border-spacing-0 max-sm:block max-sm:min-w-0">
              <thead className="max-sm:hidden">
                <tr className="bg-[var(--lg-surface-subtle)]">
                  <th className="whitespace-nowrap border-b border-[var(--lg-border)] px-3.5 py-2.5 text-start text-[11.5px] font-semibold text-[var(--lg-text-3)]">
                    成员
                  </th>
                  <th className="whitespace-nowrap border-b border-[var(--lg-border)] px-3.5 py-2.5 text-start text-[11.5px] font-semibold text-[var(--lg-text-3)]">
                    状态 / 角色
                  </th>
                  <th className="whitespace-nowrap border-b border-[var(--lg-border)] px-3.5 py-2.5 text-end text-[11.5px] font-semibold text-[var(--lg-text-3)]">
                    管理
                  </th>
                </tr>
              </thead>
              <tbody className="max-sm:block">
                {users.map((member, idx) => {
                  const isLast = idx === users.length - 1;
                  const isSelf = member.id === currentUserId;
                  const isDisabled = Boolean(member.disabledAt);
                  const manageable = canManageMember(member);
                  const isBusy = memberBusyId === member.id;
                  return (
                    <tr
                      key={member.id}
                      className={`max-sm:block max-sm:border-b max-sm:border-[var(--lg-hairline)] max-sm:py-1.5 ${isDisabled ? 'opacity-65' : ''}`}
                    >
                      <td className={`break-all px-3.5 py-3 text-[12.5px] max-sm:block max-sm:!border-b-0 max-sm:!py-1 ${isLast ? '' : 'border-b border-[var(--lg-hairline)]'}`}>
                        <div className="flex items-center gap-1.5">
                          <span className="font-semibold text-[var(--lg-text)]">{member.name}</span>
                          {isSelf && <span className="text-[11px] text-[var(--lg-text-3)]">(当前)</span>}
                        </div>
                        <div className="lg-mono text-[11px] text-[var(--lg-text-3)]">{member.email}</div>
                      </td>
                      <td className={`px-3.5 py-3 max-sm:block max-sm:!border-b-0 max-sm:!py-1 ${isLast ? '' : 'border-b border-[var(--lg-hairline)]'}`}>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className="lg-chip !text-[10.5px]"
                            data-tone={isDisabled ? 'red' : 'green'}
                          >
                            {isDisabled ? '已停用' : '活跃'}
                          </span>
                          <span
                            className="lg-chip !text-[10.5px]"
                            data-tone={member.role === 'owner' ? 'green' : member.role === 'admin' ? 'amber' : undefined}
                          >
                            {ROLE_LABELS[member.role]}
                          </span>
                          <span className="text-[11.5px] text-[var(--lg-text-3)]">
                            {member.activeKeyCount} 把 Key
                          </span>
                        </div>
                      </td>
                      <td className={`whitespace-nowrap px-3.5 py-3 text-end max-sm:block max-sm:!border-b-0 max-sm:!py-1 ${isLast ? '' : 'border-b border-[var(--lg-hairline)]'}`}>
                        {manageable ? (
                          <div className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap">
                            {canChangeRoles && (
                              <button
                                type="button"
                                className="lg-btn lg-btn-sm shrink-0 whitespace-nowrap"
                                disabled={isBusy}
                                onClick={() => void handleToggleUserRole(member)}
                              >
                                {member.role === 'admin' ? '降为成员' : '设为管理员'}
                              </button>
                            )}
                            <MemberActionsMenu
                              member={member}
                              isBusy={isBusy}
                              onResetPassword={() => {
                                setResetTarget(member);
                                setResetPassword(generateTemporaryPassword(16));
                                setCopiedResetPwd(false);
                                setAppliedPassword(null);
                              }}
                              onRevokeAccess={() => setRevokeTarget(member)}
                              onToggleStatus={() => void handleToggleUserStatus(member)}
                              onRemove={() => setRemoveTarget(member)}
                            />
                          </div>
                        ) : (
                          <span className="text-[11.5px] text-[var(--lg-text-3)]">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {revokeTarget && (
            <RevokeAccessDialog user={revokeTarget} onClose={() => setRevokeTarget(null)} onRevoked={loadTeam} />
          )}

          {removeTarget && (
            <ModalDialog
              role="alertdialog"
              labelledBy="delete-account-title"
              describedBy="delete-account-body"
              className="max-w-[440px]"
              busy={memberBusyId === removeTarget.id}
              onClose={() => setRemoveTarget(null)}
              onSubmit={() => void handleRemoveUser(removeTarget)}
            >
              <h2 id="delete-account-title" className="text-[16px] font-semibold text-[var(--lg-text)]">
                删除账号 {removeTarget.name}？
              </h2>
              <div id="delete-account-body" className="mt-2 flex flex-col gap-2 text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
                <p className="break-all rounded-[10px] bg-[var(--lg-red-soft)] px-3 py-2.5 text-[var(--lg-red)]">
                  {removeTarget.email} 的账号会被永久删除，无法恢复。
                </p>
                <ul className="list-disc ps-5">
                  <li>立即退出登录，并从所有空间移出</li>
                  <li>名下的 API Key 和应用授权全部失效</li>
                  <li>对方创建的未使用邀请链接作废</li>
                  <li>已写入的页面和版本历史保留</li>
                </ul>
                <p>只想暂停访问，请改用“停用成员”。只想让对方离开某个空间，请到空间设置里“移出空间”。</p>
              </div>
              <div className="mt-5 flex justify-end gap-2.5">
                <button type="button" className="lg-btn" onClick={() => setRemoveTarget(null)} disabled={memberBusyId === removeTarget.id} data-autofocus>
                  取消
                </button>
                <PrimaryActionButton type="submit" loading={memberBusyId === removeTarget.id} className="!bg-[var(--lg-red)] !bg-none !text-white">
                  删除账号
                </PrimaryActionButton>
              </div>
            </ModalDialog>
          )}

          {/* Inline Disable Member Confirmation */}
          {confirmDisableTarget && (
            <motion.div
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={APPLE_SPRING}
              role="alert"
              className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] border border-[var(--lg-red)] bg-[var(--lg-red-soft)] p-4"
            >
              <div className="flex flex-col gap-0.5 text-[12.5px] text-[var(--lg-text)]">
                <span className="font-semibold text-[var(--lg-red)]">
                  确认停用成员 {confirmDisableTarget.name}（{confirmDisableTarget.email}）？
                </span>
                <span className="text-[12px] text-[var(--lg-text-2)]">
                  停用后将立即吊销其全部登录会话、API Key 与未用邀请。
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="lg-btn lg-btn-sm"
                  disabled={memberBusyId === confirmDisableTarget.id}
                  onClick={() => setConfirmDisableId(null)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="lg-btn-destructive shrink-0 whitespace-nowrap"
                  data-confirming="true"
                  disabled={memberBusyId === confirmDisableTarget.id}
                  onClick={() => void handleToggleUserStatus(confirmDisableTarget)}
                >
                  <ShieldBan className="h-3 w-3" />
                  <span>确认停用</span>
                </button>
              </div>
            </motion.div>
          )}

          {/* Inline Reset Password Panel */}
          {resetTarget && (
            <motion.form
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={APPLE_SPRING}
              onSubmit={handleResetPasswordSubmit}
              className="flex flex-col gap-3 rounded-[14px] border border-[var(--lg-border-strong)] bg-[var(--lg-surface-subtle)] p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-[13px] font-semibold text-[var(--lg-text)]">
                  重置密码 · {resetTarget.name}{' '}
                  <span className="lg-mono text-[11.5px] font-normal text-[var(--lg-text-3)]">
                    ({resetTarget.email})
                  </span>
                </div>
                <button
                  type="button"
                  className="lg-btn lg-btn-sm"
                  onClick={() => {
                    setResetTarget(null);
                    setResetPassword('');
                    setAppliedPassword(null);
                  }}
                >
                  {appliedPassword ? '完成' : '取消'}
                </button>
              </div>

              <p className="text-[12px] text-[var(--lg-text-2)]">
                提交后将立即更新该成员密码，并吊销其全部历史登录会话、API Key 与未用邀请。重置成功后才能复制临时密码，请通过安全渠道发给成员。
              </p>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  required
                  minLength={8}
                  maxLength={128}
                  value={resetPassword}
                  readOnly={appliedPassword !== null}
                  onChange={(event) => setResetPassword(event.target.value)}
                  placeholder="输入至少 8 位新密码…"
                  className="lg-input lg-mono min-w-[200px] flex-1"
                />
                {appliedPassword === null && (
                  <button
                    type="button"
                    className="lg-btn lg-btn-sm"
                    onClick={() => {
                      setResetPassword(generateTemporaryPassword(16));
                      setCopiedResetPwd(false);
                    }}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>随机生成</span>
                  </button>
                )}
                <button
                  type="button"
                  className="lg-btn lg-btn-sm"
                  disabled={appliedPassword === null}
                  title={appliedPassword === null ? '先点“确认重置”，成功后才能复制' : undefined}
                  onClick={() =>
                    appliedPassword !== null &&
                    copyText(appliedPassword).then(
                      () => {
                        setCopiedResetPwd(true);
                        setTimeout(() => setCopiedResetPwd(false), 1800);
                        toast.success('临时密码已复制');
                      },
                      () => toast.error('复制失败，请手动复制'),
                    )
                  }
                >
                  {copiedResetPwd ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  <span>{copiedResetPwd ? '已复制' : '复制密码'}</span>
                </button>
                {appliedPassword === null && (
                  <PrimaryActionButton
                    type="submit"
                    loading={resetBusy}
                    disabled={resetPassword.length < 8}
                  >
                    <span>确认重置</span>
                  </PrimaryActionButton>
                )}
              </div>
              {appliedPassword !== null && (
                <p role="status" className="text-[12px] text-[var(--lg-text-2)]">
                  密码已重置。复制后发给 {resetTarget.name}，发完点“完成”。
                </p>
              )}
            </motion.form>
          )}
        </div>
      </div>
    </section>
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

      {/* Team & Invitations Management (Owner / Admin only) */}
      {isAdmin && currentUser && (
        <TeamInvitationsSection
          currentUserRole={currentUser.role}
          currentUserId={currentUser.id}
        />
      )}
    </div>
  );
}
