'use client';

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { isAdminRole } from '@/lib/auth/types';
import { api, formatTime } from '@/lib/client/api';
import { useSessionState } from '@/lib/client/session';

interface OAuthClientItem {
  id: string;
  name: string;
  redirectUris: string[];
  allowedScopes: string[];
  registration: 'dynamic' | 'manual';
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  activeGrants: number;
  users: { id: string; name: string; email: string }[];
}

interface OAuthClientPage {
  clients: OAuthClientItem[];
  total: number;
  nextOffset: number | null;
}

export function OAuthClientsPanel() {
  const session = useSessionState();
  if (!session?.user || !isAdminRole(session.user.role)) return null;
  return <OAuthClientList />;
}

function OAuthClientList() {
  const [clients, setClients] = useState<OAuthClientItem[]>([]);
  const [total, setTotal] = useState(0);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (offset = 0) => {
    setLoading(true);
    setError(null);
    try {
      const page = await api<OAuthClientPage>(`/api/admin/oauth-clients?offset=${offset}`);
      setClients((items) => (offset === 0 ? page.clients : [...items, ...page.clients]));
      setTotal(page.total);
      setNextOffset(page.nextOffset);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'OAuth 客户端列表加载失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function revoke(client: OAuthClientItem) {
    if (confirming !== client.id) return setConfirming(client.id);
    setBusyId(client.id);
    try {
      await api('/api/admin/oauth-clients', 'DELETE', { id: client.id });
      toast.success('客户端已撤销，已签发的 token 立即失效', { description: client.name });
      await load();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '撤销客户端失败');
    } finally {
      setBusyId(null);
      setConfirming(null);
    }
  }

  return (
    <section className="px-5 pb-8 sm:px-7" aria-labelledby="oauth-clients-title">
      <div className="flex items-end justify-between gap-3">
        <div>
          <h2 id="oauth-clients-title" className="text-[15px] font-semibold text-[var(--lg-text)]">
            OAuth 客户端
          </h2>
          <p className="mt-1 text-[12.5px] text-[var(--lg-text-3)]">
            MCP 等应用自行注册的客户端。名称由注册方填写，请结合回调地址和授权账号判断。
            {total > 0 && ` 共 ${total} 个。`}
          </p>
        </div>
        <button type="button" className="lg-btn lg-btn-sm" onClick={() => void load()} disabled={loading}>
          刷新
        </button>
      </div>

      {error && <p className="mt-3 text-[12px] text-[var(--lg-red)]">{error}</p>}
      {!loading && !error && clients.length === 0 && (
        <p className="mt-5 text-[13px] text-[var(--lg-text-3)]">还没有注册的 OAuth 客户端。</p>
      )}

      <div className="mt-4 grid gap-2.5">
        {clients.map((client) => (
          <div key={client.id} className="lg-float flex flex-wrap items-start justify-between gap-3 p-4">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="break-all text-[13px] font-semibold text-[var(--lg-text)]">{client.name}</span>
                <span className="lg-chip !px-1.5 !py-0 !text-[10px]">
                  {client.registration === 'dynamic' ? '动态注册' : '手动创建'}
                </span>
                <span className="lg-chip !px-1.5 !py-0 !text-[10px]" data-tone={client.revokedAt ? 'amber' : 'green'}>
                  {client.revokedAt ? '已撤销' : client.activeGrants > 0 ? `${client.activeGrants} 个有效授权` : '无有效授权'}
                </span>
              </div>
              <p className="lg-mono mt-1 break-all text-[11px] text-[var(--lg-text-3)]">{client.id}</p>
              {client.redirectUris.map((uri) => (
                <p key={uri} className="lg-mono break-all text-[11px] text-[var(--lg-text-2)]">
                  {uri}
                </p>
              ))}
              {client.redirectUris.length === 0 && (
                <p className="text-[11px] text-[var(--lg-text-2)]">配对码客户端（没有回调地址）</p>
              )}
              <p className="mt-1 text-[11.5px] text-[var(--lg-text-3)]">
                权限 {client.allowedScopes.join(' ')} · 注册于 {formatTime(client.createdAt)}
                {client.lastUsedAt && ` · 最近使用 ${formatTime(client.lastUsedAt)}`}
                {client.revokedAt && ` · 撤销于 ${formatTime(client.revokedAt)}`}
              </p>
              {client.users.length > 0 && (
                <p className="mt-0.5 break-all text-[11.5px] text-[var(--lg-text-2)]">
                  授权账号 {client.users.map((user) => `${user.name}（${user.email}）`).join('、')}
                </p>
              )}
            </div>
            {!client.revokedAt && (
              <button
                type="button"
                className="lg-btn lg-btn-sm !text-[var(--lg-red)]"
                disabled={busyId === client.id}
                onClick={() => void revoke(client)}
                onBlur={() => setConfirming((current) => (current === client.id ? null : current))}
              >
                {busyId === client.id ? '处理中…' : confirming === client.id ? '再次点击确认撤销' : '撤销'}
              </button>
            )}
          </div>
        ))}
      </div>

      {loading && <p className="mt-3 text-[13px] text-[var(--lg-text-3)]">正在加载…</p>}
      {!loading && nextOffset !== null && (
        <button type="button" className="lg-btn lg-btn-sm mt-3" onClick={() => void load(nextOffset)}>
          加载更多
        </button>
      )}
    </section>
  );
}
