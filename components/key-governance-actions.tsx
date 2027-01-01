'use client';

import { useEffect, useId, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { api } from '@/lib/client/api';
import { fetchDirectoryUsers, type DirectoryUser } from '@/lib/client/governance';
import { ModalDialog } from './ui/modal-dialog';

function DangerDialog({
  title,
  confirmLabel,
  busy,
  disabled = false,
  onClose,
  onConfirm,
  children,
}: {
  title: string;
  confirmLabel: string;
  busy: boolean;
  disabled?: boolean;
  onClose: () => void;
  onConfirm: () => void;
  children: ReactNode;
}) {
  const titleId = useId();
  return (
    <ModalDialog
      role="alertdialog"
      labelledBy={titleId}
      className="max-w-[440px] whitespace-normal text-start"
      busy={busy}
      onClose={onClose}
      onSubmit={() => {
        if (!disabled) onConfirm();
      }}
    >
      <h2 id={titleId} className="break-words text-[16px] font-semibold text-[var(--lg-text)]">
        {title}
      </h2>
      <div className="mt-2 flex flex-col gap-3 text-[13px] font-normal leading-relaxed text-[var(--lg-text-2)]">
        {children}
      </div>
      <div className="mt-5 flex justify-end gap-2.5">
        <button type="button" className="lg-btn" disabled={busy} onClick={onClose} data-autofocus>
          取消
        </button>
        <button
          type="submit"
          className="lg-btn-destructive !h-[34px] !px-3.5"
          data-confirming="true"
          disabled={busy || disabled}
        >
          {busy ? '处理中…' : confirmLabel}
        </button>
      </div>
    </ModalDialog>
  );
}

/** Rendered outside the key table so a column rebuild cannot remount an open dialog. */
export function KeyGovernanceDialog<K extends { id: string; name: string; userId: string }>({
  action,
  apiKey,
  onClose,
  onRotated,
  onTransferred,
}: {
  action: 'rotate' | 'transfer';
  apiKey: K;
  onClose: () => void;
  onRotated: (result: { token: string; key: K }) => Promise<void>;
  onTransferred: (key: K) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [users, setUsers] = useState<DirectoryUser[] | null>(null);
  const [userId, setUserId] = useState('');

  useEffect(() => {
    if (action !== 'transfer') return;
    setUsers(null);
    setUserId('');
    fetchDirectoryUsers()
      .then((list) => setUsers(list.filter((user) => !user.disabledAt && user.id !== apiKey.userId)))
      .catch((error) => toast.error((error as Error).message));
  }, [action, apiKey.userId]);

  async function run(task: () => Promise<void>) {
    setBusy(true);
    try {
      await task();
      onClose();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const rotate = () =>
    run(async () => {
      await onRotated(await api<{ token: string; key: K }>('/api/admin/keys', 'PATCH', { id: apiKey.id, action: 'rotate' }));
      toast.success('Key 已轮换，旧密钥已失效', { description: apiKey.name });
    });

  const transfer = () =>
    run(async () => {
      const result = await api<{ key: K }>('/api/admin/keys', 'PATCH', { id: apiKey.id, action: 'transfer', userId });
      await onTransferred(result.key);
      toast.success('负责人已变更，待新负责人轮换', { description: apiKey.name });
    });

  return action === 'rotate' ? (
    <DangerDialog
      title={`轮换 ${apiKey.name}？`}
      confirmLabel="立即轮换"
      busy={busy}
      onClose={onClose}
      onConfirm={() => void rotate()}
    >
      <p>旧密钥立即失效，使用它的客户端会中断，直到换上新密钥。新密钥只显示一次。</p>
      <p>有效期沿用原来的长度，从现在起算；永不过期的 Key 仍永不过期。</p>
    </DangerDialog>
  ) : (
    <DangerDialog
      title={`变更 ${apiKey.name} 的负责人`}
      confirmLabel="确认变更"
      busy={busy}
      disabled={!userId}
      onClose={onClose}
      onConfirm={() => void transfer()}
    >
      <p>旧密钥立即失效。新负责人需自己轮换后才能使用这把 Key。</p>
      <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
        新负责人
        <select className="lg-input" value={userId} onChange={(event) => setUserId(event.target.value)}>
          <option value="" disabled>
            {users === null ? '正在读取成员…' : users.length === 0 ? '没有可选成员' : '选择成员…'}
          </option>
          {users?.map((user) => (
            <option key={user.id} value={user.id}>
              {user.name} · {user.email}
            </option>
          ))}
        </select>
      </label>
    </DangerDialog>
  );
}

export function RevokeAccessDialog({
  user,
  onClose,
  onRevoked,
}: {
  user: { id: string; name: string; email: string };
  onClose: () => void;
  onRevoked: () => Promise<void>;
}) {
  const [revokeKeys, setRevokeKeys] = useState(false);
  const [busy, setBusy] = useState(false);

  async function revoke() {
    setBusy(true);
    try {
      const result = await api<{ sessions: number; tokens: number; keys: number }>('/api/admin/users', 'PATCH', {
        id: user.id,
        action: 'revoke-access',
        revokeKeys,
      });
      toast.success(`已撤销 ${user.name} 的访问`, {
        description: `会话 ${result.sessions} · OAuth 授权 ${result.tokens} · API Key ${result.keys}`,
      });
      onClose();
      await onRevoked();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <DangerDialog
      title={`紧急撤销 ${user.name} 的访问？`}
      confirmLabel="立即撤销"
      busy={busy}
      onClose={onClose}
      onConfirm={() => void revoke()}
    >
      <p className="break-words">
        立即结束 {user.email} 的全部登录会话和 OAuth 授权。账号不会停用，对方仍可重新登录；要阻止登录请用“停用成员”。
      </p>
      <label className="flex items-start gap-2 text-[var(--lg-text)]">
        <input type="checkbox" className="mt-1" checked={revokeKeys} onChange={(event) => setRevokeKeys(event.target.checked)} />
        <span>同时撤销其 API Key（不可恢复，需重新签发）</span>
      </label>
    </DangerDialog>
  );
}
