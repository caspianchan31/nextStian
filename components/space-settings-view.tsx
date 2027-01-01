'use client';

import { useCallback, useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { FloatingPortal } from '@floating-ui/react';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Globe,
  Info,
  Lock,
  Pencil,
  Plus,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  canAssignSpaceRole,
  SPACE_ROLES,
  SPACE_VISIBILITIES,
  type SpaceRole,
  type SpaceVisibility,
  type UserRole,
} from '@/lib/auth/types';
import {
  addSpaceMember,
  DEFAULT_SPACE_SLUG,
  deleteSpace,
  fetchSpace,
  fetchSpaceMembers,
  removeSpaceMember,
  setRememberedSpace,
  SPACE_ROLE_LABELS,
  updateSpace,
  updateSpaceMemberRole,
  VISIBILITY_META,
  type AvailableUserItem,
  type SpaceMemberItem,
  type SpaceSummary,
} from '@/lib/client/spaces';
import { IOSSwitch, PrimaryActionButton } from './ui/liquid-primitives';
import { endOfDayIso, todayInputValue } from '@/lib/client/governance';
import { loadErrorMessage } from '@/lib/client/api';
import { describeSpaceAccess, INVITE_ACCESS_TEXT } from '@/lib/client/invite-access';
import { LoadError } from './load-error';
import { AccessReviewPanel } from './access-review-panel';
import { MemberGrantControls } from './member-grant-controls';
import { WebhooksPanel } from './webhooks-panel';
import { AuditPanel } from './audit-panel';
import { SearchIndexPanel } from './search-index-panel';
import { CollaborationSettingsPanel } from './collab/collaboration-settings-panel';
import { DeletedAssetsPanel } from './deleted-assets-panel';
import { DeletedPagesPanel } from './deleted-pages-panel';
import { BrokenLinksPanel } from './broken-links-panel';
import type { RenderPreview } from './editor-preview';

const MODAL_SPRING = { type: 'spring' as const, stiffness: 420, damping: 32 };

const memberColumnHelper = createColumnHelper<SpaceMemberItem>();

function roleCanEdit(role: SpaceRole): boolean {
  return role === 'owner' || role === 'admin' || role === 'editor';
}

function roleCanManageSpaceAndKeys(role: SpaceRole): boolean {
  return role === 'owner' || role === 'admin';
}

function initialForName(name: string, email: string): string {
  const src = name.trim() || email.trim() || '?';
  return src.slice(0, 1).toUpperCase();
}

function llmsExposureNotice(visibility: SpaceVisibility, slug: string) {
  const endpoint = `/llms.txt?space=${slug}`;
  if (visibility === 'public') {
    return (
      <>
        当前为 <strong className="font-semibold text-[var(--lg-text)]">Public</strong> 空间：
        <code className="lg-mono mx-1 text-[var(--lg-text)]">{endpoint}</code>
        对公网匿名可读，供外部 AI Agent 索引。
      </>
    );
  }
  if (visibility === 'internal') {
    return (
      <>
        当前为 <strong className="font-semibold text-[var(--lg-text)]">Internal</strong> 空间：
        <code className="lg-mono mx-1 text-[var(--lg-text)]">{endpoint}</code>
        仅对登录成员与授权 Bearer Key 开放，不对外公开。
      </>
    );
  }
  return (
    <>
      当前为 <strong className="font-semibold text-[var(--lg-text)]">Private</strong> 空间：
      <code className="lg-mono mx-1 text-[var(--lg-text)]">{endpoint}</code>
      仅对空间成员与授权 Bearer Key 开放，无权返回 404。
    </>
  );
}

interface AddMemberModalProps {
  open: boolean;
  spaceSlug: string;
  availableUsers: AvailableUserItem[];
  assignableRoles: SpaceRole[];
  onClose: () => void;
  onAdded: () => Promise<void>;
}

