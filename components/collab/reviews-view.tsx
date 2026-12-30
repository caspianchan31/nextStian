'use client';

import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowLeft, Check, ChevronDown, ChevronRight, Plus, RotateCcw } from 'lucide-react';
import { toast } from 'sonner';
import { formatTime } from '@/lib/client/api';
import {
  collabErrorMessage,
  createBundle,
  decideBundle,
  fetchBundle,
  fetchBundleOptions,
  fetchBundles,
  updateBundle,
} from '@/lib/client/collab';
import { useSessionState } from '@/lib/client/session';
import { DEFAULT_SPACE_SLUG, fetchSpaces, type SpaceSummary } from '@/lib/client/spaces';
import {
  BUNDLE_ITEM_MAX,
  BUNDLE_TITLE_MAX,
  REVIEW_NOTE_MAX,
  REVIEWER_MAX,
  type BundleDetail,
  type BundleOptions,
  type BundleSummary,
  type ReviewDecision,
} from '@/lib/collab/types';
import { DiffViewer } from '../diff-viewer';
import { PrimaryActionButton } from '../ui/liquid-primitives';
import { BundleStatusChip, PeoplePicker, REVIEWER_STATUS, ReviewerChips, useRequestId } from './shared';

const CARD = 'rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] p-3.5 shadow-[var(--lg-shadow-xs)] sm:p-5';
const MERGE_NOTICE = '审阅结论不会自动合并提案，合并仍在提案审批页。';

const PROPOSAL_STATUS: Record<string, { label: string; tone?: 'green' | 'amber' | 'red' }> = {
  pending: { label: '待审批' },
  approved: { label: '已合并', tone: 'green' },
  rejected: { label: '已驳回', tone: 'red' },
  stale: { label: '已过期', tone: 'amber' },
};

function Notice({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
      {children}
    </p>
  );
}

function Failure({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className={`${CARD} flex flex-wrap items-center gap-3 text-[13px] text-[var(--lg-text-2)]`}>
      <span>{message}</span>
      <button type="button" className="lg-btn" onClick={onRetry}>
        重试
      </button>
    </div>
  );
}

const BackLink = () => (
  <Link href="/reviews" className="lg-btn self-start">
    <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.9} />
    <span>全部评审</span>
  </Link>
);

const FILTERS = [
  { id: 'all', label: '全部', match: (_bundle: BundleSummary) => true },
  { id: 'mine', label: '待我审阅', match: (bundle: BundleSummary) => bundle.awaitingMe },
  { id: 'open', label: '进行中', match: (bundle: BundleSummary) => bundle.status === 'open' },
  { id: 'closed', label: '已关闭', match: (bundle: BundleSummary) => bundle.status === 'closed' },
] as const;

