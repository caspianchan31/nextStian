'use client';

import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { formatTime } from '@/lib/client/api';
import {
  fetchDirectoryUsers,
  fetchOidcStatus,
  runOidcSync,
  type DirectoryUser,
  type OidcChange,
  type OidcStatus,
} from '@/lib/client/governance';
import { useSessionState } from '@/lib/client/session';
import { SPACE_ROLE_LABELS } from '@/lib/client/spaces';
import { ModalDialog } from './ui/modal-dialog';

const CHANGE_META: Record<OidcChange['change'], { label: string; tone?: 'green' | 'amber' | 'red' }> = {
  grant: { label: '新增', tone: 'green' },
  update: { label: '改角色', tone: 'amber' },
  revoke: { label: '撤销', tone: 'red' },
  keep_manual: { label: '保留手动授予' },
};

interface Preview {
  changes: OidcChange[];
  userId?: string;
  simulated: boolean;
}

/** Site-owner view of OIDC group sync: dry-run diff, apply and revocation report. */
export function OidcSyncPanel() {
  const session = useSessionState();
  return session?.user?.role === 'owner' ? <OidcSyncSection /> : null;
}

function OidcSyncSection() {
  const [status, setStatus] = useState<OidcStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [users, setUsers] = useState<DirectoryUser[]>([]);
  const [mapping, setMapping] = useState('');
  const [userId, setUserId] = useState('');
  const [groups, setGroups] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const titleId = useId();

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      setStatus(await fetchOidcStatus());
    } catch (error) {
      setLoadError((error as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    fetchDirectoryUsers()
      .then((list) => setUsers(list.filter((user) => !user.disabledAt)))
      .catch(() => undefined);
  }, [load]);

  async function dryRun(event: FormEvent) {
    event.preventDefault();
    const customMapping = mapping.trim();
    const customGroups = userId
      ? groups
          .split(/[,，\n]/)
          .map((item) => item.trim())
          .filter(Boolean)
      : [];
    setBusy(true);
    try {
      const result = await runOidcSync({
        dryRun: true,
        ...(customMapping ? { mapping: customMapping } : {}),
        ...(userId ? { userId } : {}),
        ...(customGroups.length > 0 ? { groups: customGroups } : {}),
      });
      setPreview({
        changes: result.changes,
        userId: userId || undefined,
        simulated: Boolean(customMapping) || customGroups.length > 0,
      });
    } catch (error) {
      setPreview(null);
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function apply() {
    if (!preview) return;
    setBusy(true);
    try {
      const result = await runOidcSync({ dryRun: false, ...(preview.userId ? { userId: preview.userId } : {}) });
      toast.success('组同步已应用', {
        description: `${result.changes.filter((item) => item.change !== 'keep_manual').length} 项变更`,
      });
      setPreview(null);
      setConfirming(false);
      await load();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const editInput = (setter: (value: string) => void) => (value: string) => {
    setter(value);
    setPreview(null);
  };
  const effective = preview?.changes.filter((item) => item.change !== 'keep_manual') ?? [];
  const revokeCount = effective.filter((item) => item.change === 'revoke').length;
  const canApply = Boolean(status?.configured && preview && !preview.simulated && effective.length > 0);

  return (
    <section className="min-w-0 px-5 pb-8 sm:px-7" aria-labelledby="oidc-sync-title">
      <h2 id="oidc-sync-title" className="text-[15px] font-semibold text-[var(--lg-text)]">
        OIDC 组同步
      </h2>
      <p className="mt-1 text-[12.5px] text-[var(--lg-text-3)]">
        先预演差异，再应用。组同步只增删自己授予的角色，手动授予保持不变。
      </p>

      {loadError && (
        <p className="mt-3 text-[12px] text-[var(--lg-red)]" role="alert">
          {loadError}{' '}
          <button type="button" className="lg-btn lg-btn-sm" onClick={() => void load()}>
            重试
          </button>
        </p>
      )}
      {!status && !loadError && <p className="mt-4 text-[13px] text-[var(--lg-text-3)]">正在读取配置…</p>}

      {status && (
        <div className="mt-4 flex flex-col gap-4">
          <div className="lg-float p-4 text-[12.5px]">
            <div className="font-semibold text-[var(--lg-text)]">服务器映射</div>
            {status.configured ? (
              <ul className="mt-2 flex flex-col gap-1 text-[var(--lg-text-2)]">
                {status.mappings.map((item) => (
                  <li key={`${item.groupName}:${item.spaceSlug}:${item.role}`} className="break-all">
                    <code className="lg-mono">{item.groupName}</code> → {item.spaceSlug} · {SPACE_ROLE_LABELS[item.role]}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1 text-[var(--lg-text-3)]">服务器未配置组映射。可以填写临时映射做预演，但不能应用。</p>
            )}
          </div>

          <form className="lg-float flex flex-col gap-3 p-4" onSubmit={(event) => void dryRun(event)}>
            <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
              临时映射（可选，仅预演）
              <input
                className="lg-input lg-mono"
                placeholder="组=空间:viewer,组=空间:editor"
                value={mapping}
                onChange={(event) => editInput(setMapping)(event.target.value)}
              />
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex min-w-0 flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
                范围
                <select className="lg-input" value={userId} onChange={(event) => editInput(setUserId)(event.target.value)}>
                  <option value="">全部用户</option>
                  {users.map((user) => (
                    <option key={user.id} value={user.id}>
                      {user.name} · {user.email}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex min-w-0 flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
                模拟该用户的组（可选，仅预演）
                <input
                  className="lg-input lg-mono"
                  placeholder={userId ? '逗号分隔' : '先选择用户'}
                  disabled={!userId}
                  value={groups}
                  onChange={(event) => editInput(setGroups)(event.target.value)}
                />
              </label>
            </div>
            <div className="flex justify-end">
              <button type="submit" className="lg-btn lg-btn-sm" disabled={busy}>
                {busy && !confirming ? '处理中…' : '预演差异'}
              </button>
            </div>
          </form>

          {preview && (
            <div className="lg-float p-4" aria-live="polite">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-[var(--lg-text)]">
                  预演结果 · {preview.changes.length} 项
                </span>
                <button
                  type="button"
                  className="lg-btn lg-btn-sm lg-btn-primary"
                  disabled={busy || !canApply}
                  onClick={() => setConfirming(true)}
                >
                  应用变更
                </button>
              </div>
              {preview.simulated && (
                <p className="mt-2 text-[12px] text-[var(--lg-text-3)]">
                  这是模拟预演。清空临时映射和模拟组后重新预演，才能应用。
                </p>
              )}
              {preview.changes.length === 0 ? (
                <p className="mt-3 text-[12px] text-[var(--lg-text-3)]">没有差异。</p>
              ) : (
                <ul className="mt-3 divide-y divide-[var(--lg-hairline)]">
                  {preview.changes.map((item) => (
                    <li key={`${item.userId}:${item.spaceSlug}`} className="py-2.5 text-[12.5px]">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="lg-chip !text-[10.5px]" data-tone={CHANGE_META[item.change].tone}>
                          {CHANGE_META[item.change].label}
                        </span>
                        <span className="font-medium text-[var(--lg-text)]">{item.userName}</span>
                        <span className="lg-mono break-all text-[11.5px] text-[var(--lg-text-3)]">{item.email}</span>
                      </div>
                      <div className="mt-1 break-words text-[11.5px] text-[var(--lg-text-2)]">
                        空间 {item.spaceSlug} · {item.fromRole ? SPACE_ROLE_LABELS[item.fromRole] : '无'} → {item.toRole ? SPACE_ROLE_LABELS[item.toRole] : '无'}
                        {item.groups.length > 0 ? ` · 组 ${item.groups.join('、')}` : ''}
                      </div>
                      {item.affectedKeys.length > 0 && (
                        <div className="mt-0.5 break-words text-[11.5px] text-[var(--lg-red)]">
                          受影响的 Key：{item.affectedKeys.map((key) => key.name).join('、')}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <div className="lg-float p-4">
            <div className="text-[13px] font-semibold text-[var(--lg-text)]">撤销报告 · {status.revocations.length}</div>
            {status.revocations.length === 0 ? (
              <p className="mt-2 text-[12px] text-[var(--lg-text-3)]">还没有组同步撤销记录。</p>
            ) : (
              <ul className="mt-2 max-h-72 divide-y divide-[var(--lg-hairline)] overflow-y-auto">
                {status.revocations.map((item) => (
                  <li key={item.id} className="break-words py-2 text-[12px] text-[var(--lg-text-2)]">
                    <span className="font-medium text-[var(--lg-text)]">{item.userName}</span> 失去空间 {item.spaceSlug} 的{' '}
                    {SPACE_ROLE_LABELS[item.role] ?? item.role}
                    <div className="text-[11px] text-[var(--lg-text-3)]">
                      {formatTime(item.createdAt)}
                      {item.groups.length > 0 ? ` · 当时的组 ${item.groups.join('、')}` : ''}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {confirming && (
        <ModalDialog
          role="alertdialog"
          labelledBy={titleId}
          className="max-w-[420px]"
          busy={busy}
          onClose={() => setConfirming(false)}
          onSubmit={() => void apply()}
        >
          <h3 id={titleId} className="text-[16px] font-semibold text-[var(--lg-text)]">
            应用组同步？
          </h3>
          <p className="mt-2 text-[13px] leading-relaxed text-[var(--lg-text-2)]">
            将应用 {effective.length} 项变更，其中撤销 {revokeCount} 项。按服务器映射执行，结果以执行时的数据为准。
          </p>
          <div className="mt-5 flex justify-end gap-2.5">
            <button type="button" className="lg-btn" disabled={busy} onClick={() => setConfirming(false)} data-autofocus>
              取消
            </button>
            <button type="submit" className="lg-btn-destructive !h-[34px] !px-3.5" data-confirming="true" disabled={busy}>
              {busy ? '应用中…' : '确认应用'}
            </button>
          </div>
        </ModalDialog>
      )}
    </section>
  );
}
