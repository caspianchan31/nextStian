'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, formatTime } from '@/lib/client/api';
import { clearEditorDrafts } from '@/lib/client/editor-drafts';
import { subscribeSessionDevicesChanged, useSessionState } from '@/lib/client/session';

interface SessionDevice {
  id: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  ipAddress: string | null;
  userAgent: string | null;
  current: boolean;
}

/** Order matters: Edge and Opera also say Chrome, and Chrome also says Safari. */
function browserName(userAgent: string): string | null {
  if (/edg(e|a|ios)?\//i.test(userAgent)) return 'Edge';
  if (/opr\/|opera/i.test(userAgent)) return 'Opera';
  if (/firefox|fxios/i.test(userAgent)) return 'Firefox';
  if (/chrome|crios|chromium/i.test(userAgent)) return 'Chrome';
  if (/safari/i.test(userAgent)) return 'Safari';
  return null;
}

function systemName(userAgent: string): string | null {
  if (/iphone/i.test(userAgent)) return 'iPhone';
  if (/ipad/i.test(userAgent)) return 'iPad';
  if (/android/i.test(userAgent)) return 'Android';
  if (/macintosh|mac os/i.test(userAgent)) return 'Mac';
  if (/windows/i.test(userAgent)) return 'Windows';
  if (/linux/i.test(userAgent)) return 'Linux';
  return null;
}

export function deviceLabel(userAgent: string | null): string {
  if (!userAgent) return '未知设备';
  const browser = browserName(userAgent);
  const system = systemName(userAgent);
  if (browser && system) return `${system} 上的 ${browser}`;
  if (system) return `${system} 浏览器`;
  return browser ?? '浏览器会话';
}

export function SessionManager() {
  const session = useSessionState();
  const [sessions, setSessions] = useState<SessionDevice[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api<{ sessions: SessionDevice[] }>('/api/admin/sessions');
      setSessions(result.sessions);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '会话列表加载失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => subscribeSessionDevicesChanged(() => void load()), [load]);

  async function revoke(sessionId: string) {
    setBusyId(sessionId);
    setError(null);
    try {
      const result = await api<{ current: boolean }>('/api/admin/sessions', 'DELETE', { sessionId });
      if (result.current) {
        clearEditorDrafts();
        window.location.assign('/login');
      } else setSessions((items) => items.filter((item) => item.id !== sessionId));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '撤销会话失败');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="px-5 pb-8 sm:px-7" aria-labelledby="session-list-title">
      {session?.signedIn && session.user && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--lg-hairline)] bg-[var(--lg-surface-subtle)] px-4 py-3.5">
          <div className="min-w-0">
            <div className="text-[11px] font-medium uppercase tracking-[0.14em] text-[var(--lg-text-3)]">当前账号</div>
            <div className="mt-1 truncate text-[15px] font-semibold text-[var(--lg-text)]">{session.user.name}</div>
            <div className="mt-0.5 truncate text-[12px] text-[var(--lg-text-2)]">{session.user.email}</div>
          </div>
          <span className="lg-chip !px-2 !py-1 text-[11px]" data-tone="green">
            {session.user.role}
          </span>
        </div>
      )}
      <div className="flex items-end justify-between gap-3">
        <div>
          <h2 id="session-list-title" className="text-[15px] font-semibold text-[var(--lg-text)]">
            登录设备
          </h2>
          <p className="mt-1 text-[12.5px] text-[var(--lg-text-3)]">
            查看正在使用账号的浏览器，并撤销已经不再使用的设备。
          </p>
        </div>
        <button type="button" className="lg-btn lg-btn-sm" onClick={() => void load()} disabled={loading}>
          刷新
        </button>
      </div>

      {error && <p className="mt-3 text-[12px] text-[var(--lg-red)]">{error}</p>}
      {loading ? (
        <p className="mt-5 text-[13px] text-[var(--lg-text-3)]">正在加载设备…</p>
      ) : sessions.length === 0 ? (
        <p className="mt-5 text-[13px] text-[var(--lg-text-3)]">没有可用的登录会话。</p>
      ) : (
        <div className="mt-4 grid gap-2.5">
          {sessions.map((session) => (
            <div key={session.id} className="lg-float flex flex-wrap items-center justify-between gap-3 p-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13px] font-semibold text-[var(--lg-text)]">
                    {deviceLabel(session.userAgent)}
                  </span>
                  {session.current && (
                    <span className="lg-chip !px-1.5 !py-0 !text-[10px]" data-tone="green">
                      当前设备
                    </span>
                  )}
                </div>
                <p className="mt-1 truncate text-[11.5px] text-[var(--lg-text-3)]">
                  {session.ipAddress || '未知 IP'} · 最近使用 {formatTime(session.updatedAt)}
                </p>
                <p className="mt-0.5 text-[11px] text-[var(--lg-text-3)]">
                  到期 {formatTime(session.expiresAt)}
                </p>
              </div>
              <button
                type="button"
                className="lg-btn lg-btn-sm !text-[var(--lg-red)]"
                disabled={busyId === session.id}
                onClick={() => void revoke(session.id)}
              >
                {busyId === session.id ? '处理中…' : session.current ? '退出此设备' : '撤销设备'}
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
