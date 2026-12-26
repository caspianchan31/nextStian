'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { AlertCircle, Eye, EyeOff, Lock } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '@/lib/client/api';
import { APPLE_SPRING } from './ui/liquid-primitives';

/** Shows `children` only with a live admin session; the APIs enforce it themselves. */
export function AdminGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<{ configured: boolean; signedIn: boolean } | null>(null);
  const [key, setKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ configured: boolean; signedIn: boolean }>('/api/admin/session').then(setState, () =>
      setState({ configured: false, signedIn: false }),
    );
  }, []);

  if (!state) {
    return (
      <div className="flex flex-1 items-center justify-center p-12">
        <div className="flex items-center gap-2 rounded-xl border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-4 py-3 text-[13px] text-[var(--lg-text-2)]">
          <Lock className="h-4 w-4 animate-pulse text-[var(--lg-text-3)]" />
          正在检查管理员会话状态…
        </div>
      </div>
    );
  }

  if (!state.configured) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <div className="flex max-w-[400px] flex-col items-center gap-3 rounded-[18px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-7 text-center">
          <Lock className="h-5 w-5 text-[var(--lg-text-2)]" strokeWidth={1.8} />
          <h2 className="text-[16px] font-semibold text-[var(--lg-text)]">本地管理会话尚未启用</h2>
          <p className="text-[13px] leading-relaxed text-[var(--lg-text-2)]">
            请在项目目录运行 <code className="lg-mono">npm run setup</code> 生成{' '}
            <code className="lg-mono">NEXTSTIAN_ADMIN_KEY</code> 后重启服务。
          </p>
        </div>
      </div>
    );
  }

  if (!state.signedIn) {
    return (
      <div className="flex min-h-[440px] flex-1 items-center justify-center p-6">
        <motion.form
          initial={{ opacity: 0, y: 10, scale: 0.985 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={APPLE_SPRING}
          className="lg-float flex w-full max-w-[400px] flex-col gap-5 p-7"
          onSubmit={async (event) => {
            event.preventDefault();
            setErrorMsg(null);
            setBusy(true);
            try {
              await api('/api/admin/session', 'POST', { key });
              setKey('');
              setState({ configured: true, signedIn: true });
              toast.success('已解锁管理会话');
            } catch (error) {
              const message = (error as Error).message || '管理员密钥不正确';
              setErrorMsg(message);
              toast.error(message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <div className="flex flex-col items-center gap-2.5 text-center">
            <span className="grid h-11 w-11 place-items-center rounded-2xl border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text)]">
              <Lock className="h-5 w-5" strokeWidth={1.8} />
            </span>
            <div>
              <h2 className="text-[17px] font-bold tracking-[-0.025em] text-[var(--lg-text)]">
                解锁管理钥匙串
              </h2>
              <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
                输入 <code className="lg-mono">.env.local</code> 中的 <code className="lg-mono">NEXTSTIAN_ADMIN_KEY</code>
              </p>
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <label htmlFor="admin-key" className="text-[12px] font-medium text-[var(--lg-text)]">
              管理员密钥
            </label>
            <div className="relative">
              <input
                id="admin-key"
                type={showKey ? 'text' : 'password'}
                autoComplete="current-password"
                placeholder="粘贴密钥…"
                className={`lg-input lg-mono !pe-10 ${errorMsg ? '!border-[var(--lg-red)]' : ''}`}
                value={key}
                onChange={(event) => {
                  setKey(event.target.value);
                  if (errorMsg) setErrorMsg(null);
                }}
              />
              <button
                type="button"
                aria-label={showKey ? '隐藏密钥' : '显示密钥'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-[var(--lg-text-3)] hover:text-[var(--lg-text)]"
                onClick={() => setShowKey((v) => !v)}
              >
                {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>

            {errorMsg && (
              <motion.div
                initial={{ opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                role="alert"
                className="flex items-center gap-2 rounded-lg bg-[var(--lg-red-soft)] px-3 py-2 text-[12px] font-medium text-[var(--lg-red)]"
              >
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span>{errorMsg}</span>
              </motion.div>
            )}
          </div>

          <button
            type="submit"
            className="lg-btn lg-btn-ink !h-10 w-full text-[13.5px] font-semibold"
            disabled={busy || !key.trim()}
          >
            {busy ? '正在验证…' : '解锁控制台'}
          </button>

          <p className="text-center text-[11.5px] text-[var(--lg-text-3)]">
            凭据仅保存在本机 127.0.0.1 HttpOnly 会话中
          </p>
        </motion.form>
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
      {/* Sheet bottom footer status bar (Design Master 05) */}
      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-[var(--lg-hairline)] px-5 py-3 sm:px-7">
        <span className="inline-flex items-center gap-2 text-[12px] text-[var(--lg-text-2)]">
          <span className="lg-status-dot !h-1.5 !w-1.5" />
          管理员会话已解锁
        </span>
        <button
          type="button"
          className="lg-btn lg-btn-sm"
          onClick={async () => {
            await api('/api/admin/session', 'DELETE').catch(() => undefined);
            setState({ configured: true, signedIn: false });
            toast.info('已锁定管理会话');
          }}
        >
          退出会话
        </button>
      </div>
    </div>
  );
}
