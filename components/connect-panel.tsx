'use client';

import { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { Check, Copy, Download } from 'lucide-react';
import { toast } from 'sonner';
import { copyText } from '@/lib/client/api';
import {
  agentSetupPrompt,
  cursorInstallLink,
  installSteps,
  vscodeInstallLink,
  type McpAuth,
  type McpClient,
} from '@/lib/client/mcp-install';
import { APPLE_SPRING, SegmentedControl } from './ui/liquid-primitives';

const CLIENTS: { id: McpClient; label: string }[] = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'vscode', label: 'VS Code' },
  { id: 'generic', label: '通用' },
];

/** Enough of a key to tell which one it is, safe to show on a shared screen. */
export const maskKey = (value: string) => (value.length > 11 ? `${value.slice(0, 11)}••••` : '••••');

/**
 * OAuth needs no key, so the panel is always shown; picking a key switches it to that key.
 * A key shows masked on screen, and the copy buttons copy it in full.
 */
export function ConnectPanel({
  keyName,
  token,
  missingTokenNote,
  scrollOnSelect = true,
}: {
  keyName?: string;
  token?: string;
  missingTokenNote?: string;
  /** Off where the panel follows a field being typed in, which must keep the page still. */
  scrollOnSelect?: boolean;
}) {
  const [origin, setOrigin] = useState('http://127.0.0.1:3000');
  const [client, setClient] = useState<McpClient>('claude');
  const [auth, setAuth] = useState<McpAuth>('oauth');
  const [copied, setCopied] = useState<string | null>(null);
  const panel = useRef<HTMLElement>(null);

  useEffect(() => setOrigin(window.location.origin), []);
  useEffect(() => {
    setAuth(keyName ? 'key' : 'oauth');
    if (scrollOnSelect && keyName && !token) panel.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [keyName, token, scrollOnSelect]);

  const url = `${origin}/api/mcp`;
  const prompt = agentSetupPrompt(origin);
  const steps = installSteps(client, auth, origin, token);
  const shownSteps = token ? installSteps(client, auth, origin, maskKey(token)) : steps;

  const copy = (code: string, done = '已复制接入配置') =>
    copyText(code).then(
      () => {
        setCopied(code);
        setTimeout(() => setCopied(null), 1600);
        toast.success(done);
      },
      () => toast.error('复制失败，浏览器拒绝了剪贴板访问'),
    );

  return (
    <motion.section
      ref={panel}
      id="connect"
      aria-label="接入 AI 客户端"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={APPLE_SPRING}
      className="flex min-w-0 flex-col gap-3 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-[var(--lg-text)]">
          接入 AI 客户端{auth === 'key' && keyName ? ` · ${keyName}` : ''}
        </span>
        <SegmentedControl
          value={auth}
          onChange={setAuth}
          layoutId="connect-auth-pill"
          ariaLabel="切换授权方式"
          options={[
            { id: 'oauth', label: 'OAuth 登录' },
            { id: 'key', label: 'API Key' },
          ]}
        />
      </div>
      <div className="[&_.lg-tabs]:flex-wrap [&_button]:whitespace-nowrap">
        <SegmentedControl
          value={client}
          onChange={setClient}
          layoutId="connect-client-pill"
          ariaLabel="选择 AI 客户端"
          options={CLIENTS}
        />
      </div>

      <p className="text-[12px] text-[var(--lg-text-2)]">
        {auth === 'oauth'
          ? '不需要签发 Key。首次连接在浏览器登录本站账号，在授权页上核对回调地址（配对码方式核对短码），选好空间、权限、写入方式（默认先提交提案）、页面范围和有效期后再点「允许访问」。授权后可在下方「我授权的应用」里修改或撤销。'
          : token
            ? '屏幕上的 Key 已打码，复制按钮会复制完整配置。配置里含 Key 明文，不要提交到仓库。'
            : (missingTokenNote ?? '权限以所选 Key 为准。在密钥列表点「接入」选一把 Key，下面的占位符换成它的明文。')}
      </p>
      {auth === 'oauth' && (
        <p className="text-[12px] text-[var(--lg-text-2)]">
          登录失败（例如授权页提示回调地址和应用注册的地址不一致）时，改用「API Key」方式接入。
        </p>
      )}
      {auth === 'oauth' && (client === 'codex' || client === 'claude') && (
        <p className="rounded-[10px] border border-[var(--lg-border-strong)] bg-[var(--lg-sheet)] px-3 py-2 text-[12px] text-[var(--lg-text)]">
          AI 运行在云端、SSH、容器或沙箱里时，浏览器登录后回不到它那台机器。这时把下面的提示词交给它，它会改用配对码：给你一个短码和链接，你在本站核对短码、来源和时间后点允许，它自己取回令牌。只批准你自己刚让它发起的请求。
        </p>
      )}

      {auth === 'oauth' && (
        <div className="flex min-w-0 flex-col gap-2 rounded-[12px] border border-[var(--lg-border-strong)] bg-[var(--lg-sheet)] p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-0 flex-1 basis-[220px] text-[12px] text-[var(--lg-text-2)]">
              把提示词粘给你的 AI（Claude Code、Codex、Cursor、VS Code 等），让它帮你接好。提示词里只有本站地址，没有密钥。
            </p>
            <button
              type="button"
              className="lg-btn lg-btn-sm lg-btn-primary shrink-0"
              onClick={() => void copy(prompt, '已复制提示词，粘给你的 AI 即可')}
            >
              {copied === prompt ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              {copied === prompt ? '已复制' : '复制提示词'}
            </button>
          </div>
          <details className="min-w-0 text-[12px] text-[var(--lg-text-2)]">
            <summary className="cursor-pointer select-none">查看提示词内容</summary>
            <pre className="lg-code mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words">{prompt}</pre>
          </details>
        </div>
      )}
      {auth === 'oauth' && <span className="text-[12px] font-medium text-[var(--lg-text)]">或者自己动手</span>}

      {auth === 'oauth' && client === 'cursor' && (
        <a className="lg-btn lg-btn-sm lg-btn-primary self-start" href={cursorInstallLink(url)}>
          <Download className="h-3.5 w-3.5" />
          一键安装到 Cursor
        </a>
      )}
      {auth === 'oauth' && client === 'vscode' && (
        <div className="flex flex-wrap gap-2">
          <a className="lg-btn lg-btn-sm lg-btn-primary" href={vscodeInstallLink(url)}>
            <Download className="h-3.5 w-3.5" />
            安装到 VS Code
          </a>
          <a className="lg-btn lg-btn-sm" href={vscodeInstallLink(url, 'vscode-insiders')}>
            安装到 VS Code Insiders
          </a>
        </div>
      )}

      <ol className="flex min-w-0 flex-col gap-3">
        {steps.map((step, index) => (
          <li key={step.title} className="flex min-w-0 flex-col gap-1.5">
            <div className="flex items-start justify-between gap-2">
              <span className="min-w-0 break-words text-[12px] font-medium text-[var(--lg-text)]">
                {steps.length > 1 ? `${index + 1}. ` : ''}
                {step.title}
              </span>
              {step.code && (
                <button
                  type="button"
                  className="lg-btn lg-btn-sm shrink-0"
                  aria-label={`复制：${step.title}`}
                  onClick={() => void copy(step.code!)}
                >
                  {copied === step.code ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied === step.code ? '已复制' : '复制'}
                </button>
              )}
            </div>
            {step.code && <pre className="lg-code !bg-[var(--lg-sheet)]">{shownSteps[index]?.code ?? step.code}</pre>}
          </li>
        ))}
      </ol>
    </motion.section>
  );
}
