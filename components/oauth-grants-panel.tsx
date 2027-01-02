'use client';

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import type { OAuthGrantSummary } from '@/lib/auth/oauth';
import type { ApiKeyWriteMode, Scope } from '@/lib/auth/types';
import { api, ApiError, formatTime } from '@/lib/client/api';
import { useSessionState } from '@/lib/client/session';

const SCOPE_LABELS: Record<Scope, string> = {
  read: '读取与搜索',
  write: '新建与修改页面',
  tree: '移动与整理目录',
  delete: '删除页面',
  admin: '全部权限',
};

const WRITE_MODE_LABELS: Record<ApiKeyWriteMode, string> = {
  propose: '先提交提案，由人审核后生效',
  direct: '直接写入',
};

const WRITE_SCOPES: readonly Scope[] = ['write', 'tree', 'delete', 'admin'];

export const requestsWrite = (grant: Pick<OAuthGrantSummary, 'requested'>) =>
  grant.requested.scopes.some((scope) => WRITE_SCOPES.includes(scope));

export const parseDirectories = (text: string) =>
  [...new Set(text.split(/[,，\n]/).map((item) => item.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean))];

const describeDirectories = (directories: string[]) =>
  directories.length === 0 ? '全部页面' : directories.map((directory) => `${directory}/`).join('、');

/** Field-specific text for a rejected edit; the server's own message otherwise. */
export function saveErrorMessage(cause: unknown): string {
  if (cause instanceof ApiError && (cause.body as { field?: string }).field === 'pathPrefixes') {
    return cause.status === 403
      ? '目录超出了应用申请的页面范围。'
      : '目录格式不对：请填空间里的目录，例如 guides/api，不要带 content/docs 或网址前缀。';
  }
  return cause instanceof Error ? cause.message : '保存失败';
}

export function OAuthGrantsPanel() {
  const session = useSessionState();
  if (!session?.user) return null;
  return <OAuthGrantList />;
}

export function OAuthGrantList({ initialGrants }: { initialGrants?: OAuthGrantSummary[] }) {
  const [grants, setGrants] = useState<OAuthGrantSummary[]>(initialGrants ?? []);
  const [loading, setLoading] = useState(!initialGrants);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await api<{ grants: OAuthGrantSummary[] }>('/api/admin/oauth-grants');
      setGrants(result.grants);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '授权列表加载失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!initialGrants) void load();
  }, [initialGrants, load]);

  return (
    <section className="px-5 pb-8 sm:px-7" aria-labelledby="oauth-grants-title">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 id="oauth-grants-title" className="text-[15px] font-semibold text-[var(--lg-text)]">
            我授权的应用
          </h2>
          <p className="mt-1 text-[12.5px] text-[var(--lg-text-3)]">
            你用 OAuth 授权过的 MCP 等应用。可以随时缩小范围或撤销，应用的下一次请求就按新设置执行。应用实际能做的事不会超过你当前的角色。
          </p>
        </div>
        <button type="button" className="lg-btn lg-btn-sm min-h-10" onClick={() => void load()} disabled={loading}>
          刷新
        </button>
      </div>

      {error && <p className="mt-3 text-[12px] text-[var(--lg-red)]">{error}</p>}
      {!loading && !error && grants.length === 0 && (
        <p className="mt-5 text-[13px] text-[var(--lg-text-3)]">你还没有授权过任何应用。</p>
      )}

      <div className="mt-4 grid gap-2.5">
        {grants.map((grant) => (
          <GrantCard
            key={grant.id}
            grant={grant}
            onSaved={(next) => setGrants((items) => items.map((item) => (item.id === next.id ? next : item)))}
            onRevoked={(id) => setGrants((items) => items.filter((item) => item.id !== id))}
          />
        ))}
      </div>

      {loading && <p className="mt-3 text-[13px] text-[var(--lg-text-3)]">正在加载…</p>}
    </section>
  );
}

