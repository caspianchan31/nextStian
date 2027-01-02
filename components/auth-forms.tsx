'use client';

import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { motion } from 'motion/react';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Mail,
  Network,
  ShieldCheck,
  Terminal,
  UserPlus,
} from 'lucide-react';
import { toast } from 'sonner';
import { authClient } from '@/lib/auth/client';
import { DEFAULT_RETURN_PATH } from '@/lib/auth/return-to';
import type { UserRole } from '@/lib/auth/types';
import { apiErrorMessage, formatTime } from '@/lib/client/api';
import { INVITE_ACCESS_TEXT } from '@/lib/client/invite-access';
import { refreshSession } from '@/lib/client/session';
import { LoadError } from './load-error';
import { ThemeSwitch } from './top-island';
import { APPLE_SPRING, PrimaryActionButton } from './ui/liquid-primitives';

class AuthRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

function parseRetryAfterSeconds(headerValue: string | null, body: Record<string, unknown>): number | undefined {
  const candidates = [headerValue, body.retryAfterSeconds, body.retryAfter];
  for (const candidate of candidates) {
    const parsed = Number(candidate);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(1, Math.ceil(parsed));
    }
  }
  return undefined;
}

function formatRateLimitMessage(retryAfterSeconds?: number): string {
  return retryAfterSeconds
    ? `尝试次数过多，请等待 ${retryAfterSeconds} 秒后重试`
    : '尝试次数过多，请稍后重试';
}

async function postAuthJson<T>(url: string, payload: Record<string, unknown>): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    cache: 'no-store',
  });
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('retry-after'), data);
      throw new AuthRequestError(429, formatRateLimitMessage(retryAfterSeconds), retryAfterSeconds);
    }
    throw new AuthRequestError(response.status, apiErrorMessage(response.status, data));
  }
  return data as T;
}

function GitHubGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="h-4 w-4 fill-current">
      <path d="M12 .5C5.65.5.5 5.65.5 12c0 5.09 3.29 9.4 7.86 10.92.58.11.79-.25.79-.55 0-.27-.01-1.17-.02-2.12-3.2.69-3.88-1.36-3.88-1.36-.52-1.33-1.28-1.69-1.28-1.69-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.03 1.76 2.7 1.25 3.36.96.1-.74.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.68 0-1.25.45-2.28 1.18-3.08-.12-.29-.51-1.46.11-3.04 0 0 .97-.31 3.16 1.18a10.9 10.9 0 0 1 5.76 0c2.19-1.49 3.16-1.18 3.16-1.18.62 1.58.23 2.75.11 3.04.74.8 1.18 1.83 1.18 3.08 0 4.41-2.69 5.38-5.26 5.67.41.36.78 1.06.78 2.14 0 1.54-.01 2.79-.01 3.17 0 .31.21.67.8.55A11.51 11.51 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
    </svg>
  );
}

function GoogleGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className="h-4 w-4">
      <path
        fill="currentColor"
        d="M21.35 11.1H12v2.98h5.35c-.23 1.5-1.74 4.4-5.35 4.4-3.22 0-5.85-2.67-5.85-5.98S8.78 6.52 12 6.52c1.83 0 3.06.78 3.76 1.45l2.56-2.47C16.68 3.96 14.55 3 12 3 7.03 3 3 7.03 3 12s4.03 9 9 9c5.2 0 8.64-3.65 8.64-8.8 0-.59-.06-1.05-.14-1.5Z"
      />
    </svg>
  );
}

/** Standalone Liquid Glass canvas shell for /login, /setup, and /invite/[token]. */
export function AuthPageShell({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh w-full flex-col bg-[var(--lg-canvas)]">
      <header className="mx-auto flex w-full max-w-[960px] items-center justify-between gap-3 px-5 py-5 sm:px-8">
        <Link href="/docs" className="flex items-center gap-2.5">
          <span className="lg-orb" />
          <span className="text-[15px] font-semibold tracking-[-0.024em] text-[var(--lg-text)]">
            NextStian
          </span>
          <span className="lg-status-dot" />
        </Link>

        <div className="flex items-center gap-2.5">
          <Link href="/docs" className="lg-btn lg-btn-sm">
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>返回文档</span>
          </Link>
          <ThemeSwitch />
        </div>
      </header>

      <main className="flex flex-1 items-center justify-center px-5 pb-14 pt-4">{children}</main>
    </div>
  );
}

