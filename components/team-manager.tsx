'use client';

import { useCallback, useEffect, useState } from 'react';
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
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  Check,
  Copy,
  EyeOff,
  KeyRound,
  Link2,
  MoreHorizontal,
  RefreshCw,
  ShieldBan,
  ShieldCheck,
  Trash2,
  UserPlus,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { isAdminRole, isOwnerRole, type UserRole } from '@/lib/auth/types';
import { INVITE_ACCESS_TEXT } from '@/lib/client/invite-access';
import { api, copyText, formatTime } from '@/lib/client/api';
import { useSessionState } from '@/lib/client/session';
import { RevokeAccessDialog } from './key-governance-actions';
import { ModalDialog } from './ui/modal-dialog';
import { APPLE_SPRING, PrimaryActionButton, SegmentedControl } from './ui/liquid-primitives';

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

const ROLE_LABELS: Record<UserRole, string> = { owner: '站点所有者', admin: '管理员', member: '成员' };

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

/** Members, roles and one-time invitations, shown to site admins. The API enforces the same rules. */
export function TeamManager() {
  const currentUser = useSessionState()?.user ?? null;
  if (!currentUser || !isAdminRole(currentUser.role)) return null;
  return (
    <div className="flex flex-col gap-6 px-5 pb-8 sm:px-7">
      <TeamInvitationsSection currentUserRole={currentUser.role} currentUserId={currentUser.id} />
    </div>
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
    <section className="flex flex-col gap-5">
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
