'use client';

import { useCallback, useEffect, useId, useMemo, useState, type FormEvent } from 'react';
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
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  KeyRound,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  RotateCw,
  Send,
  ShieldCheck,
  Trash2,
  Webhook,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { WEBHOOK_EVENTS, type WebhookEvent } from '@/lib/auth/types';
import { copyText, formatTime } from '@/lib/client/api';
import { formatRelativeTime } from '@/lib/client/proposals';
import {
  createSpaceWebhook,
  deleteSpaceWebhook,
  fetchSpaceWebhooks,
  formatWebhookEventLabel,
  testSpaceWebhook,
  updateSpaceWebhook,
  WEBHOOK_EVENT_META,
  type WebhookDeliveryItem,
  type WebhookItem,
} from '@/lib/client/webhooks';
import { IOSSwitch, PrimaryActionButton } from './ui/liquid-primitives';
import { ModalDialog } from './ui/modal-dialog';

const MODAL_SPRING = { type: 'spring' as const, stiffness: 420, damping: 32 };

const DOC_EVENTS: readonly WebhookEvent[] = WEBHOOK_EVENTS.filter(
  (event) => WEBHOOK_EVENT_META[event].group === 'doc',
);
const PROPOSAL_EVENTS: readonly WebhookEvent[] = WEBHOOK_EVENTS.filter(
  (event) => WEBHOOK_EVENT_META[event].group === 'proposal',
);

function generateClientWebhookSecret(): string {
  const bytes = new Uint8Array(24);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `whsec_${hex}`;
}

function validateClientWebhookUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return '请输入目标 Webhook URL';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '请输入合法的公网 https:// 回调地址';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return '仅允许公网 https:// 端点（严防 SSRF）';
  }
  if (parsed.username || parsed.password) {
    return 'URL 中不允许携带认证凭据（user:pass@）';
  }
  return null;
}

function formatDeliveryFailureLabel(delivery: WebhookDeliveryItem): string {
  if (delivery.error) {
    const lower = delivery.error.toLowerCase();
    if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('abort')) {
      return `超时 · ${delivery.durationMs} ms`;
    }
    if (lower.includes('redirect')) {
      return `重定向被拒 · ${delivery.durationMs} ms`;
    }
    if (lower.includes('ssrf') || lower.includes('private') || lower.includes('blocked')) {
      return `SSRF 已拦截 · ${delivery.durationMs} ms`;
    }
    if (delivery.statusCode !== null) {
      return `${delivery.statusCode} Error · ${delivery.durationMs} ms`;
    }
    const shortError = delivery.error.length > 26 ? `${delivery.error.slice(0, 26)}…` : delivery.error;
    return `${shortError} · ${delivery.durationMs} ms`;
  }
  if (delivery.statusCode !== null) {
    return `${delivery.statusCode} Error · ${delivery.durationMs} ms`;
  }
  return `投递失败 · ${delivery.durationMs} ms`;
}

function shortRequestTarget(delivery: WebhookDeliveryItem): string {
  const cleanId = delivery.requestId.replace(/^whr_/, '');
  const shortId = cleanId.slice(0, 8);
  if (delivery.event === 'webhook.test' || delivery.event === 'webhook.ping') {
    return `Ping #${shortId}`;
  }
  return `${formatWebhookEventLabel(delivery.event)} · #${shortId}`;
}

interface WebhookOverflowMenuProps {
  webhook: WebhookItem;
  rotating: boolean;
  onEdit: () => void;
  onRotateSecret: () => void;
  onDelete: () => void;
}

