'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { AlertCircle, CheckCircle2, Eye, EyeOff, KeyRound, Network } from 'lucide-react';
import { toast } from 'sonner';
import { authClient } from '@/lib/auth/client';
import { MIN_PASSWORD_LENGTH, MAX_PASSWORD_LENGTH } from '@/lib/auth/password-rules';
import {
  PASSWORD_PANEL_ID,
  changePasswordErrorText,
  isMissingLocalPassword,
  validatePasswordChangeInput,
} from '@/lib/client/password-change';
import { notifySessionDevicesChanged, refreshSession } from '@/lib/client/session';
import { PrimaryActionButton } from './ui/liquid-primitives';

function retryAfterOf(response: Response | undefined): number | undefined {
  const seconds = Number(response?.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined;
}

/** Changes the signed-in user's own password. Other devices are signed out; this one stays. */
export function PasswordChangePanel() {
  const [hasLocalPassword, setHasLocalPassword] = useState<boolean | null>(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPasswords, setShowPasswords] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let active = true;
    authClient
      .listAccounts()
      .then(({ data }) => {
        if (active && Array.isArray(data)) setHasLocalPassword(data.some((item) => item.providerId === 'credential'));
      })
      /* The form still works; the server says so if there is no local password. */
      .catch(() => active && setHasLocalPassword(true));
    return () => {
      active = false;
    };
  }, []);

  const edit = (setter: (value: string) => void) => (value: string) => {
    setter(value);
    setError(null);
    setDone(false);
  };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const invalid = validatePasswordChangeInput({ currentPassword, newPassword, confirmPassword });
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy(true);
    setError(null);
    let retryAfterSeconds: number | undefined;
    try {
      const { error: failure } = await authClient.changePassword({
        currentPassword,
        newPassword,
        revokeOtherSessions: true,
        fetchOptions: {
          onError(context) {
            retryAfterSeconds = retryAfterOf(context.response);
          },
        },
      });
      if (failure) {
        const details = { code: failure.code, status: failure.status, retryAfterSeconds };
        if (isMissingLocalPassword(details)) setHasLocalPassword(false);
        else setError(changePasswordErrorText(details));
        if (failure.status === 401) void refreshSession();
        return;
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setDone(true);
      toast.success('密码已修改');
      notifySessionDevicesChanged();
    } catch {
      setError('网络异常，密码没有修改，请稍后再试');
    } finally {
      setBusy(false);
    }
  }

  const inputType = showPasswords ? 'text' : 'password';

  return (
    <section id={PASSWORD_PANEL_ID} className="scroll-mt-20 px-5 pb-8 sm:px-7" aria-labelledby="password-change-title">
      <h2 id="password-change-title" className="text-[15px] font-semibold text-[var(--lg-text)]">
        修改密码
      </h2>
      <p className="mt-1 text-[12.5px] text-[var(--lg-text-3)]">
        修改后这台设备保持登录，其他设备上的登录会全部失效。API Key 和已授权的 AI 应用不受影响。
      </p>

      {hasLocalPassword === false ? (
        <div className="lg-float mt-4 flex items-start gap-3 p-4" role="note">
          <span className="grid h-8 w-8 shrink-0 place-items-center rounded-xl border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text-2)]">
            <Network className="h-4 w-4" strokeWidth={1.8} />
          </span>
          <p className="text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
            这个账号通过团队单点登录或第三方账号登录，没有本站密码，这里不需要修改。登录密码请到你的身份提供方修改。
            如果需要用邮箱和密码登录本站，请站点管理员在成员管理里为你设置密码。
          </p>
        </div>
      ) : (
        <form onSubmit={submit} className="lg-float mt-4 flex max-w-[560px] flex-col gap-3.5 p-4 sm:p-5" noValidate>
          <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
            当前密码
            <div className="relative">
              <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--lg-text-3)]" />
              <input
                type={inputType}
                name="current-password"
                autoComplete="current-password"
                maxLength={MAX_PASSWORD_LENGTH}
                className="lg-input !pe-10 !ps-9"
                value={currentPassword}
                onChange={(event) => edit(setCurrentPassword)(event.target.value)}
              />
              <button
                type="button"
                aria-label={showPasswords ? '隐藏密码' : '显示密码'}
                aria-pressed={showPasswords}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-[var(--lg-text-3)] hover:text-[var(--lg-text)]"
                onClick={() => setShowPasswords((value) => !value)}
              >
                {showPasswords ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </label>

          <div className="grid gap-3.5 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
              新密码（至少 {MIN_PASSWORD_LENGTH} 位）
              <input
                type={inputType}
                name="new-password"
                autoComplete="new-password"
                maxLength={MAX_PASSWORD_LENGTH}
                className="lg-input"
                value={newPassword}
                onChange={(event) => edit(setNewPassword)(event.target.value)}
              />
            </label>
            <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
              再输一次新密码
              <input
                type={inputType}
                name="confirm-password"
                autoComplete="new-password"
                maxLength={MAX_PASSWORD_LENGTH}
                className="lg-input"
                value={confirmPassword}
                onChange={(event) => edit(setConfirmPassword)(event.target.value)}
              />
            </label>
          </div>

          {error && (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-lg bg-[var(--lg-red-soft)] px-3 py-2 text-[12px] font-medium text-[var(--lg-red)]"
            >
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{error}</span>
            </div>
          )}
          {done && (
            <div
              role="status"
              className="flex items-center gap-2 rounded-lg bg-[var(--lg-green-soft)] px-3 py-2 text-[12px] font-medium text-[var(--lg-green)]"
            >
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>密码已修改，其他设备上的登录已失效。</span>
            </div>
          )}

          <div className="flex justify-end">
            <PrimaryActionButton type="submit" loading={busy} disabled={busy} className="!w-auto !px-4 !py-2">
              修改密码
            </PrimaryActionButton>
          </div>
        </form>
      )}
    </section>
  );
}