/** First-run Owner initialization form protected by NEXTSTIAN_SETUP_TOKEN. */
export function SetupOwnerForm({
  setupTokenConfigured,
  onSuccess,
}: {
  setupTokenConfigured: boolean;
  onSuccess?: () => void;
}) {
  const [setupToken, setSetupToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!setupTokenConfigured) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 10, scale: 0.985 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={APPLE_SPRING}
        className="lg-float flex w-full max-w-[440px] flex-col gap-5 p-7"
      >
        <div className="flex flex-col items-center gap-2.5 text-center">
          <span className="grid h-11 w-11 place-items-center rounded-2xl border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text)]">
            <ShieldCheck className="h-5 w-5" strokeWidth={1.8} />
          </span>
          <div>
            <h2 className="text-[17px] font-bold tracking-[-0.025em] text-[var(--lg-text)]">
              首次初始化受令牌保护
            </h2>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
              为防止公网抢注，系统尚未开放直接创建管理员账号。请通过终端初始化或在环境中配置{' '}
              <code className="lg-mono">NEXTSTIAN_SETUP_TOKEN</code>。
            </p>
          </div>
        </div>

        <div className="flex flex-col gap-2.5 rounded-[13px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-4">
          <div className="flex items-center gap-2 text-[12px] font-semibold text-[var(--lg-text)]">
            <Terminal className="h-3.5 w-3.5 text-[var(--lg-text-2)]" />
            <span>推荐方式：运行初始化脚本</span>
          </div>
          <pre className="lg-code !bg-[var(--lg-sheet)] !p-3 !text-[11.5px]">
            {'# 1. 生成密钥与一次性 Setup Token 到 .env.local\nnpm run setup -- --generate-env\n\n# 2. 或直接创建首个 Owner 账号\nnpm run setup -- --email owner@example.com --name "Owner"'}
          </pre>
          <p className="text-[11.5px] leading-relaxed text-[var(--lg-text-3)]">
            配置完成后重启服务并刷新此页面，即可使用一次性 Setup Token 完成 Web 初始化，或直接前往登录页登录。
          </p>
        </div>

        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            className="lg-btn lg-btn-sm flex-1"
            onClick={() => void refreshSession()}
          >
            重新检测状态
          </button>
          <Link href="/login" className="lg-btn lg-btn-sm lg-btn-ink flex-1">
            前往登录页
          </Link>
        </div>
      </motion.div>
    );
  }

  return (
    <motion.form
      initial={{ opacity: 0, y: 10, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={APPLE_SPRING}
      className="lg-float flex w-full max-w-[440px] flex-col gap-4 p-7"
      onSubmit={async (event) => {
        event.preventDefault();
        setErrorMsg(null);
        setBusy(true);
        try {
          await postAuthJson('/api/auth/setup', {
            setupToken: setupToken.trim(),
            name: name.trim(),
            email: email.trim(),
            password,
          });
          setSetupToken('');
          setPassword('');
          await refreshSession();
          toast.success('站点初始化完成，已登录 Owner 账号');
          onSuccess?.();
        } catch (error) {
          const message = (error as Error).message || '初始化失败，请检查 Setup Token 与输入信息';
          setErrorMsg(message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="flex flex-col items-center gap-2.5 text-center">
        <span className="grid h-11 w-11 place-items-center rounded-2xl border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text)]">
          <ShieldCheck className="h-5 w-5" strokeWidth={1.8} />
        </span>
        <div>
          <div className="mb-1 inline-flex">
            <span className="lg-chip" data-tone="green">
              首次部署初始化
            </span>
          </div>
          <h2 className="text-[17px] font-bold tracking-[-0.025em] text-[var(--lg-text)]">
            创建首个 Owner 管理员
          </h2>
          <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
            输入 <code className="lg-mono">NEXTSTIAN_SETUP_TOKEN</code> 以完成一次性站点初始化。
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
          一次性 Setup Token
          <div className="relative">
            <input
              type={showToken ? 'text' : 'password'}
              autoComplete="off"
              required
              placeholder="粘贴 NEXTSTIAN_SETUP_TOKEN…"
              className="lg-input lg-mono !pe-10"
              value={setupToken}
              onChange={(event) => {
                setSetupToken(event.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
            />
            <button
              type="button"
              aria-label={showToken ? '隐藏令牌' : '显示令牌'}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-[var(--lg-text-3)] hover:text-[var(--lg-text)]"
              onClick={() => setShowToken((v) => !v)}
            >
              {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </label>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
            管理员姓名
            <input
              type="text"
              required
              maxLength={80}
              autoComplete="name"
              placeholder="Site Owner"
              className="lg-input"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
            />
          </label>

          <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
            登录邮箱
            <input
              type="email"
              required
              autoComplete="email"
              placeholder="owner@example.com"
              className="lg-input"
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
            />
          </label>
        </div>

        <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
          登录密码（至少 8 位）
          <div className="relative">
            <input
              type={showPassword ? 'text' : 'password'}
              required
              minLength={8}
              maxLength={128}
              autoComplete="new-password"
              placeholder="设置高强度密码…"
              className="lg-input !pe-10"
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
            />
            <button
              type="button"
              aria-label={showPassword ? '隐藏密码' : '显示密码'}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-[var(--lg-text-3)] hover:text-[var(--lg-text)]"
              onClick={() => setShowPassword((v) => !v)}
            >
              {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </label>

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

      <PrimaryActionButton
        type="submit"
        loading={busy}
        disabled={!setupToken.trim() || !name.trim() || !email.trim() || password.length < 8}
        className="!h-10 w-full text-[13.5px] font-semibold"
      >
        <span>完成初始化并登录</span>
      </PrimaryActionButton>

      <p className="text-center text-[11.5px] text-[var(--lg-text-3)]">
        首个用户创建完成后，初始化入口将永久锁定不可重放
      </p>
    </motion.form>
  );
}

/** Email + password sign-in form with optional GitHub/Google OAuth (no public self-signup). */
export function SignInForm({
  oauthProviders = [],
  callbackURL = DEFAULT_RETURN_PATH,
  onSuccess,
}: {
  oauthProviders?: Array<'github' | 'google' | 'oidc'>;
  callbackURL?: string;
  onSuccess?: () => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [oauthBusy, setOauthBusy] = useState<string | null>(null);

  async function handleOAuth(provider: 'github' | 'google' | 'oidc') {
    setErrorMsg(null);
    setOauthBusy(provider);
    try {
      const result = await authClient.signIn.social({
        provider,
        callbackURL,
      });
      if (result?.error) {
        const message =
          result.error.status === 429
            ? formatRateLimitMessage()
            : result.error.message || 'OAuth 登录失败';
        setErrorMsg(message);
        toast.error(message);
      }
    } catch (error) {
      const message = (error as Error).message || 'OAuth 登录失败';
      setErrorMsg(message);
      toast.error(message);
    } finally {
      setOauthBusy(null);
    }
  }

  return (
    <motion.form
      initial={{ opacity: 0, y: 10, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={APPLE_SPRING}
      className="lg-float flex w-full max-w-[408px] flex-col gap-5 p-7"
      onSubmit={async (event) => {
        event.preventDefault();
        setErrorMsg(null);
        setBusy(true);
        try {
          await postAuthJson('/api/admin/session', {
            email: email.trim(),
            password,
          });
          setPassword('');
          await refreshSession();
          toast.success('欢迎回来，已建立登录会话');
          onSuccess?.();
        } catch (error) {
          const message =
            error instanceof AuthRequestError && error.status === 401
              ? '邮箱或密码不正确'
              : (error as Error).message || '登录失败，请稍后再试';
          setErrorMsg(message);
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
            登录 NextStian 工作区
          </h2>
          <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
            使用团队邮箱与密码登录，以编辑文档或管理 API Key
          </p>
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
          邮箱地址
          <div className="relative">
            <Mail className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--lg-text-3)]" />
            <input
              id="login-email"
              type="email"
              required
              autoComplete="email"
              placeholder="name@example.com"
              className={`lg-input !ps-9 ${errorMsg ? '!border-[var(--lg-red)]' : ''}`}
              value={email}
              onChange={(event) => {
                setEmail(event.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
            />
          </div>
        </label>

        <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
          密码
          <div className="relative">
            <KeyRound className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--lg-text-3)]" />
            <input
              id="login-password"
              type={showPassword ? 'text' : 'password'}
              required
              autoComplete="current-password"
              placeholder="输入登录密码…"
              className={`lg-input !pe-10 !ps-9 ${errorMsg ? '!border-[var(--lg-red)]' : ''}`}
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
            />
            <button
              type="button"
              aria-label={showPassword ? '隐藏密码' : '显示密码'}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-[var(--lg-text-3)] hover:text-[var(--lg-text)]"
              onClick={() => setShowPassword((v) => !v)}
            >
              {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </label>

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

      <PrimaryActionButton
        type="submit"
        loading={busy}
        disabled={!email.trim() || !password}
        className="!h-10 w-full text-[13.5px] font-semibold"
      >
        <span>登录控制台</span>
      </PrimaryActionButton>

      {oauthProviders.length > 0 && (
        <div className="flex flex-col gap-2.5">
          <div className="flex items-center gap-3 text-[11px] text-[var(--lg-text-3)]">
            <span className="h-px flex-1 bg-[var(--lg-hairline)]" />
            <span>或使用已绑定第三方账号</span>
            <span className="h-px flex-1 bg-[var(--lg-hairline)]" />
          </div>

          <div className="grid gap-2">
            {oauthProviders.includes('github') && (
              <button
                type="button"
                className="lg-btn !h-9 w-full"
                disabled={Boolean(oauthBusy)}
                onClick={() => void handleOAuth('github')}
              >
                <GitHubGlyph />
                <span>{oauthBusy === 'github' ? '正在跳转 GitHub…' : '使用 GitHub 登录'}</span>
              </button>
            )}
            {oauthProviders.includes('google') && (
              <button
                type="button"
                className="lg-btn !h-9 w-full"
                disabled={Boolean(oauthBusy)}
                onClick={() => void handleOAuth('google')}
              >
                <GoogleGlyph />
                <span>{oauthBusy === 'google' ? '正在跳转 Google…' : '使用 Google 登录'}</span>
              </button>
            )}
            {oauthProviders.includes('oidc') && (
              <button
                type="button"
                className="lg-btn !h-9 w-full"
                disabled={Boolean(oauthBusy)}
                onClick={() => void handleOAuth('oidc')}
              >
                <Network className="h-4 w-4" strokeWidth={1.8} />
                <span>{oauthBusy === 'oidc' ? '正在跳转团队登录…' : '使用团队单点登录'}</span>
              </button>
            )}
          </div>
        </div>
      )}

      <p className="text-center text-[11.5px] leading-relaxed text-[var(--lg-text-3)]">
        已关闭公开自助注册 · 新成员请通过管理员签发的一次性邀请链接加入
      </p>
    </motion.form>
  );
}

interface InviteInspection {
  valid: boolean;
  reason?: 'not_found' | 'revoked' | 'expired' | 'accepted';
  email?: string | null;
  role?: UserRole;
  spaceRole?: keyof typeof INVITE_ACCESS_TEXT;
  expiresAt?: string;
}

const INVITE_REASON_TEXT: Record<NonNullable<InviteInspection['reason']>, string> = {
  not_found: '该邀请链接无效或不存在。',
  revoked: '该邀请已被管理员吊销。',
  expired: '该邀请已超过有效期。',
  accepted: '该邀请链接已被使用（每个邀请仅限一次性消费）。',
};

/** Invitation acceptance card for /invite/[token]. */
export function AcceptInviteForm({
  token,
  nextHref = DEFAULT_RETURN_PATH,
  loginHref = '/login',
  onSuccess,
}: {
  token: string;
  /** Where to go once the account exists. */
  nextHref?: string;
  loginHref?: string;
  onSuccess?: () => void;
}) {
  const [inspection, setInspection] = useState<InviteInspection | null>(null);
  const [verifyFailure, setVerifyFailure] = useState<{ title: string; message: string } | null>(null);
  const [verifyAttempt, setVerifyAttempt] = useState(0);
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [completed, setCompleted] = useState(false);

  useEffect(() => {
    let active = true;
    setVerifyFailure(null);
    setInspection(null);
    postAuthJson<InviteInspection>('/api/auth/invite', { action: 'verify', token })
      .then((info) => {
        if (!active) return;
        setInspection(info);
        if (info.email) setEmail(info.email);
      })
      .catch((error) => {
        if (!active) return;
        const status = error instanceof AuthRequestError ? error.status : undefined;
        if (status === 400 || status === 404) {
          setInspection({ valid: false, reason: 'not_found' });
          return;
        }
        /* Nothing was learned about the link, so it must not be called broken. */
        setVerifyFailure({
          title: status === 429 ? '请求过于频繁' : '没能校验邀请链接',
          message:
            error instanceof AuthRequestError ? error.message : '网络异常，请检查连接后重试。',
        });
      });
    return () => {
      active = false;
    };
  }, [token, verifyAttempt]);

  if (verifyFailure) {
    return (
      <div className="lg-float flex w-full max-w-[420px] flex-col">
        <LoadError {...verifyFailure} onRetry={() => setVerifyAttempt((attempt) => attempt + 1)} />
      </div>
    );
  }

  if (!inspection) {
    return (
      <div className="lg-float flex w-full max-w-[420px] items-center justify-center gap-2.5 p-8 text-[13px] text-[var(--lg-text-2)]">
        <UserPlus className="h-4 w-4 animate-pulse text-[var(--lg-text-3)]" />
        <span>正在校验邀请链接…</span>
      </div>
    );
  }

  if (completed) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 10, scale: 0.985 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={APPLE_SPRING}
        className="lg-float flex w-full max-w-[420px] flex-col items-center gap-4 p-7 text-center"
      >
        <span className="grid h-11 w-11 place-items-center rounded-2xl bg-[var(--lg-green-soft)] text-[var(--lg-green)]">
          <CheckCircle2 className="h-5 w-5" />
        </span>
        <div>
          <h2 className="text-[17px] font-bold tracking-[-0.025em] text-[var(--lg-text)]">
            账号已激活并登录
          </h2>
          <p className="mt-1 text-[12.5px] text-[var(--lg-text-2)]">
            正在进入 NextStian 文档工作区…
          </p>
        </div>
        <Link href={nextHref} className="lg-btn lg-btn-ink !h-9 w-full">
          {nextHref === DEFAULT_RETURN_PATH ? '立即进入' : '立即前往'}
        </Link>
      </motion.div>
    );
  }

  if (!inspection.valid) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 10, scale: 0.985 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={APPLE_SPRING}
        className="lg-float flex w-full max-w-[420px] flex-col items-center gap-4 p-7 text-center"
      >
        <span className="grid h-11 w-11 place-items-center rounded-2xl bg-[var(--lg-red-soft)] text-[var(--lg-red)]">
          <AlertCircle className="h-5 w-5" />
        </span>
        <div>
          <h2 className="text-[17px] font-bold tracking-[-0.025em] text-[var(--lg-text)]">
            邀请链接不可用
          </h2>
          <p className="mt-1.5 text-[13px] leading-relaxed text-[var(--lg-text-2)]">
            {INVITE_REASON_TEXT[inspection.reason ?? 'not_found']}
          </p>
        </div>
        <div className="flex w-full gap-2">
          <Link href="/docs" className="lg-btn lg-btn-sm flex-1">
            浏览公开文档
          </Link>
          <Link href={loginHref} className="lg-btn lg-btn-sm lg-btn-ink flex-1">
            前往登录
          </Link>
        </div>
      </motion.div>
    );
  }

  const emailLocked = Boolean(inspection.email);

  return (
    <motion.form
      initial={{ opacity: 0, y: 10, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={APPLE_SPRING}
      className="lg-float flex w-full max-w-[428px] flex-col gap-5 p-7"
      onSubmit={async (event) => {
        event.preventDefault();
        setErrorMsg(null);
        setBusy(true);
        try {
          await postAuthJson('/api/auth/invite', {
            token,
            email: email.trim(),
            name: name.trim(),
            password,
          });
          setPassword('');
          await refreshSession();
          setCompleted(true);
          toast.success('欢迎加入 NextStian，账号已创建并登录');
          onSuccess?.();
        } catch (error) {
          const message = (error as Error).message || '接受邀请失败';
          setErrorMsg(message);
          toast.error(message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="flex flex-col items-center gap-2.5 text-center">
        <span className="grid h-11 w-11 place-items-center rounded-2xl border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text)]">
          <UserPlus className="h-5 w-5" strokeWidth={1.8} />
        </span>
        <div>
          <div className="mb-1 flex items-center justify-center gap-1.5">
            <span className="lg-chip" data-tone="green">
              受邀权限 · {INVITE_ACCESS_TEXT[inspection.spaceRole ?? 'viewer'].label}
            </span>
          </div>
          <h2 className="text-[17px] font-bold tracking-[-0.025em] text-[var(--lg-text)]">
            接受团队邀请
          </h2>
          <p className="mt-1 text-[12.5px] text-[var(--lg-text-2)]">
            加入后，你{INVITE_ACCESS_TEXT[inspection.spaceRole ?? 'viewer'].description}
          </p>
          {inspection.expiresAt && (
            <p className="mt-1 text-[12px] text-[var(--lg-text-3)]">
              有效期至 {formatTime(inspection.expiresAt)}
            </p>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
          邮箱地址 {emailLocked ? <span className="text-[var(--lg-text-3)]">（已由邀请绑定）</span> : null}
          <input
            type="email"
            required
            readOnly={emailLocked}
            autoComplete="email"
            placeholder="you@example.com"
            className={`lg-input ${emailLocked ? 'cursor-not-allowed opacity-75' : ''}`}
            value={email}
            onChange={(event) => {
              if (!emailLocked) setEmail(event.target.value);
              if (errorMsg) setErrorMsg(null);
            }}
          />
        </label>

        <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
          你的姓名
          <input
            type="text"
            required
            maxLength={80}
            autoComplete="name"
            placeholder="显示在版本历史与操作记录中"
            className="lg-input"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (errorMsg) setErrorMsg(null);
            }}
          />
        </label>

        <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text)]">
          设置登录密码（至少 8 位）
          <div className="relative">
            <input
              type={showPassword ? 'text' : 'password'}
              required
              minLength={8}
              maxLength={128}
              autoComplete="new-password"
              placeholder="设置高强度密码…"
              className="lg-input !pe-10"
              value={password}
              onChange={(event) => {
                setPassword(event.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
            />
            <button
              type="button"
              aria-label={showPassword ? '隐藏密码' : '显示密码'}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-[var(--lg-text-3)] hover:text-[var(--lg-text)]"
              onClick={() => setShowPassword((v) => !v)}
            >
              {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
            </button>
          </div>
        </label>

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

      <PrimaryActionButton
        type="submit"
        loading={busy}
        disabled={!email.trim() || !name.trim() || password.length < 8}
        className="!h-10 w-full text-[13.5px] font-semibold"
      >
        <span>创建账号并登录</span>
      </PrimaryActionButton>
    </motion.form>
  );
}
