'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  type SortingState,
  useReactTable,
} from '@tanstack/react-table';
import { motion } from 'motion/react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  EyeOff,
  KeyRound,
  Plus,
  Sparkles,
  Terminal,
  TerminalSquare,
} from 'lucide-react';
import { toast } from 'sonner';
import { api, copyText, formatTime } from '@/lib/client/api';
import { setPlaygroundKey } from '@/lib/client/key-store';
import { refreshStats } from '@/lib/client/stats';
import {
  APPLE_SPRING,
  IOSSwitch,
  PrimaryActionButton,
  SegmentedControl,
} from './ui/liquid-primitives';

interface Key {
  id: string;
  name: string;
  hint: string;
  scopes: string[];
  pathPrefixes: string[];
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

const scopeHelp = [
  { id: 'read', title: 'READ', desc: '读取与搜索' },
  { id: 'write', title: 'WRITE', desc: '新建与修改' },
  { id: 'tree', title: 'TREE', desc: '移动与排序' },
  { id: 'delete', title: 'DELETE', desc: '软删除' },
  { id: 'admin', title: 'ADMIN', desc: '全部权限' },
];

const showPrefix = (prefix: string) => (prefix ? `content/docs/${prefix}/*` : 'content/docs/*');

function Connect({ name, token }: { name: string; token?: string }) {
  const [origin, setOrigin] = useState('http://127.0.0.1:3000');
  const [tab, setTab] = useState<'cli' | 'mcp' | 'cursor'>('cli');
  const [copied, setCopied] = useState(false);

  useEffect(() => setOrigin(window.location.origin), []);
  const url = `${origin}/api/mcp`;
  const config = (server: Record<string, unknown>) => JSON.stringify({ mcpServers: { nextstian: server } }, null, 2);

  const snippets = {
    cli: {
      label: 'Claude CLI',
      code: `claude mcp add --transport http nextstian ${url} --header "Authorization: Bearer ${token ?? '<你的 Key>'}"`,
    },
    mcp: {
      label: '.mcp.json',
      code: config({ type: 'http', url, headers: { Authorization: `Bearer ${token ?? '${NEXTSTIAN_API_KEY}'}` } }),
    },
    cursor: {
      label: 'Cursor',
      code: config({ url, headers: { Authorization: `Bearer ${token ?? '${env:NEXTSTIAN_API_KEY}'}` } }),
    },
  };

  const active = snippets[tab];

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={APPLE_SPRING}
      className="flex flex-col gap-3 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-[var(--lg-text)]">接入配置 · {name}</span>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            value={tab}
            onChange={setTab}
            layoutId="key-connect-pill"
            ariaLabel="切换接入方式"
            options={[
              { id: 'cli', label: 'Claude CLI' },
              { id: 'mcp', label: '.mcp.json' },
              { id: 'cursor', label: 'Cursor' },
            ]}
          />
          <button
            type="button"
            className="lg-btn lg-btn-sm"
            onClick={() =>
              copyText(active.code).then(
                () => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1600);
                  toast.success('已复制接入配置', { description: active.label });
                },
                () => toast.error('复制失败，浏览器拒绝了剪贴板访问'),
              )
            }
          >
            {copied ? <Check className="h-3.5 w-3.5 text-[var(--lg-green-dot)]" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? '已复制' : '复制'}
          </button>
        </div>
      </div>

      {!token && (
        <p className="text-[12px] text-[var(--lg-text-2)]">
          明文仅在签发时展示一次。请将占位符替换为已保存的密钥或配置环境变量{' '}
          <code className="lg-mono">NEXTSTIAN_API_KEY</code>。
        </p>
      )}
      <pre className="lg-code !bg-[var(--lg-sheet)]">{active.code}</pre>
    </motion.div>
  );
}

const columnHelper = createColumnHelper<Key>();

