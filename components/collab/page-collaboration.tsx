'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Check, ChevronDown, ChevronRight, ClipboardCheck, MessageSquare, RotateCcw } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, formatTime } from '@/lib/client/api';
import {
  collabErrorMessage,
  createBundle,
  deleteComment,
  fetchBundles,
  fetchPageComments,
  setThreadStatus,
} from '@/lib/client/collab';
import { useSessionState } from '@/lib/client/session';
import {
  BUNDLE_TITLE_MAX,
  REVIEW_NOTE_MAX,
  REVIEWER_MAX,
  type BundleSummary,
  type CommentItem,
  type CommentThread,
  type PageComments,
  type Person,
} from '@/lib/collab/types';
import { PrimaryActionButton } from '../ui/liquid-primitives';
import { ModalDialog } from '../ui/modal-dialog';
import { CommentComposer } from './comment-composer';
import { BundleStatusChip, PeoplePicker, ReviewerChips, useRequestId } from './shared';

function CommentBody({ comment }: { comment: CommentItem }) {
  const names = comment.mentions.map((person) => `@${person.name}`).sort((left, right) => right.length - left.length);
  let parts: ReactNode[] = [comment.body];
  names.forEach((name, nameIndex) => {
    parts = parts.flatMap((part, partIndex): ReactNode[] => {
      if (typeof part !== 'string') return [part];
      return part.split(name).flatMap((text, index) =>
        index === 0
          ? [text]
          : [
              <span key={`${nameIndex}-${partIndex}-${index}`} className="rounded bg-[var(--lg-accent-soft)] px-1 font-medium">
                {name}
              </span>,
              text,
            ],
      );
    });
  });
  return <p className="mt-1 whitespace-pre-wrap text-[13px] leading-relaxed text-[var(--lg-text)] [overflow-wrap:anywhere]">{parts}</p>;
}

function ThreadCard({
  thread,
  data,
  people,
  highlighted,
  onChanged,
}: {
  thread: CommentThread;
  data: PageComments;
  people: Person[];
  highlighted: boolean;
  onChanged: () => Promise<void>;
}) {
  const [replying, setReplying] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<unknown>, success: string) {
    setBusy(true);
    try {
      await action();
      toast.success(success);
      await onChanged();
    } catch (error) {
      toast.error('操作失败', { description: collabErrorMessage(error) });
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  }

  return (
    <li
      id={`thread-${thread.id}`}
      className={`scroll-mt-32 rounded-[12px] border bg-[var(--lg-sheet)] p-3 sm:p-4 ${
        highlighted ? 'border-[var(--lg-ink)] ring-2 ring-[var(--lg-focus-ring)]' : 'border-[var(--lg-border)]'
      }`}
    >
      <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--lg-text-3)]">
        <span className="lg-chip lg-mono">基于 v{thread.pageVersion}</span>
        {thread.pageVersion < data.pageVersion && <span>页面之后有更新</span>}
        {thread.status === 'resolved' && (
          <span className="lg-chip" data-tone="green">
            已解决
          </span>
        )}
        {thread.resolvedByName && thread.resolvedAt && (
          <span>
            {thread.resolvedByName} · {formatTime(thread.resolvedAt)}
          </span>
        )}
      </div>
      <ul className="mt-2 flex flex-col divide-y divide-[var(--lg-hairline)]">
        {thread.comments.map((comment) => (
          <li key={comment.id} className="py-2.5 first:pt-0.5">
            <div className="flex flex-wrap items-center gap-x-2 text-[12px]">
              <span className="font-semibold text-[var(--lg-text)]">{comment.authorName}</span>
              <time className="text-[11px] text-[var(--lg-text-3)]">{formatTime(comment.createdAt)}</time>
              {comment.canDelete && !comment.deleted && (
                <button
                  type="button"
                  className="lg-btn-destructive ms-auto !h-9"
                  data-confirming={confirming === comment.id}
                  disabled={busy}
                  onClick={() => {
                    if (confirming !== comment.id) return setConfirming(comment.id);
                    void run(() => deleteComment(comment.id), '评论已删除');
                  }}
                  onBlur={() => setConfirming((current) => (current === comment.id ? null : current))}
                >
                  {confirming === comment.id ? '确认删除' : '删除'}
                </button>
              )}
            </div>
            {comment.deleted ? (
              <p className="mt-1 text-[12.5px] italic text-[var(--lg-text-3)]">此评论已删除</p>
            ) : (
              <CommentBody comment={comment} />
            )}
          </li>
        ))}
      </ul>
      {replying ? (
        <CommentComposer
          documentId={data.documentId}
          threadId={thread.id}
          people={people}
          placeholder="回复这条评审串，输入 @ 提及成员"
          submitLabel="回复"
          autoFocus
          onCancel={() => setReplying(false)}
          onPosted={async () => {
            setReplying(false);
            await onChanged();
          }}
        />
      ) : (
        <div className="flex flex-wrap gap-2">
          {data.canComment && (
            <button type="button" className="lg-btn" onClick={() => setReplying(true)}>
              回复
            </button>
          )}
          {thread.canResolve && (
            <button
              type="button"
              className="lg-btn"
              disabled={busy}
              onClick={() =>
                void run(
                  () => setThreadStatus(thread.id, thread.status === 'open' ? 'resolved' : 'open'),
                  thread.status === 'open' ? '已标记为解决' : '已重新打开',
                )
              }
            >
              {thread.status === 'open' ? (
                <Check className="h-3.5 w-3.5" strokeWidth={2} />
              ) : (
                <RotateCcw className="h-3.5 w-3.5" strokeWidth={2} />
              )}
              <span>{thread.status === 'open' ? '解决' : '重开'}</span>
            </button>
          )}
        </div>
      )}
    </li>
  );
}