function WebhookOverflowMenu({
  webhook,
  rotating,
  onEdit,
  onRotateSecret,
  onDelete,
}: WebhookOverflowMenuProps) {
  const [open, setOpen] = useState(false);
  const prefersReducedMotion = useReducedMotion();
  const { refs, floatingStyles, context } = useFloating({
    open,
    onOpenChange: setOpen,
    placement: 'bottom-end',
    whileElementsMounted: autoUpdate,
    middleware: [offset(6), flip(), shift({ padding: 8 })],
  });

  const click = useClick(context);
  const dismiss = useDismiss(context);
  const role = useRole(context, { role: 'menu' });
  const { getReferenceProps, getFloatingProps } = useInteractions([click, dismiss, role]);

  return (
    <>
      <button
        ref={refs.setReference}
        type="button"
        aria-label={`更多操作：${webhook.name}`}
        className="inline-flex h-[30px] w-[30px] shrink-0 cursor-pointer items-center justify-center rounded-[9px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] text-[var(--lg-text-2)] transition-colors hover:border-[var(--lg-border-strong)] hover:bg-[var(--lg-surface-subtle)] hover:text-[var(--lg-text)]"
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
              className="z-[75]"
              {...getFloatingProps()}
            >
              <motion.div
                initial={{ opacity: 0, y: -4, scale: 0.96 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -3, scale: 0.97 }}
                transition={prefersReducedMotion ? { duration: 0.01 } : MODAL_SPRING}
                className="lg-float min-w-[168px] p-1.5"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOpen(false);
                    onEdit();
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-[9px] px-2.5 py-2 text-start text-[12.5px] font-medium text-[var(--lg-text)] transition-colors hover:bg-[var(--lg-accent-soft)]"
                >
                  <Pencil className="h-3.5 w-3.5 text-[var(--lg-text-2)]" strokeWidth={1.85} />
                  <span>编辑订阅</span>
                </button>

                <button
                  type="button"
                  role="menuitem"
                  disabled={rotating}
                  onClick={() => {
                    setOpen(false);
                    onRotateSecret();
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-[9px] px-2.5 py-2 text-start text-[12.5px] font-medium text-[var(--lg-text)] transition-colors hover:bg-[var(--lg-accent-soft)] disabled:opacity-50"
                >
                  <RotateCw
                    className={`h-3.5 w-3.5 text-[var(--lg-text-2)] ${rotating ? 'animate-spin' : ''}`}
                    strokeWidth={1.85}
                  />
                  <span>轮换签名密钥</span>
                </button>

                <div className="my-1 h-px bg-[var(--lg-hairline)]" />

                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setOpen(false);
                    onDelete();
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-[9px] px-2.5 py-2 text-start text-[12.5px] font-medium text-[var(--lg-red)] transition-colors hover:bg-[var(--lg-red-soft)]"
                >
                  <Trash2 className="h-3.5 w-3.5" strokeWidth={1.85} />
                  <span>删除 Webhook</span>
                </button>
              </motion.div>
            </div>
          )}
        </AnimatePresence>
      </FloatingPortal>
    </>
  );
}

interface WebhookFormModalProps {
  open: boolean;
  spaceSlug: string;
  editing: WebhookItem | null;
  onClose: () => void;
  onSaved: (result: { webhook: WebhookItem; signingSecret: string | null }) => Promise<void>;
}