export function KeysManager() {
  const [keys, setKeys] = useState<Key[]>([]);
  const [name, setName] = useState('Claude Code');
  const [prefixes, setPrefixes] = useState('content/docs/*');
  const [scopes, setScopes] = useState<string[]>(['read']);
  const [issued, setIssued] = useState<{ token: string; key: Key } | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [sorting, setSorting] = useState<SortingState>([{ id: 'createdAt', desc: true }]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => setKeys((await api<{ keys: Key[] }>('/api/admin/keys')).keys), []);
  useEffect(() => {
    load().catch((error) => toast.error((error as Error).message));
  }, [load]);

  const current = keys.find((key) => key.id === selected && !key.revokedAt);

  function toggleScope(id: string, next: boolean) {
    setScopes((prev) => (next ? (prev.includes(id) ? prev : [...prev, id]) : prev.filter((item) => item !== id)));
  }

  const revokeKey = useCallback(
    async (key: Key) => {
      if (confirming !== key.id) return setConfirming(key.id);
      try {
        await api('/api/admin/keys', 'DELETE', { id: key.id });
        if (issued?.key.id === key.id) setIssued(null);
        await Promise.all([load(), refreshStats()]);
        toast.success('Key 已吊销', { description: key.name });
      } catch (error) {
        toast.error((error as Error).message);
      } finally {
        setConfirming(null);
      }
    },
    [confirming, issued, load],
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
                  {!revoked && <span className="lg-status-dot !h-1.5 !w-1.5" title="活跃中" />}
                </div>
                <div className="lg-mono text-[11px] text-[var(--lg-text-3)]">{key.hint}…</div>
              </div>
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
        header: '权限',
        enableSorting: false,
        cell: (info) => (
          <div className="flex flex-wrap gap-1.5">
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
        ),
      }),
      columnHelper.accessor('createdAt', {
        header: '签发时间',
        cell: (info) => {
          const key = info.row.original;
          return (
            <div className="flex flex-col text-end">
              <span className="lg-mono text-[12px] text-[var(--lg-text-2)]">{formatTime(key.createdAt)}</span>
              {key.lastUsedAt && !key.revokedAt && (
                <span className="text-[11px] text-[var(--lg-text-3)]">最近 {formatTime(key.lastUsedAt)}</span>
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
              <div className="flex justify-end">
                <span className="lg-chip" data-tone="red">
                  已吊销
                </span>
              </div>
            );
          }
          return (
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                className={`lg-btn lg-btn-sm ${
                  selected === key.id ? '!border-[var(--lg-ink)] !bg-[var(--lg-accent-soft)]' : ''
                }`}
                onClick={() => setSelected(selected === key.id ? null : key.id)}
              >
                接入
              </button>
              <button
                type="button"
                className="lg-btn-destructive"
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
    [confirming, revokeKey, selected],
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
    <div className="flex flex-col gap-6 px-5 pb-6 sm:px-7">
      {/* Issue Key Container (Design Master 05) */}
      <form
        className="flex flex-col gap-4 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-5"
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          try {
            const result = await api<{ token: string; key: Key }>('/api/admin/keys', 'POST', {
              name,
              scopes,
              pathPrefixes: prefixes
                .split(/[\n,，]/)
                .map((item) => item.trim())
                .filter(Boolean),
            });
            setIssued(result);
            setSelected(result.key.id);
            await Promise.all([load(), refreshStats()]);
            toast.success('API Key 已签发', { description: `${result.key.name}（${result.key.scopes.join(', ')}）` });
          } catch (error) {
            toast.error((error as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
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
              value={prefixes}
              onChange={(event) => setPrefixes(event.target.value)}
            />
          </label>
        </div>

        {/* 5 crisp bordered switch cards with Apple green IOSSwitch (Design Master 05) */}
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-5">
          {scopeHelp.map((scope) => {
            const active = scopes.includes(scope.id);
            return (
              <div
                key={scope.id}
                className="flex items-center justify-between gap-2 rounded-[11px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-3 py-2.5 shadow-[var(--lg-shadow-xs)]"
              >
                <div className="min-w-0 text-[12px]">
                  <span className="lg-mono font-semibold text-[var(--lg-text)]">{scope.title}</span>
                  <span className="mx-1 text-[var(--lg-text-3)]">·</span>
                  <span className="text-[11.5px] text-[var(--lg-text-2)]">{scope.desc}</span>
                </div>
                <IOSSwitch
                  checked={active}
                  onChange={(next) => toggleScope(scope.id, next)}
                  label={`授予 ${scope.title} 权限`}
                />
              </div>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-0.5">
          <span className="text-[12px] text-[var(--lg-text-3)]">
            服务端仅持久化 SHA-256 哈希 · 已选 {scopes.length} 项权限
          </span>
          <PrimaryActionButton type="submit" loading={busy} disabled={!name.trim() || scopes.length === 0}>
            <Plus className="h-3.5 w-3.5" strokeWidth={2.3} />
            <span>签发新 Key</span>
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
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13.5px] font-semibold text-[var(--lg-text)]">
              请立即保存明文密钥：{issued.key.name}
            </span>
            <span className="lg-chip" data-tone="amber">
              仅显示一次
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
              我已保存
            </button>
          </div>
        </motion.div>
      )}

      {/* Issued Keys Hairline Table (@tanstack/react-table, Design Master 05) */}
      <div className="flex flex-col gap-2.5">
        <div className="flex items-center justify-between">
          <span className="text-[13.5px] font-semibold tracking-tight text-[var(--lg-text)]">
            已签发密钥 · 共 {keys.length} 条记录
          </span>
        </div>

        {keys.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] py-12 text-center">
            <KeyRound className="h-6 w-6 text-[var(--lg-text-3)]" strokeWidth={1.7} />
            <div className="text-[13.5px] font-medium text-[var(--lg-text)]">还没有签发任何 API Key</div>
            <p className="text-[12px] text-[var(--lg-text-3)]">在上方开启所需权限开关即可签发。</p>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-sheet)]">
            <table className="w-full min-w-[680px] border-separate border-spacing-0">
              <thead>
                {table.getHeaderGroups().map((headerGroup) => (
                  <tr key={headerGroup.id} className="bg-[var(--lg-surface-subtle)]">
                    {headerGroup.headers.map((header) => {
                      const canSort = header.column.getCanSort();
                      const sorted = header.column.getIsSorted();
                      const isRight = header.id === 'createdAt' || header.id === 'actions';
                      return (
                        <th
                          key={header.id}
                          className={`border-b border-[var(--lg-border)] px-4 py-3 text-[12px] font-semibold ${
                            isRight ? 'text-end' : 'text-start'
                          } ${sorted ? 'text-[var(--lg-text)]' : 'text-[var(--lg-text-3)]'}`}
                        >
                          {header.isPlaceholder ? null : canSort ? (
                            <button
                              type="button"
                              onClick={header.column.getToggleSortingHandler()}
                              className={`inline-flex cursor-pointer items-center gap-1 transition-colors hover:text-[var(--lg-text)] ${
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
              <tbody>
                {table.getRowModel().rows.map((row, rowIndex, allRows) => {
                  const isLast = rowIndex === allRows.length - 1;
                  return (
                    <tr
                      key={row.id}
                      className={`transition-colors hover:bg-[var(--lg-surface-subtle)] ${
                        row.original.revokedAt ? 'opacity-50' : ''
                      }`}
                    >
                      {row.getVisibleCells().map((cell) => (
                        <td
                          key={cell.id}
                          className={`px-4 py-3.5 align-middle text-[13px] ${
                            isLast ? '' : 'border-b border-[var(--lg-hairline)]'
                          }`}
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
      </div>

      {current && <Connect name={current.name} token={issued?.key.id === current.id ? issued.token : undefined} />}
    </div>
  );
}