function RequestReviewDialog({
  documentId,
  spaceSlug,
  pageTitle,
  pageVersion,
  people,
  onClose,
  onCreated,
}: {
  documentId: string;
  spaceSlug: string;
  pageTitle: string;
  pageVersion: number;
  people: Person[];
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [title, setTitle] = useState(`审阅：${pageTitle}`.slice(0, BUNDLE_TITLE_MAX));
  const [note, setNote] = useState('');
  const [fromVersion, setFromVersion] = useState(String(Math.max(1, pageVersion - 1)));
  const [reviewerIds, setReviewerIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestId = useRequestId();

  async function submit() {
    const from = Number(fromVersion);
    if (!title.trim()) return setError('请填写评审标题');
    if (!Number.isInteger(from) || from < 1 || from > pageVersion) return setError(`对比起点需在 1 到 ${pageVersion} 之间`);
    if (reviewerIds.length === 0) return setError('请至少选择一位审阅人');
    if (reviewerIds.length > REVIEWER_MAX) return setError(`审阅人最多 ${REVIEWER_MAX} 位`);
    setBusy(true);
    setError(null);
    try {
      const payload = {
        space: spaceSlug,
        title: title.trim(),
        note: note.trim(),
        pages: [{ documentId, fromVersion: from }],
        proposalIds: [],
        reviewerIds,
      };
      const { id } = await createBundle({ ...payload, requestId: requestId.for(payload) });
      requestId.done();
      onCreated(id);
    } catch (err) {
      setError(collabErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ModalDialog labelledBy="request-review-title" className="max-w-[460px]" busy={busy} onClose={onClose} onSubmit={() => void submit()}>
      <h2 id="request-review-title" className="text-[17px] font-semibold text-[var(--lg-text)]">
        请求审阅
      </h2>
      <div className="mt-4 flex flex-col gap-3.5 text-[12px] font-medium text-[var(--lg-text)]">
        <label className="flex flex-col gap-1.5">
          标题
          <input className="lg-input max-sm:!text-[16px]" value={title} maxLength={BUNDLE_TITLE_MAX} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <label className="flex flex-col gap-1.5">
          说明（可选）
          <textarea
            className="lg-input min-h-[68px] resize-y max-sm:!text-[16px]"
            value={note}
            maxLength={REVIEW_NOTE_MAX}
            placeholder="希望审阅人重点看什么"
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        <label className="flex flex-col gap-1.5">
          对比起点版本（当前 v{pageVersion}）
          <input
            type="number"
            inputMode="numeric"
            className="lg-input max-sm:!text-[16px]"
            min={1}
            max={pageVersion}
            value={fromVersion}
            onChange={(event) => setFromVersion(event.target.value)}
          />
        </label>
        <fieldset className="flex min-w-0 flex-col gap-1.5">
          <legend className="mb-1.5">审阅人</legend>
          <PeoplePicker people={people} selected={reviewerIds} onChange={setReviewerIds} empty="没有其他能查看此页面的成员" />
        </fieldset>
      </div>
      {error && <p className="mt-3 text-[12px] text-[var(--lg-red)]">{error}</p>}
      <div className="mt-5 flex justify-end gap-2.5">
        <button type="button" className="lg-btn" onClick={onClose} disabled={busy}>
          取消
        </button>
        <PrimaryActionButton type="submit" loading={busy}>
          发起评审
        </PrimaryActionButton>
      </div>
    </ModalDialog>
  );
}

/** Comments and review requests under a page. Renders nothing for people outside the space. */
export function PageCollaboration({
  documentId,
  spaceSlug,
  pageTitle,
  pageVersion,
  focusThreadId,
}: {
  documentId: string;
  spaceSlug: string;
  pageTitle: string;
  pageVersion: number;
  focusThreadId?: string;
}) {
  const router = useRouter();
  const userId = useSessionState()?.user?.id;
  const [data, setData] = useState<PageComments | null>(null);
  const [bundles, setBundles] = useState<BundleSummary[]>([]);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const scrolled = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [comments, reviews] = await Promise.all([
        fetchPageComments(documentId),
        fetchBundles({ documentId }).catch(() => ({ bundles: [] })),
      ]);
      setData(comments);
      setBundles(reviews.bundles);
      setError(null);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 401)) setHidden(true);
      else setError(collabErrorMessage(err));
    }
  }, [documentId]);

  useEffect(() => {
    void load();
  }, [load, pageVersion]);

  useEffect(() => {
    if (!data || !focusThreadId || scrolled.current === focusThreadId) return;
    const thread = data.threads.find((item) => item.id === focusThreadId);
    if (!thread) return;
    if (thread.status === 'resolved' && !showResolved) {
      setShowResolved(true);
      return;
    }
    scrolled.current = focusThreadId;
    document.getElementById(`thread-${focusThreadId}`)?.scrollIntoView({ block: 'center' });
  }, [data, focusThreadId, showResolved]);

  if (hidden) return null;

  if (!data) {
    return (
      <section aria-label="页面评论" className="not-prose mt-10 border-t border-[var(--lg-hairline)] pt-5 text-[12.5px] text-[var(--lg-text-3)]">
        {error ? (
          <span className="flex flex-wrap items-center gap-2">
            评论加载失败：{error}
            <button type="button" className="lg-btn" onClick={() => void load()}>
              重试
            </button>
          </span>
        ) : (
          '正在加载评论…'
        )}
      </section>
    );
  }

  const others = data.people.filter((person) => person.id !== userId);
  const open = data.threads.filter((thread) => thread.status === 'open');
  const resolved = data.threads.filter((thread) => thread.status === 'resolved');
  const card = (thread: CommentThread) => (
    <ThreadCard
      key={thread.id}
      thread={thread}
      data={data}
      people={others}
      highlighted={thread.id === focusThreadId}
      onChanged={load}
    />
  );

  return (
    <section aria-label="页面评论" className="not-prose mt-10 border-t border-[var(--lg-hairline)] pt-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-[15px] font-semibold text-[var(--lg-text)]">
          <MessageSquare className="h-4 w-4 text-[var(--lg-text-2)]" strokeWidth={1.9} />
          评论 <span className="text-[12px] font-normal text-[var(--lg-text-3)]">{open.length} 个未解决</span>
        </h2>
        {data.canRequestReview && (
          <button type="button" className="lg-btn" onClick={() => setRequesting(true)}>
            <ClipboardCheck className="h-3.5 w-3.5" strokeWidth={1.9} />
            <span>请求审阅</span>
          </button>
        )}
      </div>

      {bundles.length > 0 && (
        <ul aria-label="本页相关评审" className="mt-3 flex flex-col gap-1.5">
          {bundles.map((bundle) => (
            <li key={bundle.id}>
              <Link
                href={`/reviews?id=${encodeURIComponent(bundle.id)}`}
                className="flex min-h-11 flex-wrap items-center gap-2 rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3 py-2 text-[12.5px] text-[var(--lg-text)] hover:border-[var(--lg-border-strong)]"
              >
                <span className="min-w-0 truncate font-medium">{bundle.title}</span>
                <BundleStatusChip status={bundle.status} />
                {bundle.awaitingMe && (
                  <span className="lg-chip" data-tone="amber">
                    待我审阅
                  </span>
                )}
                <ReviewerChips reviewers={bundle.reviewers} />
              </Link>
            </li>
          ))}
        </ul>
      )}

      {error && <p className="mt-3 text-[12px] text-[var(--lg-red)]">刷新评论失败：{error}</p>}

      <ul className="mt-3 flex flex-col gap-3">{open.map(card)}</ul>

      {resolved.length > 0 && (
        <>
          <button
            type="button"
            aria-expanded={showResolved}
            onClick={() => setShowResolved((current) => !current)}
            className="mt-3 flex min-h-10 items-center gap-1 text-[12.5px] font-medium text-[var(--lg-text-2)] hover:text-[var(--lg-text)]"
          >
            {showResolved ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            已解决的评审串（{resolved.length}）
          </button>
          {showResolved && <ul className="flex flex-col gap-3">{resolved.map(card)}</ul>}
        </>
      )}

      <div className="mt-4">
        {data.canComment ? (
          <CommentComposer
            documentId={documentId}
            people={others}
            placeholder="写下对本页的评论，输入 @ 提及成员"
            submitLabel="发表评论"
            onPosted={load}
          />
        ) : (
          <p className="text-[12.5px] text-[var(--lg-text-3)]">你当前只能查看评论。</p>
        )}
      </div>

      {requesting && (
        <RequestReviewDialog
          documentId={documentId}
          spaceSlug={spaceSlug}
          pageTitle={pageTitle}
          pageVersion={data.pageVersion}
          people={others}
          onClose={() => setRequesting(false)}
          onCreated={(id) => {
            setRequesting(false);
            toast.success('已发起评审', {
              action: { label: '查看评审', onClick: () => router.push(`/reviews?id=${encodeURIComponent(id)}`) },
            });
            void load();
          }}
        />
      )}
    </section>
  );
}
