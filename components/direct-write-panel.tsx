'use client';

import { type FormEvent, useCallback, useEffect, useId, useState } from 'react';
import { toast } from 'sonner';
import { formatTime } from '@/lib/client/api';
import {
  addDirectWrite,
  approveDirectWrite,
  credentialKey,
  fetchDirectWrites,
  rejectDirectWrite,
  removeDirectWrite,
  type DirectWriteCredentialOption,
  type DirectWriteEntry,
  type DirectWriteList,
} from '@/lib/client/direct-writes';
import { useSessionState } from '@/lib/client/session';
import { PrimaryActionButton } from './ui/liquid-primitives';

const CREDENTIAL_LABELS = { api_key: 'API Key', oauth_grant: '应用授权' } as const;

const errorText = (cause: unknown, fallback: string) => (cause instanceof Error && cause.message ? cause.message : fallback);

export function targetLabel(entry: Pick<DirectWriteEntry, 'space' | 'target'>): string {
  return entry.target.type === 'folder'
    ? `目录 ${entry.space.slug}/${entry.target.folder}/`
    : `页面《${entry.target.title}》`;
}

/** Direct-write allowlists of the signed-in user's own proposal-mode keys and app authorizations. */
export function DirectWritePanel() {
  const session = useSessionState();
  if (!session?.user) return null;
  return <DirectWriteSection />;
}