function WebhookFormModal({
  open,
  spaceSlug,
  editing,
  onClose,
  onSaved,
}: WebhookFormModalProps) {
  const prefersReducedMotion = useReducedMotion();
  const titleId = useId();
  const transition = prefersReducedMotion ? { duration: 0.01 } : MODAL_SPRING;

  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [secret, setSecret] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [selectedEvents, setSelectedEvents] = useState<WebhookEvent[]>([...WEBHOOK_EVENTS]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (editing) {
      setName(editing.name);
      setUrl(editing.url);
      setSecret('');
      setEnabled(editing.enabled);
      setSelectedEvents(editing.events.length > 0 ? [...editing.events] : ['doc.updated']);
    } else {
      setName('');
      setUrl('');
      setSecret('');
      setEnabled(true);
      setSelectedEvents([...WEBHOOK_EVENTS]);
    }
    setError(null);
    setBusy(false);
  }, [editing, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose, open]);

  const allSelected = selectedEvents.length === WEBHOOK_EVENTS.length;

  function toggleEvent(eventKey: WebhookEvent) {
    setSelectedEvents((prev) =>
      prev.includes(eventKey)
        ? prev.filter((item) => item !== eventKey)
        : WEBHOOK_EVENTS.filter((item) => item === eventKey || prev.includes(item)),
    );
    if (error) setError(null);
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);

    const cleanName = name.trim();
    const cleanUrl = url.trim();
    const cleanSecret = secret.trim();

    if (!cleanName) {
      setError('请输入 Webhook 名称');
      return;
    }
    const urlError = validateClientWebhookUrl(cleanUrl);
    if (urlError) {
      setError(urlError);
      return;
    }
    if (selectedEvents.length === 0) {
      setError('请至少选择 1 个订阅事件');
      return;
    }

    setBusy(true);
    try {
      if (editing) {
        const updated = await updateSpaceWebhook(spaceSlug, editing.id, {
          name: cleanName,
          url: cleanUrl,
          events: selectedEvents,
          enabled,
          ...(cleanSecret ? { secret: cleanSecret } : {}),
        });
        await onSaved({ webhook: updated, signingSecret: cleanSecret || null });
        toast.success('Webhook 配置已更新', { description: updated.name });
      } else {
        const created = await createSpaceWebhook(spaceSlug, {
          name: cleanName,
          url: cleanUrl,
          events: selectedEvents,
          enabled,
          ...(cleanSecret ? { secret: cleanSecret } : {}),
        });
        await onSaved(created);
        toast.success('Webhook 已创建', {
          description: created.signingSecret
            ? `${created.webhook.name} · 请立即复制一次性签名密钥`
            : created.webhook.name,
        });
      }
      onClose();
    } catch (err) {
      const message =
        (err as Error).message || (editing ? '更新 Webhook 失败' : '创建 Webhook 失败');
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
              className="lg-float max-h-[90vh] w-full max-w-[540px] overflow-y-auto p-6"
            >
              <div className="mb-4 flex items-start justify-between gap-3">
                <div>
                  <div className="lg-mono text-[11px] font-medium text-[var(--lg-text-3)]">
                    webhooks · {spaceSlug}
                  </div>
                  <h2
                    id={titleId}
                    className="mt-1 text-[16.5px] font-bold tracking-[-0.025em] text-[var(--lg-text)]"
                  >
                    {editing ? '编辑 Webhook 订阅' : '新增 Webhook 订阅'}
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
                <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
                  <span>名称</span>
                  <input
                    type="text"
                    required
                    autoFocus
                    maxLength={80}
                    value={name}
                    onChange={(event) => {
                      setName(event.target.value);
                      if (error) setError(null);
                    }}
                    placeholder="例如：CI 文档索引同步 / 飞书审批通知"
                    className="lg-input"
                  />
                </label>

                <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
                  <span>目标接收 URL（仅限公网 https:// · 严格防 SSRF）</span>
                  <input
                    type="url"
                    required
                    maxLength={2048}
                    value={url}
                    onChange={(event) => {
                      setUrl(event.target.value);
                      if (error) setError(null);
                    }}
                    placeholder="https://hooks.example.com/nextstian"
                    className="lg-input lg-mono"
                  />
                  <span className="text-[11.5px] font-normal leading-relaxed text-[var(--lg-text-3)]">
                    严格限制公网 <code className="lg-mono">https://</code> 端点：服务端在 DNS 解析后拒绝所有内网 IPv4/IPv6、回环地址、CGNAT 与云元数据网段，并禁止 30x 重定向。
                  </span>
                </label>

                <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
                  <span>HMAC-SHA256 签名密钥（可选）</span>
                  <input
                    type="text"
                    maxLength={200}
                    value={secret}
                    onChange={(event) => setSecret(event.target.value)}
                    placeholder={
                      editing
                        ? '留空则保持当前密钥不变；输入新值将轮换覆盖'
                        : '留空自动生成高熵 whsec_ 密钥（创建后仅展示一次）'
                    }
                    className="lg-input lg-mono"
                    autoComplete="off"
                  />
                  <span className="text-[11.5px] font-normal text-[var(--lg-text-3)]">
                    投递时通过 <code className="lg-mono">X-NextStian-Signature-256</code> 与{' '}
                    <code className="lg-mono">X-NextStian-Timestamp</code> 供接收端验签。
                  </span>
                </label>

                {/* 7 Event Multi-Select Capsules */}
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[12px] font-medium text-[var(--lg-text)]">
                      订阅事件（<span className="lg-mono tabular-nums">{selectedEvents.length}</span>/{WEBHOOK_EVENTS.length}）
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          setSelectedEvents(allSelected ? [] : [...WEBHOOK_EVENTS])
                        }
                        className="cursor-pointer rounded-full border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--lg-text-2)] transition-colors hover:border-[var(--lg-border-strong)] hover:text-[var(--lg-text)]"
                      >
                        {allSelected ? '清空' : '全选'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedEvents([...DOC_EVENTS])}
                        className="cursor-pointer rounded-full border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--lg-text-2)] transition-colors hover:border-[var(--lg-border-strong)] hover:text-[var(--lg-text)]"
                      >
                        仅文档
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedEvents([...PROPOSAL_EVENTS])}
                        className="cursor-pointer rounded-full border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--lg-text-2)] transition-colors hover:border-[var(--lg-border-strong)] hover:text-[var(--lg-text)]"
                      >
                        仅提案
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    {WEBHOOK_EVENTS.map((eventKey) => {
                      const active = selectedEvents.includes(eventKey);
                      const meta = WEBHOOK_EVENT_META[eventKey];
                      return (
                        <button
                          key={eventKey}
                          type="button"
                          role="checkbox"
                          aria-checked={active}
                          onClick={() => toggleEvent(eventKey)}
                          className={`flex cursor-pointer items-center justify-between gap-2 rounded-[11px] border px-3 py-2 text-start transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--lg-focus-ring)] ${
                            active
                              ? 'border-[#18181B] bg-[#18181B]/[0.045] text-[var(--lg-text)] dark:border-[#F4F4F5] dark:bg-white/[0.08]'
                              : 'border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text-2)] hover:border-[var(--lg-border-strong)] hover:text-[var(--lg-text)]'
                          }`}
                        >
                          <span className="min-w-0">
                            <span className="lg-mono block truncate text-[12px] font-semibold">
                              {eventKey}
                            </span>
                            <span className="block truncate text-[11px] text-[var(--lg-text-3)]">
                              {meta.label}
                            </span>
                          </span>
                          <span
                            className={`grid h-4 w-4 shrink-0 place-items-center rounded-full border transition-colors ${
                              active
                                ? 'border-transparent bg-[#18181B] text-white dark:bg-[#F4F4F5] dark:text-[#090A0D]'
                                : 'border-black/20 bg-transparent dark:border-white/25'
                            }`}
                          >
                            {active && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Enabled switch */}
                <div className="flex items-center justify-between gap-3 rounded-[12px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3.5 py-2.5">
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-medium text-[var(--lg-text)]">
                      立即启用推送
                    </div>
                    <div className="text-[11.5px] text-[var(--lg-text-3)]">
                      暂停后保留订阅配置，但不发送实时事件通知。
                    </div>
                  </div>
                  <IOSSwitch
                    checked={enabled}
                    onChange={setEnabled}
                    label="启用该 Webhook"
                    disabled={busy}
                  />
                </div>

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
                    disabled={busy || !name.trim() || !url.trim() || selectedEvents.length === 0}
                  >
                    <span>{editing ? '保存修改' : '创建 Webhook'}</span>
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

interface ConfirmDeleteWebhookModalProps {
  target: WebhookItem | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: (target: WebhookItem) => void;
}

function ConfirmDeleteWebhookModal({
  target,
  busy,
  onClose,
  onConfirm,
}: ConfirmDeleteWebhookModalProps) {
  const prefersReducedMotion = useReducedMotion();
  const titleId = useId();
  const transition = prefersReducedMotion ? { duration: 0.01 } : MODAL_SPRING;

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [busy, onClose, target]);

  return (
    <FloatingPortal>
      <AnimatePresence>
        {target && (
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
              className="lg-float w-full max-w-[420px] p-6"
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
                <div className="min-w-0">
                  <h3
                    id={titleId}
                    className="text-[15.5px] font-bold tracking-[-0.02em] text-[var(--lg-text)]"
                  >
                    删除 Webhook？
                  </h3>
                  <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--lg-text-2)]">
                    确认删除 <strong className="font-semibold text-[var(--lg-text)]">{target.name}</strong>（
                    <code className="lg-mono break-all text-[12px]">{target.url}</code>）？删除后将立即停止事件推送并清理关联投递记录。
                  </p>
                </div>
              </div>

              <div className="mt-5 flex items-center justify-end gap-2">
                <button type="button" disabled={busy} onClick={onClose} className="lg-btn">
                  取消
                </button>
                <button
                  type="button"
                  disabled={busy}
                  data-confirming="true"
                  onClick={() => onConfirm(target)}
                  className="lg-btn-destructive !h-[34px] !px-3.5"
                >
                  <Trash2 className="h-3.5 w-3.5" strokeWidth={1.9} />
                  <span>{busy ? '删除中…' : '确认删除'}</span>
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </FloatingPortal>
  );
}

export interface WebhooksPanelProps {
  spaceSlug: string;
  canManage: boolean;
}

export function WebhooksPanel({ spaceSlug, canManage }: WebhooksPanelProps) {
  const [webhooks, setWebhooks] = useState<WebhookItem[]>([]);
  const [deliveries, setDeliveries] = useState<WebhookDeliveryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<WebhookItem | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WebhookItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const [rotateTarget, setRotateTarget] = useState<WebhookItem | null>(null);
  const [expandedCards, setExpandedCards] = useState<Record<string, boolean>>({});
  const [revealedSecret, setRevealedSecret] = useState<{
    webhookId: string;
    webhookName: string;
    secret: string;
    reason: 'created' | 'rotated';
  } | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const loadWebhooks = useCallback(async () => {
    if (!canManage) return;
    setLoading(true);
    setLoadError(null);
    try {
      const data = await fetchSpaceWebhooks(spaceSlug);
      setWebhooks(data.webhooks);
      setDeliveries(data.recentDeliveries);
    } catch (err) {
      setLoadError((err as Error).message || '加载 Webhooks 订阅失败');
    } finally {
      setLoading(false);
    }
  }, [canManage, spaceSlug]);

  useEffect(() => {
    setRevealedSecret(null);
    void loadWebhooks();
  }, [loadWebhooks]);

  const deliveriesByWebhook = useMemo(() => {
    const grouped = new Map<string, WebhookDeliveryItem[]>();
    for (const item of deliveries) {
      const list = grouped.get(item.webhookId);
      if (list) {
        list.push(item);
      } else {
        grouped.set(item.webhookId, [item]);
      }
    }
    return grouped;
  }, [deliveries]);

  if (!canManage) {
    return null;
  }

  async function handleCopySecret() {
    if (!revealedSecret) return;
    try {
      await copyText(revealedSecret.secret);
      setCopiedSecret(true);
      toast.success('HMAC-SHA256 签名密钥已复制到剪贴板');
      window.setTimeout(() => setCopiedSecret(false), 1800);
    } catch {
      toast.error('复制失败，请手动选中复制');
    }
  }

  async function handleToggleEnabled(item: WebhookItem, nextEnabled: boolean) {
    if (togglingId) return;
    setTogglingId(item.id);
    setWebhooks((prev) =>
      prev.map((w) => (w.id === item.id ? { ...w, enabled: nextEnabled } : w)),
    );
    try {
      const updated = await updateSpaceWebhook(spaceSlug, item.id, { enabled: nextEnabled });
      setWebhooks((prev) => prev.map((w) => (w.id === item.id ? updated : w)));
      toast.success(nextEnabled ? 'Webhook 已启用' : 'Webhook 已暂停', {
        description: item.name,
      });
    } catch (err) {
      setWebhooks((prev) =>
        prev.map((w) => (w.id === item.id ? { ...w, enabled: item.enabled } : w)),
      );
      toast.error((err as Error).message || '切换 Webhook 状态失败');
    } finally {
      setTogglingId(null);
    }
  }

  async function handleRotateSecret(item: WebhookItem) {
    if (rotatingId) return;
    setRotatingId(item.id);
    const nextSecret = generateClientWebhookSecret();
    try {
      const updated = await updateSpaceWebhook(spaceSlug, item.id, { secret: nextSecret });
      setWebhooks((prev) => prev.map((w) => (w.id === item.id ? updated : w)));
      setRevealedSecret({
        webhookId: updated.id,
        webhookName: updated.name,
        secret: nextSecret,
        reason: 'rotated',
      });
      setCopiedSecret(false);
      toast.success('签名密钥已轮换', {
        description: `${updated.name} · 请立即复制新密钥并更新接收端`,
      });
    } catch (err) {
      toast.error((err as Error).message || '轮换签名密钥失败');
    } finally {
      setRotatingId(null);
      setRotateTarget(null);
    }
  }

  async function handleTestPing(item: WebhookItem, mode: 'ping' | 'connectivity' = 'ping') {
    if (testingId) return;
    setTestingId(item.id);
    try {
      const delivery = await testSpaceWebhook(spaceSlug, item.id);
      const label = mode === 'connectivity' ? '连通测试' : '测试 Ping';
      if (delivery.ok) {
        toast.success(
          mode === 'connectivity' ? '连通测试成功（已发送 webhook.ping）' : '测试 Ping 成功',
          {
            description: `${item.name} · ${delivery.statusCode ?? 200} OK · ${delivery.durationMs} ms`,
          },
        );
      } else {
        toast.warning(`${label}未成功`, {
          description: `${item.name} · ${formatDeliveryFailureLabel(delivery)}`,
        });
      }
      await loadWebhooks();
    } catch (err) {
      toast.error(
        (err as Error).message ||
          (mode === 'connectivity' ? '连通测试失败' : '发送测试 Ping 失败'),
      );
    } finally {
      setTestingId(null);
    }
  }

  async function handleConfirmDelete(target: WebhookItem) {
    setDeleting(true);
    try {
      await deleteSpaceWebhook(spaceSlug, target.id);
      setDeleteTarget(null);
      if (revealedSecret?.webhookId === target.id) {
        setRevealedSecret(null);
      }
      toast.success('Webhook 已删除', { description: target.name });
      await loadWebhooks();
    } catch (err) {
      toast.error((err as Error).message || '删除 Webhook 失败');
    } finally {
      setDeleting(false);
    }
  }

  return (
    <section aria-label="Outbound Webhooks 变更推送" className="flex flex-col gap-3.5">
      {/* Section Header (Screen E exact hierarchy) */}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[15.5px] font-bold tracking-[-0.02em] text-[var(--lg-text)]">
              Outbound Webhooks · <span className="tabular-nums">{webhooks.length}</span> 个订阅
            </h2>
          </div>
          <p className="mt-0.5 text-[12px] text-[var(--lg-text-3)]">
            支持 <code className="lg-mono text-[11.5px] text-[var(--lg-text-2)]">X-NextStian-Signature-256</code>{' '}
            HMAC-SHA256 签名与公网 <code className="lg-mono text-[11.5px]">https://</code> 严格 SSRF 防护。
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            aria-label="刷新 Webhooks 列表"
            disabled={loading}
            onClick={() => void loadWebhooks()}
            className="inline-flex h-[34px] w-[34px] cursor-pointer items-center justify-center rounded-full border border-[var(--lg-border)] bg-[var(--lg-sheet)] text-[var(--lg-text-2)] transition-colors hover:border-[var(--lg-border-strong)] hover:text-[var(--lg-text)] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.9} />
          </button>

          <PrimaryActionButton
            onClick={() => {
              setEditing(null);
              setFormOpen(true);
            }}
            className="lg-btn-pill !h-[34px] !px-4 !text-[12.5px]"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={2.2} />
            <span>新增 Webhook</span>
          </PrimaryActionButton>
        </div>
      </div>

      {/* One-time Signing Secret Highlight Banner */}
      <AnimatePresence initial={false}>
        {revealedSecret && (
          <motion.div
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.16 }}
            className="rounded-[14px] border border-[#15803D]/20 bg-[#ECFDF5]/75 px-4 py-3.5 dark:border-emerald-400/20 dark:bg-emerald-500/[0.09]"
          >
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[12.5px] font-semibold text-[#15803D] dark:text-emerald-300">
                  <ShieldCheck className="h-4 w-4 shrink-0" strokeWidth={2} />
                  <span>
                    「{revealedSecret.webhookName}」
                    {revealedSecret.reason === 'rotated'
                      ? '新签名密钥已生效（仅显示一次，请妥善保存）'
                      : '签名密钥仅显示一次，请妥善保存'}
                  </span>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <code className="lg-mono break-all rounded-[9px] border border-[#15803D]/20 bg-[var(--lg-sheet)] px-3 py-1.5 text-[12px] font-medium text-[var(--lg-text)] dark:border-emerald-400/20">
                    {revealedSecret.secret}
                  </code>
                  <button
                    type="button"
                    onClick={() => void handleCopySecret()}
                    className="lg-btn lg-btn-sm !h-[30px]"
                  >
                    {copiedSecret ? (
                      <Check
                        className="h-3.5 w-3.5 text-[#15803D] dark:text-emerald-300"
                        strokeWidth={2.2}
                      />
                    ) : (
                      <Copy className="h-3.5 w-3.5" strokeWidth={1.9} />
                    )}
                    <span>{copiedSecret ? '已复制' : '一键复制'}</span>
                  </button>
                </div>
              </div>

              <button
                type="button"
                aria-label="关闭密钥提示"
                onClick={() => setRevealedSecret(null)}
                className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center self-start rounded-lg text-[var(--lg-text-3)] hover:bg-black/[0.05] hover:text-[var(--lg-text)] sm:self-center dark:hover:bg-white/[0.08]"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.9} />
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Subscriptions List (Screen E two-zone rounded-[14px] cards) */}
      {loadError ? (
        <div className="flex flex-col items-center gap-2 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-5 py-9 text-center shadow-[var(--lg-shadow-xs)]">
          <AlertTriangle className="h-5 w-5 text-[var(--lg-amber)]" strokeWidth={1.85} />
          <p className="text-[13px] text-[var(--lg-text-2)]">{loadError}</p>
          <button
            type="button"
            onClick={() => void loadWebhooks()}
            className="lg-btn lg-btn-sm mt-1"
          >
            重新加载
          </button>
        </div>
      ) : loading && webhooks.length === 0 ? (
        <div className="flex items-center justify-center gap-2 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-5 py-10 text-[12.5px] text-[var(--lg-text-3)] shadow-[var(--lg-shadow-xs)]">
          <RefreshCw className="h-3.5 w-3.5 animate-spin" />
          <span>正在加载 Webhooks 订阅…</span>
        </div>
      ) : webhooks.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-5 py-10 text-center shadow-[var(--lg-shadow-xs)]">
          <Webhook className="h-6 w-6 text-[var(--lg-text-3)]" strokeWidth={1.65} />
          <div className="text-[13.5px] font-medium text-[var(--lg-text)]">
            尚未配置 Outbound Webhook
          </div>
          <p className="max-w-md text-[12.5px] leading-relaxed text-[var(--lg-text-3)]">
            添加公网 <code className="lg-mono">https://</code> 回调地址，即可在文档变更或 AI Proposal 审批流转时触发外部 CI、索引同步或消息通知。
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-3.5">
          {webhooks.map((item) => {
            const isTesting = testingId === item.id;
            const isToggling = togglingId === item.id;
            const isRotating = rotatingId === item.id;
            const itemDeliveries = deliveriesByWebhook.get(item.id) ?? [];
            const isExpanded = Boolean(expandedCards[item.id]);
            const visibleDeliveries = isExpanded ? itemDeliveries : itemDeliveries.slice(0, 5);
            const hasMoreDeliveries = itemDeliveries.length > 5;

            return (
              <article
                key={item.id}
                className="overflow-hidden rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] shadow-[var(--lg-shadow-xs)]"
              >
                {/* Upper Zone: Subscription Config */}
                <div className="flex flex-col gap-2.5 px-4 py-4 sm:px-5">
                  {/* Row 1: Dot + Bold Monospace URL + HMAC-SHA256 pill | Test Ping + Switch + Overflow */}
                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                      <span
                        aria-hidden
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          item.enabled
                            ? 'bg-[#34C759] dark:bg-[#30D158]'
                            : 'bg-black/20 dark:bg-white/25'
                        }`}
                      />
                      <span className="lg-mono min-w-0 break-all text-[13.5px] font-semibold tracking-[-0.01em] text-[var(--lg-text)]">
                        {item.url}
                      </span>
                      <span
                        title={`签名密钥摘要：${item.secretPreview}`}
                        className="lg-mono inline-flex shrink-0 items-center gap-1 rounded-[7px] bg-[#F4F4F5] px-2 py-0.5 text-[11px] font-medium text-[#52525B] dark:bg-white/[0.08] dark:text-zinc-300"
                      >
                        <span>HMAC-SHA256</span>
                      </span>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      <button
                        type="button"
                        disabled={isTesting}
                        onClick={() => void handleTestPing(item, 'ping')}
                        className="lg-btn lg-btn-sm !h-[30px] !rounded-[9px] !px-2.5 !text-[12px]"
                      >
                        {isTesting ? (
                          <RefreshCw className="h-3 w-3 animate-spin" strokeWidth={2} />
                        ) : (
                          <Send className="h-3 w-3" strokeWidth={1.85} />
                        )}
                        <span>{isTesting ? '发送中…' : '测试 Ping'}</span>
                      </button>

                      <IOSSwitch
                        checked={item.enabled}
                        disabled={isToggling}
                        onChange={(next) => void handleToggleEnabled(item, next)}
                        label={`切换 ${item.name} 启用状态`}
                      />

                      <WebhookOverflowMenu
                        webhook={item}
                        rotating={isRotating}
                        onEdit={() => {
                          setEditing(item);
                          setFormOpen(true);
                        }}
                        onRotateSecret={() => setRotateTarget(item)}
                        onDelete={() => setDeleteTarget(item)}
                      />
                    </div>
                  </div>

                  {/* Row 2: Event Pills + Subtle Name/Secret Preview */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {item.events.map((eventKey) => (
                      <span
                        key={eventKey}
                        title={WEBHOOK_EVENT_META[eventKey]?.description ?? eventKey}
                        className="lg-mono inline-flex items-center rounded-[7px] bg-[#F4F4F5] px-2.5 py-0.5 text-[11.5px] font-medium text-[#52525B] dark:bg-white/[0.07] dark:text-zinc-300"
                      >
                        {eventKey}
                      </span>
                    ))}

                    <span className="ms-auto hidden items-center gap-1.5 text-[11.5px] text-[var(--lg-text-3)] sm:inline-flex">
                      <span className="max-w-[160px] truncate">{item.name}</span>
                      <span>·</span>
                      <span className="lg-mono inline-flex items-center gap-1">
                        <KeyRound className="h-3 w-3" strokeWidth={1.8} />
                        {item.secretPreview}
                      </span>
                    </span>
                  </div>
                </div>

                {/* Lower Zone: Recent Deliveries Hairline List (Screen E exact rhythm) */}
                <div className="border-t border-[var(--lg-hairline)] px-4 py-3.5 sm:px-5">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <h3 className="text-[12.5px] font-semibold text-[var(--lg-text)]">
                      最近投递记录
                    </h3>
                    {hasMoreDeliveries && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedCards((prev) => ({ ...prev, [item.id]: !prev[item.id] }))
                        }
                        className="inline-flex cursor-pointer items-center gap-1 text-[11.5px] font-medium text-[var(--lg-text-3)] transition-colors hover:text-[var(--lg-text)]"
                      >
                        <span>
                          {isExpanded ? '收起' : `查看全部 ${itemDeliveries.length} 条`}
                        </span>
                        {isExpanded ? (
                          <ChevronUp className="h-3.5 w-3.5" strokeWidth={1.9} />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.9} />
                        )}
                      </button>
                    )}
                  </div>

                  {visibleDeliveries.length === 0 ? (
                    <div className="py-2 text-[12px] text-[var(--lg-text-3)]">
                      暂无投递记录，可点击上方「测试 Ping」验证连通性与签名。
                    </div>
                  ) : (
                    <ul className="divide-y divide-[var(--lg-hairline)]">
                      {visibleDeliveries.map((delivery) => {
                        const statusText = delivery.ok
                          ? `${delivery.statusCode ?? 200} OK · ${delivery.durationMs} ms`
                          : formatDeliveryFailureLabel(delivery);

                        return (
                          <li
                            key={delivery.id}
                            className="py-2.5 first:pt-1 last:pb-0.5"
                          >
                            {/* Desktop >= sm: 5-column aligned row matching Screen E */}
                            <div className="hidden grid-cols-[minmax(120px,1.1fr)_minmax(120px,1.2fr)_minmax(145px,1.2fr)_minmax(76px,0.75fr)_76px] items-center gap-3 sm:grid">
                              <span className="lg-mono truncate text-[12.5px] font-medium text-[var(--lg-text)]">
                                {delivery.event}
                              </span>

                              <span
                                title={delivery.error ?? delivery.requestId}
                                className="lg-mono truncate text-[12px] text-[var(--lg-text-2)]"
                              >
                                {shortRequestTarget(delivery)}
                              </span>

                              <span
                                title={delivery.error ?? statusText}
                                className={`lg-mono inline-flex min-w-0 items-center gap-1.5 truncate text-[12px] font-medium tabular-nums ${
                                  delivery.ok
                                    ? 'text-[var(--lg-text)]'
                                    : 'text-[#FF3B30] dark:text-[#FF453A]'
                                }`}
                              >
                                {delivery.ok && (
                                  <span
                                    aria-hidden
                                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#34C759] dark:bg-[#30D158]"
                                  />
                                )}
                                <span className="truncate">{statusText}</span>
                              </span>

                              <span
                                title={formatTime(delivery.createdAt)}
                                className="truncate text-[12px] text-[var(--lg-text-3)] tabular-nums"
                              >
                                {formatRelativeTime(delivery.createdAt)}
                              </span>

                              <div className="flex justify-end">
                                {!delivery.ok ? (
                                  <button
                                    type="button"
                                    disabled={isTesting}
                                    onClick={() => void handleTestPing(item, 'connectivity')}
                                    className="lg-btn lg-btn-sm !h-[26px] whitespace-nowrap !rounded-[8px] !px-2.5 !text-[11.5px]"
                                  >
                                    测试连通
                                  </button>
                                ) : null}
                              </div>
                            </div>

                            {/* Mobile < sm (390px): compact two-line stacked layout, zero overflow */}
                            <div className="flex flex-col gap-1.5 sm:hidden">
                              <div className="flex items-center justify-between gap-2">
                                <span className="lg-mono min-w-0 truncate text-[12px] font-medium text-[var(--lg-text)]">
                                  {delivery.event}
                                </span>
                                <span
                                  className={`lg-mono inline-flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium tabular-nums ${
                                    delivery.ok
                                      ? 'text-[var(--lg-text)]'
                                      : 'text-[#FF3B30] dark:text-[#FF453A]'
                                  }`}
                                >
                                  {delivery.ok && (
                                    <span
                                      aria-hidden
                                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#34C759] dark:bg-[#30D158]"
                                    />
                                  )}
                                  <span>{statusText}</span>
                                </span>
                              </div>
                              <div className="flex items-center justify-between gap-2">
                                <span className="lg-mono min-w-0 truncate text-[11.5px] text-[var(--lg-text-3)]">
                                  {shortRequestTarget(delivery)} · {formatRelativeTime(delivery.createdAt)}
                                </span>
                                {!delivery.ok && (
                                  <button
                                    type="button"
                                    disabled={isTesting}
                                    onClick={() => void handleTestPing(item, 'connectivity')}
                                    className="lg-btn lg-btn-sm !h-[24px] shrink-0 whitespace-nowrap !rounded-[7px] !px-2 !text-[11px]"
                                  >
                                    测试连通
                                  </button>
                                )}
                              </div>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Create / Edit Modal */}
      <WebhookFormModal
        open={formOpen}
        spaceSlug={spaceSlug}
        editing={editing}
        onClose={() => {
          setFormOpen(false);
          setEditing(null);
        }}
        onSaved={async ({ webhook, signingSecret }) => {
          if (signingSecret) {
            setRevealedSecret({
              webhookId: webhook.id,
              webhookName: webhook.name,
              secret: signingSecret,
              reason: editing ? 'rotated' : 'created',
            });
            setCopiedSecret(false);
          }
          await loadWebhooks();
        }}
      />

      {/* Delete Confirm Modal */}
      <ConfirmDeleteWebhookModal
        target={deleteTarget}
        busy={deleting}
        onClose={() => setDeleteTarget(null)}
        onConfirm={(target) => void handleConfirmDelete(target)}
      />

      {rotateTarget && (
        <ModalDialog
          role="alertdialog"
          labelledBy="rotate-webhook-title"
          describedBy="rotate-webhook-body"
          className="max-w-[420px]"
          busy={rotatingId !== null}
          onClose={() => setRotateTarget(null)}
          onSubmit={() => void handleRotateSecret(rotateTarget)}
        >
          <h2 id="rotate-webhook-title" className="text-[16px] font-semibold text-[var(--lg-text)]">
            轮换签名密钥？
          </h2>
          <p id="rotate-webhook-body" className="mt-2 break-all rounded-[10px] bg-[var(--lg-red-soft)] px-3 py-2.5 text-[12.5px] leading-relaxed text-[var(--lg-red)]">
            「{rotateTarget.name}」的旧密钥马上作废。接收端换上新密钥之前，验签会一直失败。新密钥只显示一次。
          </p>
          <div className="mt-5 flex justify-end gap-2.5">
            <button type="button" className="lg-btn" onClick={() => setRotateTarget(null)} disabled={rotatingId !== null} data-autofocus>
              取消
            </button>
            <PrimaryActionButton type="submit" loading={rotatingId !== null} className="!bg-[var(--lg-red)] !bg-none !text-white">
              确认轮换
            </PrimaryActionButton>
          </div>
        </ModalDialog>
      )}
    </section>
  );
}