function AddMemberModal({
  open,
  spaceSlug,
  availableUsers,
  assignableRoles,
  onClose,
  onAdded,
}: AddMemberModalProps) {
  const prefersReducedMotion = useReducedMotion();
  const titleId = useId();
  const defaultRole: SpaceRole = assignableRoles.includes('viewer')
    ? 'viewer'
    : (assignableRoles[0] ?? 'viewer');

  const [mode, setMode] = useState<'pick' | 'email'>('pick');
  const [selectedUserId, setSelectedUserId] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<SpaceRole>(defaultRole);
  const [expiresOn, setExpiresOn] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const transition = prefersReducedMotion ? { duration: 0.01 } : MODAL_SPRING;

  useEffect(() => {
    if (!open) return;
    setMode(availableUsers.length > 0 ? 'pick' : 'email');
    setSelectedUserId(availableUsers[0]?.id ?? '');
    setEmail('');
    setRole(defaultRole);
    setExpiresOn('');
    setError(null);
    setBusy(false);
  }, [availableUsers, defaultRole, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose, open]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);

    if (role !== 'owner' && expiresOn && expiresOn < todayInputValue()) {
      setError('到期日期不能早于今天');
      return;
    }

    const payload = {
      ...(mode === 'pick' && selectedUserId
        ? { userId: selectedUserId, role }
        : { email: email.trim(), role }),
      ...(role !== 'owner' && expiresOn ? { expiresAt: endOfDayIso(expiresOn) } : {}),
    };

    if (!('userId' in payload && payload.userId) && !('email' in payload && payload.email)) {
      setError('请选择一位成员或输入邮箱地址');
      return;
    }

    setBusy(true);
    try {
      const added = await addSpaceMember(spaceSlug, payload);
      await onAdded();
      toast.success('已添加空间成员', {
        description: `${added.name} · ${SPACE_ROLE_LABELS[added.role]}`,
      });
      onClose();
    } catch (err) {
      const message = (err as Error).message || '添加空间成员失败';
      setError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <FloatingPortal>
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={prefersReducedMotion ? { duration: 0.01 } : { duration: 0.16 }}
            onClick={() => {
              if (!busy) onClose();
            }}
            className="fixed inset-0 z-[80] flex items-center justify-center bg-black/28 p-4 backdrop-blur-[8px] dark:bg-black/60"
          >
            <motion.div
              role="dialog"
              aria-modal="true"
              aria-labelledby={titleId}
              initial={{ opacity: 0, scale: 0.96, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97, y: 6 }}
              transition={transition}
              onClick={(event) => event.stopPropagation()}
              className="lg-float w-full max-w-[440px] p-6"
            >
              <div className="mb-4 flex items-start justify-between gap-3">
                <div>
                  <div className="lg-mono text-[11px] font-medium text-[var(--lg-text-3)]">
                    space · {spaceSlug}
                  </div>
                  <h2
                    id={titleId}
                    className="mt-1 text-[16.5px] font-bold tracking-[-0.025em] text-[var(--lg-text)]"
                  >
                    添加空间成员
                  </h2>
                </div>
                <button
                  type="button"
                  aria-label="关闭弹窗"
                  disabled={busy}
                  onClick={onClose}
                  className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--lg-text-3)] hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)]"
                >
                  <X className="h-4 w-4" strokeWidth={1.9} />
                </button>
              </div>

              <form onSubmit={handleSubmit} className="flex flex-col gap-4">
                {availableUsers.length > 0 && (
                  <div className="flex gap-1.5 rounded-[10px] border border-[var(--lg-hairline)] bg-[var(--lg-track)] p-1">
                    <button
                      type="button"
                      onClick={() => setMode('pick')}
                      className={`flex-1 cursor-pointer rounded-[7px] px-3 py-1.5 text-[12px] font-medium transition-colors ${
                        mode === 'pick'
                          ? 'bg-[var(--lg-sheet)] text-[var(--lg-text)] shadow-[var(--lg-shadow-xs)]'
                          : 'text-[var(--lg-text-2)] hover:text-[var(--lg-text)]'
                      }`}
                    >
                      选择团队成员 ({availableUsers.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setMode('email')}
                      className={`flex-1 cursor-pointer rounded-[7px] px-3 py-1.5 text-[12px] font-medium transition-colors ${
                        mode === 'email'
                          ? 'bg-[var(--lg-sheet)] text-[var(--lg-text)] shadow-[var(--lg-shadow-xs)]'
                          : 'text-[var(--lg-text-2)] hover:text-[var(--lg-text)]'
                      }`}
                    >
                      按邮箱添加
                    </button>
                  </div>
                )}

                {mode === 'pick' && availableUsers.length > 0 ? (
                  <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
                    <span>已有成员</span>
                    <select
                      value={selectedUserId}
                      onChange={(event) => setSelectedUserId(event.target.value)}
                      className="lg-input"
                    >
                      {availableUsers.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name} · {u.email}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
                    <span>成员邮箱</span>
                    <input
                      type="email"
                      required
                      autoFocus
                      value={email}
                      onChange={(event) => {
                        setEmail(event.target.value);
                        if (error) setError(null);
                      }}
                      placeholder="member@nextstian.dev"
                      className="lg-input lg-mono"
                    />
                    <span className="text-[11.5px] font-normal text-[var(--lg-text-3)]">
                      需为已在当前站点注册且处于活跃状态的账号邮箱。
                    </span>
                  </label>
                )}

                <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
                  <span>空间角色</span>
                  <div className="relative">
                    <select
                      value={role}
                      onChange={(event) => setRole(event.target.value as SpaceRole)}
                      className="lg-input appearance-none pe-9"
                    >
                      {assignableRoles.map((r) => (
                        <option key={r} value={r}>
                          {r === 'viewer' || r === 'editor'
                            ? `${INVITE_ACCESS_TEXT[r].label}（${SPACE_ROLE_LABELS[r]}）`
                            : SPACE_ROLE_LABELS[r]}
                        </option>
                      ))}
                    </select>
                    <ChevronDown
                      className="pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--lg-text-3)]"
                      strokeWidth={1.9}
                    />
                  </div>
                  <span className="text-[11.5px] font-normal text-[var(--lg-text-3)]">
                    {role === 'owner'
                      ? '拥有该空间全部治理权，可增删空间与任意角色成员。'
                      : role === 'admin'
                        ? '可管理可见性、MCP 策略、Key 与 Editor/Viewer 成员。'
                        : `对方${describeSpaceAccess(role, spaceSlug)}`}
                  </span>
                </label>

                {role !== 'owner' && (
                  <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
                    <span>到期日期（可选）</span>
                    <input
                      type="date"
                      min={todayInputValue()}
                      value={expiresOn}
                      onChange={(event) => setExpiresOn(event.target.value)}
                      className="lg-input"
                    />
                    <span className="text-[11.5px] font-normal text-[var(--lg-text-3)]">
                      留空表示长期有效。
                    </span>
                  </label>
                )}

                {error && (
                  <p className="text-[12px] font-medium text-[var(--lg-red)]" role="alert">
                    {error}
                  </p>
                )}

                <div className="mt-1 flex items-center justify-end gap-2 border-t border-[var(--lg-hairline)] pt-4">
                  <button type="button" disabled={busy} onClick={onClose} className="lg-btn">
                    取消
                  </button>
                  <PrimaryActionButton
                    type="submit"
                    loading={busy}
                    disabled={
                      busy ||
                      (mode === 'pick' && availableUsers.length > 0
                        ? !selectedUserId
                        : !email.trim())
                    }
                  >
                    <UserPlus className="h-3.5 w-3.5" strokeWidth={2} />
                    <span>添加成员</span>
                  </PrimaryActionButton>
                </div>
              </form>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </FloatingPortal>
  );
}

interface ConfirmRemoveModalProps {
  member: SpaceMemberItem | null;
  spaceSlug: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: (member: SpaceMemberItem) => void;
}