function GrantCard({
  grant,
  onSaved,
  onRevoked,
}: {
  grant: OAuthGrantSummary;
  onSaved: (grant: OAuthGrantSummary) => void;
  onRevoked: (id: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const spaceNames = grant.spaceIds.map((id) => {
    const space = grant.options.spaces.find((option) => option.id === id);
    return space ? space.name || space.slug : '你已无权访问的空间';
  });
  const showWrite = requestsWrite(grant);

  async function revoke() {
    if (!confirming) return setConfirming(true);
    setBusy(true);
    try {
      await api('/api/admin/oauth-grants', 'DELETE', { id: grant.id });
      toast.success('已撤销授权，应用的令牌立即失效', { description: grant.client.name });
      onRevoked(grant.id);
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : '撤销授权失败');
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  return (
    <div className="lg-float p-4" data-grant-id={grant.id}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="break-all text-[13px] font-semibold text-[var(--lg-text)]">{grant.client.name}</span>
            <span className="text-[11px] text-[var(--lg-text-3)]">（名称由应用自己填写）</span>
          </div>
          {grant.client.redirectUris.map((uri) => (
            <p key={uri} className="lg-mono mt-0.5 break-all text-[11px] text-[var(--lg-text-2)]">
              回调地址 {uri}
            </p>
          ))}
          {grant.client.redirectUris.length === 0 && (
            <p className="mt-0.5 text-[11px] text-[var(--lg-text-2)]">配对码授权 · 令牌不自动续期，到期后 agent 需要重新配对</p>
          )}
          <p className="mt-1 text-[11.5px] text-[var(--lg-text-3)]">
            授权于 {formatTime(grant.createdAt)}
            {grant.lastUsedAt ? ` · 最近使用 ${formatTime(grant.lastUsedAt)}` : ' · 尚未使用'}
          </p>
          <p className="mt-0.5 text-[11.5px] text-[var(--lg-text-3)]">
            {grant.expiresAt
              ? `到期时间 ${formatTime(grant.expiresAt)}，到期后应用需要重新授权`
              : '旧授权：续期自动顺延，修改后按所选有效期'}
          </p>
          <dl className="mt-2 grid gap-1 text-[12px] text-[var(--lg-text-2)]">
            <div className="flex flex-wrap gap-x-2">
              <dt className="text-[var(--lg-text-3)]">空间</dt>
              <dd className="min-w-0 break-all">{spaceNames.join('、') || '无'}</dd>
            </div>
            <div className="flex flex-wrap gap-x-2">
              <dt className="text-[var(--lg-text-3)]">权限</dt>
              <dd className="min-w-0">{grant.scopes.map((scope) => SCOPE_LABELS[scope]).join('、')}</dd>
            </div>
            {showWrite && (
              <div className="flex flex-wrap gap-x-2">
                <dt className="text-[var(--lg-text-3)]">写入方式</dt>
                <dd className="min-w-0">
                  {WRITE_MODE_LABELS[grant.writeMode]}
                  {grant.writeMode === 'propose' && (grant.directWrites ?? 0) > 0 && (
                    <>
                      {' · '}
                      <a href="#direct-write" className="text-[var(--lg-accent)] underline-offset-2 hover:underline">
                        白名单 {grant.directWrites} 项
                      </a>
                    </>
                  )}
                </dd>
              </div>
            )}
            <div className="flex flex-wrap gap-x-2">
              <dt className="text-[var(--lg-text-3)]">页面范围</dt>
              <dd className="lg-mono min-w-0 break-all">{describeDirectories(grant.pathPrefixes)}</dd>
            </div>
          </dl>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="lg-btn lg-btn-sm min-h-10"
            aria-expanded={editing}
            disabled={busy}
            onClick={() => setEditing((value) => !value)}
          >
            {editing ? '收起' : '修改'}
          </button>
          <button
            type="button"
            className="lg-btn lg-btn-sm min-h-10 !text-[var(--lg-red)]"
            disabled={busy}
            onClick={() => void revoke()}
            onBlur={() => setConfirming(false)}
          >
            {busy && confirming ? '处理中…' : confirming ? '再次点击确认撤销' : '撤销'}
          </button>
        </div>
      </div>
      {editing && (
        <GrantEditor
          grant={grant}
          onCancel={() => setEditing(false)}
          onSaved={(next) => {
            onSaved(next);
            setEditing(false);
          }}
        />
      )}
    </div>
  );
}

export function GrantEditor({
  grant,
  onSaved,
  onCancel,
}: {
  grant: OAuthGrantSummary;
  onSaved: (grant: OAuthGrantSummary) => void;
  onCancel: () => void;
}) {
  const optionIds = new Set(grant.options.spaces.map((space) => space.id));
  const [spaceIds, setSpaceIds] = useState(() => grant.spaceIds.filter((id) => optionIds.has(id)));
  const extraScopes: Scope[] = grant.options.scopes.filter((scope) => scope !== 'read');
  const [scopes, setScopes] = useState<Scope[]>(() => grant.scopes.filter((scope) => extraScopes.includes(scope)));
  const proposeOnly = grant.requested.writeMode === 'propose';
  const [writeMode, setWriteMode] = useState<ApiKeyWriteMode>(proposeOnly ? 'propose' : grant.writeMode);
  const [directories, setDirectories] = useState(grant.pathPrefixes.join(', '));
  const [expiry, setExpiry] = useState<string>(grant.expiresAt ? 'keep' : '30');
  const [busy, setBusy] = useState(false);
  const showWrite = requestsWrite(grant);
  const idPrefix = `grant-${grant.id}`;

  const toggle = <T,>(list: T[], item: T, on: boolean) => (on ? [...list.filter((value) => value !== item), item] : list.filter((value) => value !== item));

  async function save(event: FormEvent) {
    event.preventDefault();
    if (spaceIds.length === 0) return toast.error('至少选一个空间');
    setBusy(true);
    try {
      const result = await api<{ grant: OAuthGrantSummary }>('/api/admin/oauth-grants', 'PATCH', {
        id: grant.id,
        spaceIds,
        scopes: ['read', ...scopes],
        writeMode: proposeOnly ? 'propose' : writeMode,
        pathPrefixes: parseDirectories(directories),
        ...(expiry === 'keep' ? {} : { expiresInDays: Number(expiry) }),
      });
      toast.success('已保存，应用下一次请求按新范围生效', { description: grant.client.name });
      onSaved(result.grant);
    } catch (cause) {
      toast.error(saveErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  const choice = 'flex min-h-10 cursor-pointer items-center gap-2 rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-3 py-2 text-[12.5px] text-[var(--lg-text)]';
  const legend = 'mb-1.5 text-[12px] font-semibold text-[var(--lg-text)]';

  return (
    <form className="mt-4 grid gap-4 border-t border-[var(--lg-border)] pt-4" onSubmit={(event) => void save(event)} aria-label={`修改 ${grant.client.name} 的授权`}>
      <fieldset className="min-w-0">
        <legend className={legend}>空间（至少选一个）</legend>
        <div className="flex flex-wrap gap-2">
          {grant.options.spaces.map((space) => (
            <label key={space.id} className={`${choice} min-w-0`}>
              <input
                type="checkbox"
                name="spaceIds"
                value={space.id}
                checked={spaceIds.includes(space.id)}
                onChange={(event) => setSpaceIds((list) => toggle(list, space.id, event.target.checked))}
              />
              <span className="min-w-0 break-all">{space.name || space.slug}</span>
              <span className="lg-mono break-all text-[11px] text-[var(--lg-text-3)]">{space.slug}</span>
            </label>
          ))}
        </div>
        {grant.options.spaces.length === 0 && <p className="text-[12px] text-[var(--lg-text-3)]">你现在没有能读的空间。</p>}
      </fieldset>

      <fieldset className="min-w-0">
        <legend className={legend}>权限</legend>
        <div className="flex flex-wrap gap-2">
          <label className={`${choice} opacity-70`}>
            <input type="checkbox" name="scopes" value="read" checked disabled />
            <span>{SCOPE_LABELS.read}（必选）</span>
          </label>
          {extraScopes.map((scope) => (
            <label key={scope} className={choice}>
              <input
                type="checkbox"
                name="scopes"
                value={scope}
                checked={scopes.includes(scope)}
                onChange={(event) => setScopes((list) => toggle(list, scope, event.target.checked))}
              />
              <span>{SCOPE_LABELS[scope]}</span>
            </label>
          ))}
        </div>
      </fieldset>

      {showWrite && (
        <fieldset className="min-w-0">
          <legend className={legend}>写入方式</legend>
          <div className="flex flex-wrap gap-2">
            {(proposeOnly ? (['propose'] as const) : (['propose', 'direct'] as const)).map((mode) => (
              <label key={mode} className={choice}>
                <input
                  type="radio"
                  name={`${idPrefix}-writeMode`}
                  value={mode}
                  checked={writeMode === mode}
                  onChange={() => setWriteMode(mode)}
                />
                <span>{WRITE_MODE_LABELS[mode]}</span>
              </label>
            ))}
          </div>
          {proposeOnly && <p className="mt-1 text-[11.5px] text-[var(--lg-text-3)]">应用申请时只要了提交提案，不能改成直接写入。</p>}
        </fieldset>
      )}

      <label className="flex min-w-0 flex-col gap-1.5 text-[12px] font-semibold text-[var(--lg-text)]">
        页面范围
        <input
          className="lg-input lg-mono min-h-10 w-full min-w-0"
          name="pathPrefixes"
          value={directories}
          placeholder="留空 = 全部页面；多个目录用逗号分隔，如 guides, api"
          onChange={(event) => setDirectories(event.target.value)}
        />
        <span className="break-all text-[11.5px] font-normal text-[var(--lg-text-3)]">
          {grant.requested.pathPrefixes.length > 0
            ? `应用申请的范围是 ${describeDirectories(grant.requested.pathPrefixes)}，只能在这些目录内选。留空 = 应用申请的全部范围。`
            : '留空 = 全部页面。填目录后，应用只能看到这些目录下的页面。'}
        </span>
      </label>

      <fieldset className="min-w-0">
        <legend className={legend}>有效期</legend>
        <div className="flex flex-wrap gap-2">
          {[...(grant.expiresAt ? ['keep'] : []), ...grant.options.expiresInDays.map(String)].map((value) => (
            <label key={value} className={choice}>
              <input
                type="radio"
                name={`${idPrefix}-expiresInDays`}
                value={value}
                checked={expiry === value}
                onChange={() => setExpiry(value)}
              />
              <span>{value === 'keep' ? '保持不变' : `${value} 天`}</span>
            </label>
          ))}
        </div>
        <p className="mt-1 text-[11.5px] text-[var(--lg-text-3)]">从保存时开始计算，应用刷新令牌不会顺延。</p>
      </fieldset>

      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="lg-btn lg-btn-sm min-h-10" onClick={onCancel} disabled={busy}>
          取消
        </button>
        <button type="submit" className="lg-btn lg-btn-sm lg-btn-primary min-h-10" disabled={busy || spaceIds.length === 0}>
          {busy ? '保存中…' : '保存'}
        </button>
      </div>
    </form>
  );
}