export function DirectWriteSection({ initial }: { initial?: DirectWriteList }) {
  const [data, setData] = useState<DirectWriteList | null>(initial ?? null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!initial);
  const [focusId, setFocusId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await fetchDirectWrites());
    } catch (cause) {
      setError(errorText(cause, '白名单加载失败'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setFocusId(new URLSearchParams(window.location.search).get('directWrite'));
    if (!initial) void load();
  }, [initial, load]);

  useEffect(() => {
    if (!focusId || !data) return;
    const element = document.querySelector(`[data-direct-write-id="${CSS.escape(focusId)}"]`);
    if (element) element.scrollIntoView({ behavior: 'smooth', block: 'center' });
    else document.getElementById('direct-write')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [focusId, data]);

  const groups = (data?.credentials ?? []).map((credential) => ({
    credential,
    entries: (data?.entries ?? []).filter((entry) => credentialKey(entry.credential) === credentialKey(credential)),
  }));
  const focusedMissing = Boolean(focusId && data && !data.entries.some((entry) => entry.id === focusId));

  return (
    <section id="direct-write" className="scroll-mt-20 px-5 pb-8 sm:px-7" aria-labelledby="direct-write-title">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 id="direct-write-title" className="text-[15px] font-semibold text-[var(--lg-text)]">
            直写白名单
          </h2>
          <p className="mt-1 text-[12.5px] text-[var(--lg-text-3)]">
            提案方式的 Key 和应用授权，可以在这里列出的目录或页面直接新建和修改，其他地方照旧先提交提案。白名单不放开移动、排序、删除和恢复版本，也不会超出原来的授权范围。
          </p>
        </div>
        <button type="button" className="lg-btn lg-btn-sm min-h-10" onClick={() => void load()} disabled={loading}>
          刷新
        </button>
      </div>

      {error && <p className="mt-3 text-[12px] text-[var(--lg-red)]">{error}</p>}
      {focusedMissing && (
        <p className="mt-3 text-[12px] text-[var(--lg-text-3)]">这条申请已经处理过、过期或被撤回了。</p>
      )}
      {data && groups.length === 0 && (
        <p className="mt-4 text-[13px] text-[var(--lg-text-3)]">你没有提案方式的 Key 或应用授权，不需要白名单。</p>
      )}

      <div className="mt-4 grid gap-2.5">
        {groups.map(({ credential, entries }) => (
          <CredentialCard
            key={credentialKey(credential)}
            credential={credential}
            entries={entries}
            days={data?.days ?? [1, 7, 30]}
            defaultDays={data?.defaultDays ?? 7}
            focusId={focusId}
            onChanged={load}
          />
        ))}
      </div>
      {loading && <p className="mt-3 text-[13px] text-[var(--lg-text-3)]">正在加载…</p>}
    </section>
  );
}

function CredentialCard({
  credential,
  entries,
  days,
  defaultDays,
  focusId,
  onChanged,
}: {
  credential: DirectWriteCredentialOption;
  entries: DirectWriteEntry[];
  days: number[];
  defaultDays: number;
  focusId: string | null;
  onChanged: () => Promise<void>;
}) {
  const [adding, setAdding] = useState(false);
  return (
    <div className="lg-float p-4" data-credential={credentialKey(credential)}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="lg-chip !px-2 !py-0.5 !text-[10.5px]">{CREDENTIAL_LABELS[credential.type]}</span>
            <span className="break-all text-[13px] font-semibold text-[var(--lg-text)]">{credential.name}</span>
          </div>
          <p className="mt-1 text-[11.5px] text-[var(--lg-text-3)]">
            {!credential.allowlistable
              ? '应用只申请了提案方式，不能加白名单，需要重新授权。'
              : entries.length === 0
                ? '还没有白名单，所有写入都先提交提案。'
                : `${entries.length} 项`}
          </p>
        </div>
        {credential.allowlistable && (
          <button
            type="button"
            className="lg-btn lg-btn-sm min-h-10"
            aria-expanded={adding}
            onClick={() => setAdding((value) => !value)}
          >
            {adding ? '收起' : '添加目录或页面'}
          </button>
        )}
      </div>

      {entries.length > 0 && (
        <ul className="mt-3 flex flex-col divide-y divide-[var(--lg-hairline)] border-t border-[var(--lg-hairline)]">
          {entries.map((entry) => (
            <EntryRow
              key={entry.id}
              entry={entry}
              days={days}
              defaultDays={defaultDays}
              focused={entry.id === focusId}
              onChanged={onChanged}
            />
          ))}
        </ul>
      )}

      {adding && credential.allowlistable && (
        <AddForm
          credential={credential}
          days={days}
          defaultDays={defaultDays}
          onDone={async () => {
            setAdding(false);
            await onChanged();
          }}
        />
      )}
    </div>
  );
}

function EntryRow({
  entry,
  days,
  defaultDays,
  focused,
  onChanged,
}: {
  entry: DirectWriteEntry;
  days: number[];
  defaultDays: number;
  focused: boolean;
  onChanged: () => Promise<void>;
}) {
  const idPrefix = useId();
  const [chosenDays, setChosenDays] = useState(defaultDays);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const pending = entry.status === 'pending';

  async function act(task: () => Promise<unknown>, done: string) {
    setBusy(true);
    try {
      await task();
      toast.success(done, { description: targetLabel(entry) });
      await onChanged();
    } catch (cause) {
      toast.error(errorText(cause, '操作失败'));
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  function remove() {
    if (!confirming) return setConfirming(true);
    void act(() => removeDirectWrite(entry.id), pending ? '已撤回申请' : '已移出白名单，之后的写入先提交提案');
  }

  return (
    <li
      data-direct-write-id={entry.id}
      className={`flex flex-col gap-2 py-3 text-[12.5px] sm:flex-row sm:items-start sm:justify-between ${
        focused ? '-mx-2 rounded-[10px] bg-[var(--lg-accent-soft)] px-2' : ''
      }`}
    >
      <div className="min-w-0 flex-1 break-words">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-[var(--lg-text)]">{targetLabel(entry)}</span>
          <span className="lg-chip !px-2 !py-0.5 !text-[10.5px]" data-tone={pending ? 'amber' : 'green'}>
            {pending ? '待批准' : '生效中'}
          </span>
        </div>
        {entry.target.type === 'page' && (
          <p className="lg-mono mt-0.5 break-all text-[11px] text-[var(--lg-text-3)]">
            {entry.space.slug}/{entry.target.path}
          </p>
        )}
        {entry.reason && (
          <p className="mt-1 whitespace-pre-wrap break-words text-[12px] text-[var(--lg-text-2)]">理由：{entry.reason}</p>
        )}
        <p className="mt-0.5 text-[11.5px] text-[var(--lg-text-3)]">
          {pending
            ? `${entry.requestedByName} 申请于 ${formatTime(entry.createdAt)}${entry.requestExpiresAt ? `，${formatTime(entry.requestExpiresAt)} 前未处理自动作废` : ''}`
            : `${entry.decidedByName ?? '你'} 批准${entry.expiresAt ? `，到期 ${formatTime(entry.expiresAt)}` : ''}`}
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {pending && (
          <>
            <label className="sr-only" htmlFor={`${idPrefix}-days`}>
              有效期
            </label>
            <select
              id={`${idPrefix}-days`}
              className="lg-input min-h-10 !w-auto"
              value={chosenDays}
              disabled={busy}
              onChange={(event) => setChosenDays(Number(event.target.value))}
            >
              {days.map((value) => (
                <option key={value} value={value}>
                  {value} 天
                </option>
              ))}
            </select>
            <PrimaryActionButton
              className="lg-btn-sm min-h-10"
              loading={busy}
              onClick={() => void act(() => approveDirectWrite(entry.id, chosenDays), '已批准直写')}
            >
              批准
            </PrimaryActionButton>
            <button
              type="button"
              className="lg-btn lg-btn-sm min-h-10"
              disabled={busy}
              onClick={() => void act(() => rejectDirectWrite(entry.id), '已拒绝，24 小时内不能再申请同一范围')}
            >
              拒绝
            </button>
          </>
        )}
        {!pending && (
          <button
            type="button"
            className="lg-btn lg-btn-sm min-h-10 !text-[var(--lg-red)]"
            disabled={busy}
            onClick={remove}
            onBlur={() => setConfirming(false)}
          >
            {busy ? '处理中…' : confirming ? '再次点击确认删除' : '删除'}
          </button>
        )}
      </div>
    </li>
  );
}

function AddForm({
  credential,
  days,
  defaultDays,
  onDone,
}: {
  credential: DirectWriteCredentialOption;
  days: number[];
  defaultDays: number;
  onDone: () => Promise<void>;
}) {
  const idPrefix = useId();
  const [space, setSpace] = useState(credential.spaces[0]?.slug ?? '');
  const [kind, setKind] = useState<'folder' | 'path'>('folder');
  const [value, setValue] = useState('');
  const [chosenDays, setChosenDays] = useState(defaultDays);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const target = value.trim().replace(/^\/+|\/+$/g, '');
    if (!space || !target) return;
    setBusy(true);
    try {
      await addDirectWrite({
        credentialType: credential.type,
        credentialId: credential.id,
        space,
        ...(kind === 'folder' ? { folder: target } : { path: target }),
        days: chosenDays,
      });
      toast.success('已加入白名单', { description: `${space}/${target}` });
      await onDone();
    } catch (cause) {
      toast.error(errorText(cause, '添加失败'));
    } finally {
      setBusy(false);
    }
  }

  const choice =
    'flex min-h-10 cursor-pointer items-center gap-2 rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-3 py-2 text-[12.5px] text-[var(--lg-text)]';
  const field = 'flex min-w-0 flex-col gap-1.5 text-[12px] font-semibold text-[var(--lg-text)]';

  if (credential.spaces.length === 0) {
    return <p className="mt-3 text-[12px] text-[var(--lg-text-3)]">这条授权没有你还能访问的空间。</p>;
  }

  return (
    <form
      className="mt-4 grid gap-3 border-t border-[var(--lg-border)] pt-4 sm:grid-cols-2"
      onSubmit={(event) => void submit(event)}
      aria-label={`给 ${credential.name} 添加直写白名单`}
    >
      <label className={field}>
        空间
        <select className="lg-input min-h-10 w-full min-w-0" value={space} onChange={(event) => setSpace(event.target.value)}>
          {credential.spaces.map((option) => (
            <option key={option.id} value={option.slug}>
              {option.name || option.slug}（{option.slug}）
            </option>
          ))}
        </select>
      </label>
      <fieldset className="min-w-0">
        <legend className="mb-1.5 text-[12px] font-semibold text-[var(--lg-text)]">范围</legend>
        <div className="flex flex-wrap gap-2">
          {(['folder', 'path'] as const).map((option) => (
            <label key={option} className={choice}>
              <input
                type="radio"
                name={`${idPrefix}-kind`}
                value={option}
                checked={kind === option}
                onChange={() => setKind(option)}
              />
              <span>{option === 'folder' ? '目录' : '单个页面'}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <label className={`${field} sm:col-span-2`}>
        {kind === 'folder' ? '目录' : '页面路径'}
        <input
          className="lg-input lg-mono min-h-10 w-full min-w-0"
          value={value}
          required
          placeholder={kind === 'folder' ? '例如 guides/api（不能是整个空间）' : '例如 guides/intro.mdx'}
          onChange={(event) => setValue(event.target.value)}
        />
        <span className="text-[11.5px] font-normal text-[var(--lg-text-3)]">
          {kind === 'folder'
            ? '包含子目录。页面移出这个目录后不再直写。'
            : '按页面记录，改链接后仍然有效。'}
        </span>
      </label>
      <label className={field}>
        有效期
        <select
          className="lg-input min-h-10 w-full min-w-0"
          value={chosenDays}
          onChange={(event) => setChosenDays(Number(event.target.value))}
        >
          {days.map((option) => (
            <option key={option} value={option}>
              {option} 天
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap items-end gap-2">
        <PrimaryActionButton type="submit" className="lg-btn-sm min-h-10" loading={busy} disabled={!value.trim()}>
          加入白名单
        </PrimaryActionButton>
      </div>
    </form>
  );
}