function BundleList() {
  const [bundles, setBundles] = useState<BundleSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]['id']>('all');

  const load = useCallback(() => {
    setError(null);
    fetchBundles()
      .then((result) => setBundles(result.bundles))
      .catch((err) => setError(collabErrorMessage(err)));
  }, []);
  useEffect(load, [load]);

  const active = FILTERS.find((item) => item.id === filter) ?? FILTERS[0];
  const visible = (bundles ?? []).filter(active.match);

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label="筛选评审" className="flex flex-wrap gap-1.5">
          {FILTERS.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={filter === item.id}
              onClick={() => setFilter(item.id)}
              className={`lg-btn lg-btn-pill ${filter === item.id ? 'lg-btn-ink' : ''}`}
            >
              {item.label}
              {item.id === 'mine' && bundles ? ` ${bundles.filter(item.match).length}` : ''}
            </button>
          ))}
        </div>
        <Link href="/reviews?new=1" className="lg-btn lg-btn-primary ms-auto">
          <Plus className="h-3.5 w-3.5" strokeWidth={2} />
          <span>新建评审包</span>
        </Link>
      </div>

      {error ? (
        <Failure message={error} onRetry={load} />
      ) : !bundles ? (
        <div className={`${CARD} text-[13px] text-[var(--lg-text-3)]`}>正在加载评审…</div>
      ) : visible.length === 0 ? (
        <div className={`${CARD} py-10 text-center text-[13px] text-[var(--lg-text-3)]`}>
          {bundles.length === 0 ? '还没有评审包。可以在页面下方点“请求审阅”，或在这里新建。' : '没有符合筛选条件的评审'}
        </div>
      ) : (
        <ul className="flex flex-col gap-2.5">
          {visible.map((bundle) => (
            <li key={bundle.id}>
              <Link href={`/reviews?id=${encodeURIComponent(bundle.id)}`} className={`${CARD} flex flex-col gap-2 hover:border-[var(--lg-border-strong)]`}>
                <span className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 text-[14px] font-semibold text-[var(--lg-text)] [overflow-wrap:anywhere]">
                    {bundle.title}
                  </span>
                  <BundleStatusChip status={bundle.status} />
                  {bundle.awaitingMe && (
                    <span className="lg-chip" data-tone="amber">
                      待我审阅
                    </span>
                  )}
                </span>
                <span className="text-[11.5px] text-[var(--lg-text-3)]">
                  {bundle.spaceSlug} · {bundle.itemCount} 项 · {bundle.createdByName} 发起于 {formatTime(bundle.createdAt)}
                </span>
                <ReviewerChips reviewers={bundle.reviewers} />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function CheckRow({
  checked,
  onChange,
  title,
  hint,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  title: string;
  hint: string;
}) {
  return (
    <label className="flex min-h-11 shrink-0 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-1 hover:bg-[var(--lg-accent-soft)]">
      <input
        type="checkbox"
        className="h-4 w-4 shrink-0 accent-[var(--lg-ink)]"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="min-w-0">
        <span className="block truncate text-[13px] text-[var(--lg-text)]">{title}</span>
        <span className="block truncate text-[11px] text-[var(--lg-text-3)]">{hint}</span>
      </span>
    </label>
  );
}

function CreateBundle({ initialSpace }: { initialSpace?: string }) {
  const router = useRouter();
  const userId = useSessionState()?.user?.id;
  const [spaces, setSpaces] = useState<SpaceSummary[] | null>(null);
  const [space, setSpace] = useState('');
  const [options, setOptions] = useState<BundleOptions | null>(null);
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const [filter, setFilter] = useState('');
  /** documentId to the typed baseline version; empty keeps the server default. */
  const [pages, setPages] = useState<Record<string, string>>({});
  const [proposalIds, setProposalIds] = useState<string[]>([]);
  const [reviewerIds, setReviewerIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRequestId();

  useEffect(() => {
    fetchSpaces()
      .then((list) => {
        const mine = list.filter((item) => item.myRole !== null);
        setSpaces(mine);
        const preferred = [initialSpace, DEFAULT_SPACE_SLUG].find((slug) => mine.some((item) => item.slug === slug));
        setSpace(preferred ?? mine[0]?.slug ?? '');
      })
      .catch((err) => setError(collabErrorMessage(err)));
  }, [initialSpace]);

  useEffect(() => {
    setOptions(null);
    setPages({});
    setProposalIds([]);
    setReviewerIds([]);
    if (!space) return;
    let active = true;
    fetchBundleOptions(space)
      .then((result) => {
        if (active) setOptions(result);
      })
      .catch((err) => {
        if (active) setError(collabErrorMessage(err));
      });
    return () => {
      active = false;
    };
  }, [space]);

  const selectedPages = (options?.pages ?? []).filter((page) => page.documentId in pages);
  const itemCount = selectedPages.length + proposalIds.length;
  const needle = filter.trim().toLowerCase();
  const listedPages = (options?.pages ?? []).filter(
    (page) => !needle || page.title.toLowerCase().includes(needle) || page.path.toLowerCase().includes(needle),
  );

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!title.trim()) return setError('请填写评审标题');
    if (itemCount === 0) return setError('请至少选择一个页面或提案');
    if (itemCount > BUNDLE_ITEM_MAX) return setError(`页面和提案合计最多 ${BUNDLE_ITEM_MAX} 项`);
    if (reviewerIds.length === 0) return setError('请至少选择一位审阅人');
    if (reviewerIds.length > REVIEWER_MAX) return setError(`审阅人最多 ${REVIEWER_MAX} 位`);
    const badVersion = selectedPages.find((page) => {
      const value = pages[page.documentId];
      return value !== '' && !(Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= page.version);
    });
    if (badVersion) return setError(`「${badVersion.title}」的对比起点需在 1 到 ${badVersion.version} 之间`);
    setBusy(true);
    setError(null);
    try {
      const payload = {
        space,
        title: title.trim(),
        note: note.trim(),
        pages: selectedPages.map((page) => ({
          documentId: page.documentId,
          ...(pages[page.documentId] ? { fromVersion: Number(pages[page.documentId]) } : {}),
        })),
        proposalIds,
        reviewerIds,
      };
      const { id } = await createBundle({ ...payload, requestId: requestId.for(payload) });
      requestId.done();
      toast.success('评审包已创建');
      router.push(`/reviews?id=${encodeURIComponent(id)}`);
    } catch (err) {
      setError(collabErrorMessage(err));
      setBusy(false);
    }
  }

  if (spaces && spaces.length === 0) {
    return (
      <>
        <BackLink />
        <Notice>你还不是任何空间的成员，无法发起评审。</Notice>
      </>
    );
  }

  return (
    <>
      <BackLink />
      <form noValidate onSubmit={(event) => void submit(event)} className="flex flex-col gap-3.5 text-[12px] font-medium text-[var(--lg-text)]">
        <section className={`${CARD} flex flex-col gap-3.5`}>
          <h2 className="text-[15px] font-semibold">新建评审包</h2>
          <label className="flex flex-col gap-1.5">
            空间
            <select className="lg-input max-sm:!text-[16px]" value={space} onChange={(event) => setSpace(event.target.value)}>
              {(spaces ?? []).map((item) => (
                <option key={item.slug} value={item.slug}>
                  {item.name}（{item.slug}）
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1.5">
            标题
            <input className="lg-input max-sm:!text-[16px]" value={title} maxLength={BUNDLE_TITLE_MAX} onChange={(event) => setTitle(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1.5">
            说明（可选）
            <textarea className="lg-input min-h-[68px] resize-y max-sm:!text-[16px]" value={note} maxLength={REVIEW_NOTE_MAX} onChange={(event) => setNote(event.target.value)} />
          </label>
        </section>

        {!options ? (
          !error && <div className={`${CARD} font-normal text-[var(--lg-text-3)]`}>正在读取可选内容…</div>
        ) : (
          <>
            <section className={`${CARD} flex flex-col gap-2.5`}>
              <h3 className="text-[13px] font-semibold">页面修改（已选 {selectedPages.length}）</h3>
              <input
                aria-label="筛选页面"
                className="lg-input max-sm:!text-[16px]"
                placeholder="按标题或路径筛选"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
              <div className="flex max-h-64 flex-col overflow-y-auto rounded-[10px] border border-[var(--lg-border)] p-1 font-normal">
                {listedPages.length === 0 && <p className="px-2.5 py-2 text-[var(--lg-text-3)]">没有匹配的页面</p>}
                {listedPages.map((page) => (
                  <CheckRow
                    key={page.documentId}
                    title={page.title}
                    hint={`${page.path} · v${page.version}`}
                    checked={page.documentId in pages}
                    onChange={(checked) =>
                      setPages((current) => {
                        const next = { ...current };
                        if (checked) next[page.documentId] = '';
                        else delete next[page.documentId];
                        return next;
                      })
                    }
                  />
                ))}
              </div>
              {selectedPages.map((page) => (
                <label key={page.documentId} className="flex flex-wrap items-center justify-between gap-2 font-normal">
                  <span className="min-w-0 flex-1 truncate">{page.title}：从哪个版本开始对比</span>
                  <input
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={page.version}
                    className="lg-input !w-28 max-sm:!text-[16px]"
                    placeholder={String(Math.max(1, page.version - 1))}
                    value={pages[page.documentId]}
                    onChange={(event) => setPages((current) => ({ ...current, [page.documentId]: event.target.value }))}
                  />
                </label>
              ))}
            </section>

            <section className={`${CARD} flex flex-col gap-2.5`}>
              <h3 className="text-[13px] font-semibold">待审提案（已选 {proposalIds.length}）</h3>
              {options.proposals.length === 0 ? (
                <p className="font-normal text-[var(--lg-text-3)]">这个空间没有待审提案</p>
              ) : (
                <div className="flex max-h-56 flex-col overflow-y-auto rounded-[10px] border border-[var(--lg-border)] p-1 font-normal">
                  {options.proposals.map((proposal) => (
                    <CheckRow
                      key={proposal.proposalId}
                      title={proposal.title || proposal.path}
                      hint={`${proposal.path} · ${proposal.authorName}`}
                      checked={proposalIds.includes(proposal.proposalId)}
                      onChange={(checked) =>
                        setProposalIds((current) =>
                          checked ? [...current, proposal.proposalId] : current.filter((id) => id !== proposal.proposalId),
                        )
                      }
                    />
                  ))}
                </div>
              )}
            </section>

            <section className={`${CARD} flex flex-col gap-2.5`}>
              <h3 className="text-[13px] font-semibold">审阅人（已选 {reviewerIds.length}）</h3>
              <PeoplePicker people={options.people.filter((person) => person.id !== userId)} selected={reviewerIds} onChange={setReviewerIds} />
              <p className="font-normal text-[var(--lg-text-3)]">审阅人必须能查看评审包里的每一项。{MERGE_NOTICE}</p>
            </section>
          </>
        )}

        {error && <p className="text-[12.5px] font-normal text-[var(--lg-red)]">{error}</p>}
        <div className="flex justify-end">
          <PrimaryActionButton type="submit" loading={busy} disabled={!options}>
            创建评审包
          </PrimaryActionButton>
        </div>
      </form>
    </>
  );
}

function ItemCard({ item, spaceSlug, initiallyOpen }: { item: BundleDetail['items'][number]; spaceSlug: string; initiallyOpen: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const status = item.kind === 'proposal' ? PROPOSAL_STATUS[item.status] : null;
  const fromLabel = item.kind === 'page' ? `v${item.fromVersion}` : item.baseVersion === null ? '无基线' : `基准 v${item.baseVersion}`;
  const toLabel = item.kind === 'page' ? `v${item.toVersion}` : '提案内容';
  return (
    <li className={`${CARD} flex min-w-0 flex-col gap-2.5`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="lg-chip">{item.kind === 'page' ? '页面修改' : '提案'}</span>
        <h3 className="min-w-0 text-[13.5px] font-semibold text-[var(--lg-text)] [overflow-wrap:anywhere]">{item.title}</h3>
        {status && (
          <span className="lg-chip" data-tone={status.tone}>
            {status.label}
          </span>
        )}
      </div>
      <p className="text-[11.5px] text-[var(--lg-text-3)] [overflow-wrap:anywhere]">
        {item.kind === 'page'
          ? `对比 v${item.fromVersion} → v${item.toVersion} · 当前 v${item.currentVersion}`
          : `${item.path} · ${item.authorName} 提交 · ${fromLabel}${item.currentVersion === null ? '' : ` · 页面当前 v${item.currentVersion}`}`}
      </p>
      {item.kind === 'page' && item.deleted && (
        <p className="text-[12px] text-[var(--lg-red)]">该页面已删除，下面是建包时的内容。</p>
      )}
      {item.kind === 'page' && !item.deleted && item.changedSince && (
        <p className="text-[12px] text-[var(--lg-amber)]">
          建包后页面又保存过（当前 v{item.currentVersion}），新改动不在下面的对比里。
        </p>
      )}
      {item.kind === 'proposal' &&
        item.status === 'pending' &&
        item.baseVersion !== null &&
        item.currentVersion !== null &&
        item.currentVersion !== item.baseVersion && (
          <p className="text-[12px] text-[var(--lg-amber)]">
            提案基于 v{item.baseVersion}，页面已是 v{item.currentVersion}，审批时会判为过期。
          </p>
        )}
      {item.omitted && (
        <p className="text-[12px] text-[var(--lg-amber)]">
          内容过大，评审页没有载入这一项的差异。请{item.kind === 'page' ? '打开页面查看修订历史' : '到提案审批页查看'}。
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {!item.omitted && (
          <button type="button" className="lg-btn" aria-expanded={open} onClick={() => setOpen((current) => !current)}>
            {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            <span>{open ? '收起差异' : '查看差异'}</span>
          </button>
        )}
        {item.kind === 'page' && item.url && (
          <Link href={item.url} className="lg-btn">
            打开页面与评论
          </Link>
        )}
        {item.kind === 'proposal' && (
          <Link href={`/proposals?space=${encodeURIComponent(spaceSlug)}`} className="lg-btn">
            去提案审批页
          </Link>
        )}
      </div>
      {open && !item.omitted && (
        <div className="flex max-h-[60vh] min-w-0 flex-col overflow-hidden rounded-[10px] border border-[var(--lg-border)]">
          <DiffViewer original={item.fromContent} proposed={item.toContent} originalLabel={fromLabel} proposedLabel={toLabel} />
        </div>
      )}
    </li>
  );
}

function BundleView({ id }: { id: string }) {
  const userId = useSessionState()?.user?.id;
  const [detail, setDetail] = useState<BundleDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [adding, setAdding] = useState('');
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setError(null);
    fetchBundle(id)
      .then(setDetail)
      .catch((err) => setError(collabErrorMessage(err)));
  }, [id]);
  useEffect(load, [load]);

  // Starts from the saved opinion, so deciding again keeps it unless it is edited.
  const savedNote = detail?.reviewers.find((reviewer) => reviewer.userId === userId)?.note ?? '';
  useEffect(() => setNote(savedNote), [savedNote]);

  async function run(action: () => Promise<BundleDetail>, success: string) {
    setBusy(true);
    try {
      setDetail(await action());
      toast.success(success);
      return true;
    } catch (err) {
      toast.error('操作失败', { description: collabErrorMessage(err) });
      return false;
    } finally {
      setBusy(false);
      setRemoving(null);
    }
  }

  if (error) {
    return (
      <>
        <BackLink />
        <Failure message={error} onRetry={load} />
      </>
    );
  }
  if (!detail) return <div className={`${CARD} text-[13px] text-[var(--lg-text-3)]`}>正在加载评审…</div>;

  const isOpen = detail.status === 'open';
  const mine = detail.reviewers.find((reviewer) => reviewer.userId === userId);
  const candidates = detail.people.filter(
    (person) => person.id !== userId && !detail.reviewers.some((reviewer) => reviewer.userId === person.id),
  );

  function decide(decision: ReviewDecision) {
    return run(
      () => decideBundle(id, decision, note.trim()),
      decision === 'approved' ? '已记录：通过' : '已记录：要求修改',
    );
  }

  return (
    <>
      <BackLink />
      <section className={`${CARD} flex flex-col gap-2.5`}>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="min-w-0 text-[17px] font-semibold text-[var(--lg-text)] [overflow-wrap:anywhere]">{detail.title}</h2>
          <BundleStatusChip status={detail.status} />
          {detail.canManage && (
            <button
              type="button"
              className="lg-btn ms-auto"
              disabled={busy}
              onClick={() =>
                void run(() => updateBundle(id, { status: isOpen ? 'closed' : 'open' }), isOpen ? '评审已关闭' : '评审已重开')
              }
            >
              {isOpen ? <Check className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" />}
              <span>{isOpen ? '关闭评审' : '重开评审'}</span>
            </button>
          )}
        </div>
        <p className="text-[11.5px] text-[var(--lg-text-3)]">
          {detail.spaceSlug} · {detail.createdByName} 发起于 {formatTime(detail.createdAt)}
        </p>
        {detail.note && (
          <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-[var(--lg-text-2)] [overflow-wrap:anywhere]">{detail.note}</p>
        )}
        <Notice>{MERGE_NOTICE}</Notice>
      </section>

      <section className={`${CARD} flex flex-col gap-2`}>
        <h3 className="text-[13.5px] font-semibold text-[var(--lg-text)]">审阅人</h3>
        {detail.reviewers.length === 0 ? (
          <p className="text-[12.5px] text-[var(--lg-text-3)]">还没有审阅人</p>
        ) : (
          <ul className="flex flex-col divide-y divide-[var(--lg-hairline)]">
            {detail.reviewers.map((reviewer) => (
              <li key={reviewer.userId} className="flex flex-wrap items-center gap-2 py-2">
                <span className="text-[13px] font-medium text-[var(--lg-text)]">{reviewer.name}</span>
                <span className="lg-chip" data-tone={REVIEWER_STATUS[reviewer.status].tone}>
                  {REVIEWER_STATUS[reviewer.status].label}
                </span>
                {reviewer.decidedAt && <time className="text-[11px] text-[var(--lg-text-3)]">{formatTime(reviewer.decidedAt)}</time>}
                {detail.canManage && isOpen && (
                  <span className="ms-auto flex gap-1.5">
                    {reviewer.status !== 'pending' && (
                      <button
                        type="button"
                        className="lg-btn"
                        disabled={busy}
                        onClick={() => void run(() => updateBundle(id, { addReviewerIds: [reviewer.userId] }), '已重新请求审阅')}
                      >
                        重新请求
                      </button>
                    )}
                    <button
                      type="button"
                      className="lg-btn-destructive !h-[34px]"
                      data-confirming={removing === reviewer.userId}
                      disabled={busy}
                      onClick={() => {
                        if (removing !== reviewer.userId) return setRemoving(reviewer.userId);
                        void run(() => updateBundle(id, { removeReviewerIds: [reviewer.userId] }), '已移除审阅人');
                      }}
                    >
                      {removing === reviewer.userId ? '确认移除' : '移除'}
                    </button>
                  </span>
                )}
                {reviewer.note && (
                  <p className="w-full whitespace-pre-wrap text-[12.5px] leading-relaxed text-[var(--lg-text-2)] [overflow-wrap:anywhere]">
                    {reviewer.note}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
        {detail.canManage && isOpen && candidates.length > 0 && (
          <div className="flex flex-wrap gap-2">
            <select aria-label="选择要添加的审阅人" className="lg-input !w-auto min-w-0 flex-1 max-sm:!text-[16px]" value={adding} onChange={(event) => setAdding(event.target.value)}>
              <option value="">添加审阅人…</option>
              {candidates.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="lg-btn"
              disabled={busy || !adding}
              onClick={async () => {
                if (await run(() => updateBundle(id, { addReviewerIds: [adding] }), '已添加审阅人')) setAdding('');
              }}
            >
              添加
            </button>
          </div>
        )}
      </section>

      {mine && isOpen && (
        <section className={`${CARD} flex flex-col gap-2.5`}>
          <h3 className="text-[13.5px] font-semibold text-[var(--lg-text)]">
            我的结论：{REVIEWER_STATUS[mine.status].label}
          </h3>
          <textarea
            aria-label="审阅意见"
            className="lg-input min-h-[72px] resize-y max-sm:!text-[16px]"
            placeholder="审阅意见（可选）"
            maxLength={REVIEW_NOTE_MAX}
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" className="lg-btn" disabled={busy} onClick={() => void decide('changes_requested')}>
              要求修改
            </button>
            <PrimaryActionButton loading={busy} onClick={() => void decide('approved')}>
              通过
            </PrimaryActionButton>
          </div>
        </section>
      )}

      <ul className="flex min-w-0 flex-col gap-3">
        {detail.items.map((item, index) => (
          <ItemCard key={item.id} item={item} spaceSlug={detail.spaceSlug} initiallyOpen={index === 0} />
        ))}
      </ul>
    </>
  );
}

export function ReviewsView({ bundleId, creating, initialSpace }: { bundleId?: string; creating: boolean; initialSpace?: string }) {
  return (
    <div className="mx-auto flex w-full min-w-0 max-w-[960px] flex-col gap-3.5 px-3 pb-10 sm:px-7">
      {bundleId ? <BundleView key={bundleId} id={bundleId} /> : creating ? <CreateBundle initialSpace={initialSpace} /> : <BundleList />}
    </div>
  );
}