function ConfirmRemoveModal({
  member,
  spaceSlug,
  busy,
  onClose,
  onConfirm,
}: ConfirmRemoveModalProps) {
  const prefersReducedMotion = useReducedMotion();
  const titleId = useId();
  const transition = prefersReducedMotion ? { duration: 0.01 } : MODAL_SPRING;

  useEffect(() => {
    if (!member) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, member, onClose]);

  return (
    <FloatingPortal>
      <AnimatePresence>
        {member && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={prefersReducedMotion ? { duration: 0.01 } : { duration: 0.16 }}
            onClick={() => {
              if (!busy) onClose();
            }}
            className="fixed inset-0 z-[80] flex items-center justify-center bg-black/28 p-4 backdrop-blur-[8px] dark:bg-black/60"
          >
            <motion.div
              role="alertdialog"
              aria-modal="true"
              aria-labelledby={titleId}
              initial={{ opacity: 0, scale: 0.96, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97, y: 6 }}
              transition={transition}
              onClick={(event) => event.stopPropagation()}
              className="lg-float w-full max-w-[400px] p-6"
            >
              <h3
                id={titleId}
                className="text-[15.5px] font-bold tracking-[-0.02em] text-[var(--lg-text)]"
              >
                移出空间？账号会保留
              </h3>
              <p className="mt-2 text-[13px] leading-relaxed text-[var(--lg-text-2)]">
                将把 <strong className="font-semibold text-[var(--lg-text)]">{member.name}</strong>（
                <span className="lg-mono text-[12px]">{member.email}</span>）从空间{' '}
                <code className="lg-mono text-[var(--lg-text)]">{spaceSlug}</code> 移除。若本空间为私有，移除后对方将立即失去访问权。
                {member.source === 'oidc' && '该成员由组同步管理，下次登录时若仍在组内会重新添加。'}
              </p>

              <div className="mt-5 flex items-center justify-end gap-2">
                <button type="button" disabled={busy} onClick={onClose} className="lg-btn">
                  取消
                </button>
                <button
                  type="button"
                  disabled={busy}
                  data-confirming="true"
                  onClick={() => onConfirm(member)}
                  className="lg-btn-destructive !h-[34px] !px-3.5"
                >
                  {busy ? '移出中…' : '确认移出'}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </FloatingPortal>
  );
}

interface DeleteSpaceModalProps {
  open: boolean;
  space: SpaceSummary;
  onClose: () => void;
  onDeleted: () => void;
}

function DeleteSpaceModal({ open, space, onClose, onDeleted }: DeleteSpaceModalProps) {
  const prefersReducedMotion = useReducedMotion();
  const titleId = useId();
  const [confirmSlug, setConfirmSlug] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const transition = prefersReducedMotion ? { duration: 0.01 } : MODAL_SPRING;

  useEffect(() => {
    if (!open) return;
    setConfirmSlug('');
    setBusy(false);
    setError(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose, open]);

  const matches = confirmSlug.trim() === space.slug;

  async function handleConfirmDelete(event: FormEvent) {
    event.preventDefault();
    if (!matches || busy) return;
    setBusy(true);
    setError(null);
    try {
      await deleteSpace(space.slug);
      toast.success('知识空间已删除', { description: space.slug });
      onClose();
      onDeleted();
    } catch (err) {
      const message = (err as Error).message || '删除空间失败';
      setError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <FloatingPortal>
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={prefersReducedMotion ? { duration: 0.01 } : { duration: 0.16 }}
            onClick={() => {
              if (!busy) onClose();
            }}
            className="fixed inset-0 z-[80] flex items-center justify-center bg-black/28 p-4 backdrop-blur-[8px] dark:bg-black/60"
          >
            <motion.div
              role="alertdialog"
              aria-modal="true"
              aria-labelledby={titleId}
              initial={{ opacity: 0, scale: 0.96, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97, y: 6 }}
              transition={transition}
              onClick={(event) => event.stopPropagation()}
              className="lg-float w-full max-w-[440px] p-6"
            >
              <div className="flex items-start gap-3">
                <span
                  className="grid h-9 w-9 shrink-0 place-items-center rounded-[11px] border"
                  style={{
                    borderColor: 'rgba(255, 59, 48, 0.24)',
                    background: 'var(--lg-red-soft)',
                    color: 'var(--lg-red)',
                  }}
                >
                  <AlertTriangle className="h-4.5 w-4.5" strokeWidth={2} />
                </span>
                <div>
                  <h3
                    id={titleId}
                    className="text-[15.5px] font-bold tracking-[-0.02em] text-[var(--lg-text)]"
                  >
                    永久删除知识空间
                  </h3>
                  <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
                    此操作将永久删除空间 <code className="lg-mono text-[var(--lg-text)]">{space.slug}</code> 及其下的文档、修订快照与成员配置，且不可恢复。
                  </p>
                </div>
              </div>

              <form onSubmit={handleConfirmDelete} className="mt-4 flex flex-col gap-3.5">
                <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
                  <span>
                    请输入空间标识 <code className="lg-mono text-[var(--lg-red)]">{space.slug}</code> 以确认删除
                  </span>
                  <input
                    type="text"
                    autoFocus
                    value={confirmSlug}
                    onChange={(event) => setConfirmSlug(event.target.value)}
                    placeholder={space.slug}
                    className="lg-input lg-mono"
                  />
                </label>

                {error && (
                  <p className="text-[12px] font-medium text-[var(--lg-red)]" role="alert">
                    {error}
                  </p>
                )}

                <div className="mt-1 flex items-center justify-end gap-2 border-t border-[var(--lg-hairline)] pt-4">
                  <button type="button" disabled={busy} onClick={onClose} className="lg-btn">
                    取消
                  </button>
                  <button
                    type="submit"
                    disabled={!matches || busy}
                    data-confirming={matches ? 'true' : 'false'}
                    className="lg-btn-destructive !h-[34px] !px-3.5 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Trash2 className="h-3.5 w-3.5" strokeWidth={1.9} />
                    <span>{busy ? '删除中…' : '确认删除空间'}</span>
                  </button>
                </div>
              </form>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </FloatingPortal>
  );
}

interface ConfirmPublicVisibilityModalProps {
  open: boolean;
  space: SpaceSummary;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}

function ConfirmPublicVisibilityModal({
  open,
  space,
  busy,
  onClose,
  onConfirm,
}: ConfirmPublicVisibilityModalProps) {
  const prefersReducedMotion = useReducedMotion();
  const titleId = useId();
  const transition = prefersReducedMotion ? { duration: 0.01 } : MODAL_SPRING;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose, open]);

  return (
    <FloatingPortal>
      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={prefersReducedMotion ? { duration: 0.01 } : { duration: 0.16 }}
            onClick={() => {
              if (!busy) onClose();
            }}
            className="fixed inset-0 z-[80] flex items-center justify-center bg-black/28 p-4 backdrop-blur-[8px] dark:bg-black/60"
          >
            <motion.div
              role="alertdialog"
              aria-modal="true"
              aria-labelledby={titleId}
              initial={{ opacity: 0, scale: 0.96, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.97, y: 6 }}
              transition={transition}
              onClick={(event) => event.stopPropagation()}
              className="lg-float w-full max-w-[440px] p-6"
            >
              <div className="flex items-start gap-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[11px] border border-[var(--lg-border-strong)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text)]">
                  <Globe className="h-4.5 w-4.5" strokeWidth={1.9} />
                </span>
                <div className="min-w-0">
                  <div className="lg-mono text-[11px] font-medium text-[var(--lg-text-3)]">
                    space · {space.slug}
                  </div>
                  <h3
                    id={titleId}
                    className="mt-0.5 text-[15.5px] font-bold tracking-[-0.02em] text-[var(--lg-text)]"
                  >
                    确认切换为 Public · 公开？
                  </h3>
                </div>
              </div>

              <p className="mt-3 text-[13px] leading-relaxed text-[var(--lg-text-2)]">
                将空间 <strong className="font-semibold text-[var(--lg-text)]">{space.name}</strong>
                （<code className="lg-mono text-[12px] text-[var(--lg-text)]">{space.slug}</code>）切换为{' '}
                <strong className="font-semibold text-[var(--lg-text)]">Public · 公开</strong> 后，该空间内所有文档将对互联网匿名访客可读，并出现在匿名{' '}
                <code className="lg-mono text-[12px] text-[var(--lg-text)]">
                  /llms.txt?space={space.slug}
                </code>{' '}
                与搜索结果中。
              </p>

              <div className="mt-3.5 rounded-[12px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3.5 py-2.5 text-[12px] leading-relaxed text-[var(--lg-text-2)]">
                请确认该空间不包含内部机密、凭据或仅限团队查阅的文档；如仅需团队成员可读，建议保持{' '}
                <strong className="font-medium text-[var(--lg-text)]">Internal · 团队内</strong>。
              </div>

              <div className="mt-5 flex items-center justify-end gap-2.5 border-t border-[var(--lg-hairline)] pt-4">
                <button
                  type="button"
                  disabled={busy}
                  onClick={onClose}
                  className="lg-btn lg-btn-pill !px-4"
                >
                  取消
                </button>
                <PrimaryActionButton
                  loading={busy}
                  disabled={busy}
                  onClick={onConfirm}
                  className="lg-btn-pill !border-[#18181B] !bg-[#18181B] !px-4 !text-white hover:!bg-[#27272A] dark:!border-[#F4F4F5] dark:!bg-[#F4F4F5] dark:!text-[#090A0D] dark:hover:!bg-white"
                >
                  <span>确认设为公开</span>
                </PrimaryActionButton>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </FloatingPortal>
  );
}

export interface SpaceSettingsViewProps {
  initialSpace: SpaceSummary;
  initialMembers: SpaceMemberItem[];
  initialAvailableUsers: AvailableUserItem[];
  actorSiteRole: UserRole;
  actorUserId: string;
  renderPreview: RenderPreview;
}

export function SpaceSettingsView({
  initialSpace,
  initialMembers,
  initialAvailableUsers,
  actorSiteRole,
  renderPreview,
}: SpaceSettingsViewProps) {
  const router = useRouter();
  const [space, setSpace] = useState<SpaceSummary>(initialSpace);
  const [members, setMembers] = useState<SpaceMemberItem[]>(initialMembers);
  const [availableUsers, setAvailableUsers] =
    useState<AvailableUserItem[]>(initialAvailableUsers);
  const [editingMeta, setEditingMeta] = useState(false);
  const [draftName, setDraftName] = useState(initialSpace.name);
  const [draftDescription, setDraftDescription] = useState(initialSpace.description);
  const [savingMeta, setSavingMeta] = useState(false);
  const [updatingVisibility, setUpdatingVisibility] = useState(false);
  const [updatingMcp, setUpdatingMcp] = useState(false);
  const [updatingBlockEditor, setUpdatingBlockEditor] = useState(false);
  const [busyMemberId, setBusyMemberId] = useState<string | null>(null);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<SpaceMemberItem | null>(null);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [confirmPublicOpen, setConfirmPublicOpen] = useState(false);
  const [spaceLoadError, setSpaceLoadError] = useState<string | null>(null);
  const [membersLoadError, setMembersLoadError] = useState<string | null>(null);
  const loadError = membersLoadError ?? spaceLoadError;

  useEffect(() => {
    setSpace(initialSpace);
    setDraftName(initialSpace.name);
    setDraftDescription(initialSpace.description);
    setMembers(initialMembers);
    setAvailableUsers(initialAvailableUsers);
    setConfirmPublicOpen(false);
    setRememberedSpace(initialSpace.slug);
  }, [initialAvailableUsers, initialMembers, initialSpace]);

  const reloadMembers = useCallback(async () => {
    if (!space.canManage) return;
    try {
      const data = await fetchSpaceMembers(space.slug);
      setMembers(data.members);
      if (Array.isArray(data.availableUsers)) {
        setAvailableUsers(data.availableUsers);
      }
      setSpace((prev) => ({ ...prev, memberCount: data.members.length }));
      setMembersLoadError(null);
    } catch (error) {
      setMembersLoadError(loadErrorMessage(error));
    }
  }, [space.canManage, space.slug]);

  const reloadSpace = useCallback(async (keepDrafts = false) => {
    try {
      const latest = await fetchSpace(space.slug);
      setSpace(latest);
      if (!keepDrafts) {
        setDraftName(latest.name);
        setDraftDescription(latest.description);
      }
      setSpaceLoadError(null);
    } catch (error) {
      setSpaceLoadError(loadErrorMessage(error));
    }
  }, [space.slug]);

  // Keep synced with live Wave 2A API on mount when available.
  useEffect(() => {
    void reloadSpace();
    if (space.canManage) {
      void reloadMembers();
    }
  }, [reloadMembers, reloadSpace, space.canManage]);

  const assignableRoles = useMemo(
    () =>
      SPACE_ROLES.filter((role) =>
        canAssignSpaceRole(actorSiteRole, space.myRole, role),
      ),
    [actorSiteRole, space.myRole],
  );

  const ownerCount = useMemo(
    () => members.filter((m) => m.role === 'owner' || m.isSiteOwner).length,
    [members],
  );

  const canDeleteSpace =
    space.slug !== DEFAULT_SPACE_SLUG &&
    (actorSiteRole === 'owner' || space.myRole === 'owner');

  async function commitVisibilityChange(nextVisibility: SpaceVisibility): Promise<boolean> {
    if (!space.canManage || updatingVisibility || space.visibility === nextVisibility) {
      return false;
    }
    const previous = space.visibility;
    setSpace((prev) => ({ ...prev, visibility: nextVisibility }));
    setUpdatingVisibility(true);
    try {
      const updated = await updateSpace(space.slug, { visibility: nextVisibility });
      setSpace(updated);
      toast.success('空间可见性已更新', {
        description: `${space.slug} · ${VISIBILITY_META[updated.visibility].cardTitle}`,
      });
      router.refresh();
      return true;
    } catch (error) {
      setSpace((prev) => ({ ...prev, visibility: previous }));
      toast.error((error as Error).message || '更新可见性失败');
      return false;
    } finally {
      setUpdatingVisibility(false);
    }
  }

  function handleVisibilityChange(nextVisibility: SpaceVisibility) {
    if (!space.canManage || updatingVisibility || space.visibility === nextVisibility) return;
    if (
      nextVisibility === 'public' &&
      (space.visibility === 'private' || space.visibility === 'internal')
    ) {
      setConfirmPublicOpen(true);
      return;
    }
    void commitVisibilityChange(nextVisibility);
  }

  async function handleConfirmPublicVisibility() {
    const ok = await commitVisibilityChange('public');
    if (ok) {
      setConfirmPublicOpen(false);
    }
  }

  async function handleMcpWriteToggle(nextAllow: boolean) {
    if (!space.canManage || updatingMcp || space.allowMcpWrite === nextAllow) return;
    const previous = space.allowMcpWrite;
    setSpace((prev) => ({ ...prev, allowMcpWrite: nextAllow }));
    setUpdatingMcp(true);
    try {
      const updated = await updateSpace(space.slug, { allowMcpWrite: nextAllow });
      setSpace(updated);
      toast.success(nextAllow ? '已允许 MCP 写入' : '已关闭 MCP 写入', {
        description: nextAllow
          ? `持有写权限 Key 可对 ${space.slug} 执行写入工具`
          : `${space.slug} 仅对 MCP 开放只读工具`,
      });
      router.refresh();
    } catch (error) {
      setSpace((prev) => ({ ...prev, allowMcpWrite: previous }));
      toast.error((error as Error).message || '更新 MCP 写入策略失败');
    } finally {
      setUpdatingMcp(false);
    }
  }

  async function handleBlockEditorToggle(next: boolean) {
    if (!space.canManage || updatingBlockEditor || space.blockEditor === next) return;
    const previous = space.blockEditor;
    setSpace((prev) => ({ ...prev, blockEditor: next }));
    setUpdatingBlockEditor(true);
    try {
      const updated = await updateSpace(space.slug, { blockEditor: next });
      setSpace(updated);
      toast.success(next ? '已开启块编辑' : '已关闭块编辑', {
        description: next
          ? `${space.slug} 的页面可在编辑页选用块编辑`
          : `${space.slug} 仅使用源码编辑，页面内容保持不变`,
      });
      router.refresh();
    } catch (error) {
      setSpace((prev) => ({ ...prev, blockEditor: previous }));
      toast.error((error as Error).message || '更新块编辑设置失败');
    } finally {
      setUpdatingBlockEditor(false);
    }
  }

  async function handleSaveMeta(event: FormEvent) {
    event.preventDefault();
    const cleanName = draftName.trim();
    if (!cleanName || savingMeta) return;
    setSavingMeta(true);
    try {
      const updated = await updateSpace(space.slug, {
        name: cleanName,
        description: draftDescription.trim(),
      });
      setSpace(updated);
      setEditingMeta(false);
      toast.success('空间信息已更新', { description: updated.name });
      router.refresh();
    } catch (error) {
      toast.error((error as Error).message || '更新空间信息失败');
    } finally {
      setSavingMeta(false);
    }
  }

  const handleRoleChange = useCallback(
    async (member: SpaceMemberItem, nextRole: SpaceRole) => {
      if (member.role === nextRole) return;
      setBusyMemberId(member.userId);
      try {
        await updateSpaceMemberRole(space.slug, member.userId, nextRole);
        await reloadMembers();
        toast.success(member.source === 'oidc' ? '成员角色已更新，并转为手动授予' : '成员角色已更新', {
          description: `${member.name} → ${SPACE_ROLE_LABELS[nextRole]}`,
        });
      } catch (error) {
        toast.error((error as Error).message || '调整角色失败');
      } finally {
        setBusyMemberId(null);
      }
    },
    [reloadMembers, space.slug],
  );

  const handleConfirmRemove = useCallback(
    async (member: SpaceMemberItem) => {
      setBusyMemberId(member.userId);
      try {
        await removeSpaceMember(space.slug, member.userId);
        setRemoveTarget(null);
        await reloadMembers();
        toast.success('已移出空间', { description: member.name });
      } catch (error) {
        toast.error((error as Error).message || '移出空间失败');
      } finally {
        setBusyMemberId(null);
      }
    },
    [reloadMembers, space.slug],
  );

  const columns = useMemo(
    () => [
      memberColumnHelper.display({
        id: 'member',
        header: '成员',
        cell: (info) => {
          const member = info.row.original;
          return (
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full border border-[var(--lg-border)] bg-[var(--lg-tile)] text-[11.5px] font-semibold text-[var(--lg-text)]">
                {initialForName(member.name, member.email)}
              </span>
              <div className="min-w-0">
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                  <span className="font-medium text-[var(--lg-text)]">{member.name}</span>
                  <span className="text-[var(--lg-text-3)]">·</span>
                  <span className="lg-mono max-w-full truncate text-[12px] text-[var(--lg-text-2)]">
                    {member.email}
                  </span>
                  {member.isSiteOwner && (
                    <span className="lg-chip !rounded-full !px-2 !py-0 !text-[10px]">
                      站点 Owner
                    </span>
                  )}
                </div>
                <MemberGrantControls
                  spaceSlug={space.slug}
                  member={member}
                  canEdit={
                    space.canManage &&
                    !member.isSiteOwner &&
                    canAssignSpaceRole(actorSiteRole, space.myRole, member.role)
                  }
                  onChanged={reloadMembers}
                />
              </div>
            </div>
          );
        },
      }),
      memberColumnHelper.accessor('role', {
        header: '角色',
        cell: (info) => {
          const member = info.row.original;
          const isLastOwner = member.role === 'owner' && ownerCount <= 1;
          const canEditThisRow =
            space.canManage &&
            !member.isSiteOwner &&
            !isLastOwner &&
            canAssignSpaceRole(actorSiteRole, space.myRole, member.role);
          const options = canEditThisRow ? assignableRoles : [member.role];
          const isBusy = busyMemberId === member.userId;

          return (
            <div className="relative inline-flex items-center">
              <select
                aria-label={`调整 ${member.name} 的空间角色`}
                value={member.role}
                disabled={!canEditThisRow || isBusy}
                onChange={(event) =>
                  void handleRoleChange(member, event.target.value as SpaceRole)
                }
                className="h-[30px] cursor-pointer appearance-none rounded-[9px] border border-[var(--lg-border-strong)] bg-[var(--lg-sheet)] ps-2.5 pe-7 text-[12.5px] font-medium text-[var(--lg-text)] shadow-[var(--lg-shadow-xs)] outline-none transition-colors hover:border-black/20 focus:border-[var(--lg-ink)] focus:ring-2 focus:ring-[var(--lg-focus-ring)] disabled:cursor-default disabled:opacity-75 dark:bg-[var(--lg-surface-subtle)] dark:hover:border-white/25"
              >
                {options.map((r) => (
                  <option key={r} value={r}>
                    {SPACE_ROLE_LABELS[r]}
                  </option>
                ))}
              </select>
              <ChevronDown
                className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--lg-text-3)]"
                strokeWidth={1.85}
              />
            </div>
          );
        },
      }),
      memberColumnHelper.display({
        id: 'read',
        header: '阅读与检索',
        cell: () => (
          <div className="flex justify-center">
            <Check className="h-4 w-4 text-[var(--lg-text)]" strokeWidth={1.9} />
          </div>
        ),
      }),
      memberColumnHelper.display({
        id: 'edit',
        header: '编辑与审批',
        cell: (info) => {
          const allowed = roleCanEdit(info.row.original.role);
          return (
            <div className="flex justify-center">
              {allowed ? (
                <Check className="h-4 w-4 text-[var(--lg-text)]" strokeWidth={1.9} />
              ) : (
                <span className="text-[13px] text-[var(--lg-text-3)]">—</span>
              )}
            </div>
          );
        },
      }),
      memberColumnHelper.display({
        id: 'admin',
        header: '空间与 Key 管理',
        cell: (info) => {
          const allowed = roleCanManageSpaceAndKeys(info.row.original.role);
          return (
            <div className="flex justify-center">
              {allowed ? (
                <Check className="h-4 w-4 text-[var(--lg-text)]" strokeWidth={1.9} />
              ) : (
                <span className="text-[13px] text-[var(--lg-text-3)]">—</span>
              )}
            </div>
          );
        },
      }),
      memberColumnHelper.display({
        id: 'actions',
        header: '操作',
        cell: (info) => {
          const member = info.row.original;
          const isProtectedOwner =
            member.isSiteOwner || (member.role === 'owner' && ownerCount <= 1);
          const canRemove =
            space.canManage &&
            !isProtectedOwner &&
            canAssignSpaceRole(actorSiteRole, space.myRole, member.role);

          if (isProtectedOwner) {
            return (
              <div className="shrink-0 whitespace-nowrap text-end text-[12.5px] text-[var(--lg-text-3)]">
                空间所有者
              </div>
            );
          }

          if (!canRemove) {
            return (
              <div className="shrink-0 whitespace-nowrap text-end text-[12.5px] text-[var(--lg-text-3)]">
                —
              </div>
            );
          }

          return (
            <div className="flex shrink-0 justify-end whitespace-nowrap">
              <button
                type="button"
                disabled={busyMemberId === member.userId}
                onClick={() => setRemoveTarget(member)}
                className="lg-btn-destructive !h-[28px] shrink-0 whitespace-nowrap !px-2.5"
              >
                移出空间
              </button>
            </div>
          );
        },
      }),
    ],
    [
      actorSiteRole,
      assignableRoles,
      busyMemberId,
      handleRoleChange,
      ownerCount,
      reloadMembers,
      space.canManage,
      space.myRole,
      space.slug,
    ],
  );

  const table = useReactTable({
    data: members,
    columns,
    getCoreRowModel: getCoreRowModel(),
  });

  return (
    <div className="mx-auto flex w-full max-w-[1060px] flex-1 flex-col gap-5 px-5 py-7 sm:px-9 sm:py-8">
      {loadError && (
        <div className="rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)]">
          <LoadError
            title="没能读取最新的空间数据，下面显示的内容可能已过时"
            message={loadError}
            onRetry={() => {
              void reloadSpace(editingMeta);
              void reloadMembers();
            }}
          />
        </div>
      )}
      {/* Page Header (Screen B exact typography & hierarchy) */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="lg-mono text-[12px] font-medium text-[var(--lg-text-3)]">
            多空间治理 · {space.slug}
          </div>
          <h1 className="mt-1.5 text-[1.6rem] font-bold leading-[1.2] tracking-[-0.03em] text-[var(--lg-text)] sm:text-[1.75rem]">
            空间可见性与成员权限矩阵
          </h1>
          <p className="mt-1.5 text-[13.5px] leading-relaxed text-[var(--lg-text-2)]">
            为每个知识空间独立配置公开范围、成员角色、/llms.txt 暴露策略与 Outbound Webhooks 推送。
          </p>
        </div>

        {space.canManage && (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => setEditingMeta((v) => !v)}
              className="lg-btn lg-btn-sm"
            >
              <Pencil className="h-3.5 w-3.5 text-[var(--lg-text-2)]" strokeWidth={1.85} />
              <span>{editingMeta ? '收起信息' : '编辑名称与简介'}</span>
            </button>
            {canDeleteSpace && (
              <button
                type="button"
                onClick={() => setDeleteModalOpen(true)}
                className="lg-btn-destructive"
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.85} />
                <span>删除空间</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Collapsible Space Metadata Editor */}
      <AnimatePresence initial={false}>
        {editingMeta && space.canManage && (
          <motion.form
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.16 }}
            onSubmit={handleSaveMeta}
            className="flex flex-col gap-3.5 rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-5"
          >
            <div className="grid gap-3.5 md:grid-cols-2">
              <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
                <span>空间名称</span>
                <input
                  type="text"
                  required
                  maxLength={80}
                  value={draftName}
                  onChange={(event) => setDraftName(event.target.value)}
                  className="lg-input"
                />
              </label>
              <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
                <span>空间简介</span>
                <input
                  type="text"
                  maxLength={300}
                  value={draftDescription}
                  onChange={(event) => setDraftDescription(event.target.value)}
                  placeholder="补充该知识空间的用途与受众"
                  className="lg-input"
                />
              </label>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="lg-mono text-[11.5px] text-[var(--lg-text-3)]">
                {space.docCount} 篇文档 · v{space.version}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setEditingMeta(false);
                    setDraftName(space.name);
                    setDraftDescription(space.description);
                  }}
                  className="lg-btn lg-btn-sm"
                >
                  取消
                </button>
                <PrimaryActionButton
                  type="submit"
                  loading={savingMeta}
                  disabled={!draftName.trim() || savingMeta}
                  className="lg-btn-sm"
                >
                  <span>保存信息</span>
                </PrimaryActionButton>
              </div>
            </div>
          </motion.form>
        )}
      </AnimatePresence>

      {/* Section 1: Space Visibility Card (Screen B upper card) */}
      <section className="rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] shadow-[var(--lg-shadow-xs)]">
        <div className="p-5">
          <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[14px] font-semibold tracking-[-0.015em] text-[var(--lg-text)]">
              空间可见性
            </h2>
            {space.name && space.name !== space.slug && (
              <span className="text-[12px] text-[var(--lg-text-3)]">
                {space.name}
                {space.description ? ` · ${space.description}` : ''}
              </span>
            )}
          </div>

          <div
            role="radiogroup"
            aria-label="空间可见性"
            className="grid grid-cols-1 gap-3 md:grid-cols-3"
          >
            {SPACE_VISIBILITIES.map((vis) => {
              const selected = space.visibility === vis;
              const meta = VISIBILITY_META[vis];
              return (
                <button
                  key={vis}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={!space.canManage || updatingVisibility}
                  onClick={() => void handleVisibilityChange(vis)}
                  className={`flex items-start gap-2.5 rounded-[12px] p-4 text-start transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--lg-focus-ring)] disabled:cursor-default ${
                    selected
                      ? 'border-[1.5px] border-[#18181B] bg-white shadow-[0_2px_10px_-2px_rgba(0,0,0,0.08)] dark:border-[#F4F4F5] dark:bg-[#191C25] dark:shadow-[0_2px_12px_rgba(0,0,0,0.45)]'
                      : 'border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] hover:border-[var(--lg-border-strong)] hover:bg-[var(--lg-sheet)] disabled:hover:border-[var(--lg-border)] disabled:hover:bg-[var(--lg-surface-subtle)]'
                  } ${space.canManage ? 'cursor-pointer' : ''}`}
                >
                  <span
                    className={`mt-0.5 grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full transition-colors ${
                      selected
                        ? 'bg-[#18181B] text-white dark:bg-[#F4F4F5] dark:text-[#090A0D]'
                        : 'border border-black/20 bg-transparent dark:border-white/25'
                    }`}
                  >
                    {selected && <Check className="h-3 w-3" strokeWidth={2.8} />}
                  </span>

                  <span className="min-w-0">
                    <span className="block text-[13.5px] font-semibold tracking-[-0.01em] text-[var(--lg-text)]">
                      {meta.cardTitle}
                    </span>
                    <span className="mt-1 block text-[12px] leading-snug text-[var(--lg-text-2)]">
                      {meta.cardDesc}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Footer Hairline Bar: Dynamic /llms.txt?space=<slug> Policy + Apple Green MCP Write Switch */}
        <div className="flex flex-col gap-3 rounded-b-[16px] border-t border-[var(--lg-hairline)] bg-[var(--lg-surface-subtle)]/70 px-5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-2 text-[12px] leading-relaxed text-[var(--lg-text-2)] sm:items-center">
            <Info
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--lg-text-3)] sm:mt-0"
              strokeWidth={1.8}
            />
            <span className="min-w-0 break-words">
              {llmsExposureNotice(space.visibility, space.slug)}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2.5 whitespace-nowrap">
            <IOSSwitch
              checked={space.allowMcpWrite}
              disabled={!space.canManage || updatingMcp}
              onChange={(next) => void handleMcpWriteToggle(next)}
              label="允许 MCP 写入"
            />
            <span className="whitespace-nowrap text-[12.5px] font-medium text-[var(--lg-text)]">
              允许 MCP 写入
            </span>
          </div>
        </div>
      </section>

      <section className="flex items-center justify-between gap-4 rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] p-5 shadow-[var(--lg-shadow-xs)]">
        <div className="min-w-0">
          <h2 className="text-[14px] font-semibold tracking-[-0.015em] text-[var(--lg-text)]">
            块编辑
          </h2>
          <p className="mt-1 text-[12px] leading-relaxed text-[var(--lg-text-2)]">
            默认开启，编辑页默认用块编辑打开，随时可以切到源码。页面仍以 MDX 源码保存。打不开块编辑或大部分是组件的页面会用源码打开。关闭后只能编辑源码。
          </p>
        </div>
        <IOSSwitch
          checked={space.blockEditor}
          disabled={!space.canManage || updatingBlockEditor}
          onChange={(next) => void handleBlockEditorToggle(next)}
          label="块编辑"
        />
      </section>

      {/* Section 2: Member Role Matrix Table (Screen B lower card) */}
      {space.canManage ? (
        <>
          <section className="overflow-hidden rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] shadow-[var(--lg-shadow-xs)]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--lg-hairline)] px-5 py-4">
            <h2 className="text-[14px] font-semibold tracking-[-0.015em] text-[var(--lg-text)]">
              成员角色矩阵 · <span className="tabular-nums">{members.length}</span> 名成员
            </h2>

            <PrimaryActionButton
              onClick={() => setAddModalOpen(true)}
              className="lg-btn-sm !h-[34px] !px-3.5"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2.2} />
              <span>添加空间成员</span>
            </PrimaryActionButton>
          </div>

          {members.length === 0 ? (
            <div className="px-5 py-10 text-center text-[13px] text-[var(--lg-text-3)]">
              当前空间尚未添加显式成员，点击右上角「+ 添加空间成员」开始授权。
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[680px] border-separate border-spacing-0 max-sm:block max-sm:min-w-0">
                <thead className="max-sm:hidden">
                  {table.getHeaderGroups().map((headerGroup) => (
                    <tr key={headerGroup.id} className="bg-[var(--lg-surface-subtle)]/70">
                      {headerGroup.headers.map((header) => {
                        const centered =
                          header.id === 'read' ||
                          header.id === 'edit' ||
                          header.id === 'admin';
                        const isRight = header.id === 'actions';
                        return (
                          <th
                            key={header.id}
                            className={`whitespace-nowrap border-b border-[var(--lg-hairline)] px-4 py-3 text-[12px] font-medium text-[var(--lg-text-3)] sm:px-5 ${
                              centered
                                ? 'text-center'
                                : isRight
                                  ? 'text-end'
                                  : 'text-start'
                            }`}
                          >
                            {header.isPlaceholder
                              ? null
                              : flexRender(
                                  header.column.columnDef.header,
                                  header.getContext(),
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
                        className="transition-colors hover:bg-[var(--lg-surface-subtle)]/60 max-sm:flex max-sm:flex-wrap max-sm:items-center max-sm:justify-between max-sm:border-b max-sm:border-[var(--lg-hairline)] max-sm:py-2"
                      >
                        {row.getVisibleCells().map((cell) => (
                          <td
                            key={cell.id}
                            className={`px-4 py-3.5 align-middle text-[13px] sm:px-5 max-sm:!border-b-0 max-sm:!py-1.5 ${
                              cell.column.id === 'actions' ? 'shrink-0 whitespace-nowrap' : ''
                            } ${cell.column.id === 'member' ? 'max-sm:w-full' : ''} ${
                              ['read', 'edit', 'admin'].includes(cell.column.id) ? 'max-sm:hidden' : ''
                            } ${isLast ? '' : 'border-b border-[var(--lg-hairline)]'}`}
                          >
                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          </section>

          {/* Section 3: Outbound Webhooks Panel (v0.5) */}
          <WebhooksPanel spaceSlug={space.slug} canManage={space.canManage} />
          <AccessReviewPanel spaceSlug={space.slug} onApproved={reloadMembers} />
          <AuditPanel spaceSlug={space.slug} />
          <CollaborationSettingsPanel spaceSlug={space.slug} />
          <DeletedAssetsPanel spaceSlug={space.slug} />
        </>
      ) : (
        <section className="flex items-start gap-3.5 rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-5">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[11px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] text-[var(--lg-text-2)]">
            <Lock className="h-4 w-4" strokeWidth={1.85} />
          </span>
          <div className="min-w-0">
            <h2 className="text-[14px] font-semibold text-[var(--lg-text)]">
              只读视图 · 需要空间管理权限
            </h2>
            <p className="mt-1 text-[13px] leading-relaxed text-[var(--lg-text-2)]">
              你当前在空间 <code className="lg-mono text-[var(--lg-text)]">{space.slug}</code> 的有效角色为{' '}
              <span className="lg-chip">
                {space.myRole ? SPACE_ROLE_LABELS[space.myRole] : '访客（只读）'}
              </span>
              ，仅空间 <code className="lg-mono">Owner</code> 或{' '}
              <code className="lg-mono">Admin</code> 可修改空间可见性、MCP 写入策略与成员角色矩阵。
            </p>
          </div>
        </section>
      )}

      <DeletedPagesPanel spaceSlug={space.slug} renderPreview={renderPreview} />

      <BrokenLinksPanel spaceSlug={space.slug} />

      <SearchIndexPanel siteRole={actorSiteRole} />

      {/* Modals */}
      <ConfirmPublicVisibilityModal
        open={confirmPublicOpen}
        space={space}
        busy={updatingVisibility}
        onClose={() => setConfirmPublicOpen(false)}
        onConfirm={() => void handleConfirmPublicVisibility()}
      />

      <AddMemberModal
        open={addModalOpen}
        spaceSlug={space.slug}
        availableUsers={availableUsers}
        assignableRoles={assignableRoles}
        onClose={() => setAddModalOpen(false)}
        onAdded={reloadMembers}
      />

      <ConfirmRemoveModal
        member={removeTarget}
        spaceSlug={space.slug}
        busy={busyMemberId !== null}
        onClose={() => setRemoveTarget(null)}
        onConfirm={(member) => void handleConfirmRemove(member)}
      />

      <DeleteSpaceModal
        open={deleteModalOpen}
        space={space}
        onClose={() => setDeleteModalOpen(false)}
        onDeleted={() => {
          setRememberedSpace(DEFAULT_SPACE_SLUG);
          router.refresh();
          router.push(`/spaces/${DEFAULT_SPACE_SLUG}`);
        }}
      />
    </div>
  );
}
