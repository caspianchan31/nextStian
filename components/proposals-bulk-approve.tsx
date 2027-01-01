'use client';

import { useEffect, useRef, useState } from 'react';
import { approveProposal, fetchProposals, formatRelativeTime, type ProposalSummary } from '@/lib/client/proposals';
import {
  orderForBulkApproval,
  runBulkApproval,
  supersededProposalIds,
  type BulkApprovalResult,
} from '@/lib/client/proposals-bulk';
import { useUnsavedGuard } from '@/lib/client/unsaved-guard';
import { ModalDialog } from './ui/modal-dialog';

type BulkState =
  | { phase: 'loading' }
  | { phase: 'error'; message: string }
  | { phase: 'confirm'; items: ProposalSummary[] }
  | { phase: 'running'; items: ProposalSummary[]; done: number }
  | { phase: 'done'; result: BulkApprovalResult };

const BUTTON = 'lg-btn !h-10 justify-center sm:!h-9';

export function BulkApprove({
  spaceSlug,
  pendingCount,
  disabled,
  onFinished,
}: {
  spaceSlug: string;
  /** Zero hides the button, which is also how a reader without review rights is handled. */
  pendingCount: number;
  disabled: boolean;
  onFinished: () => void;
}) {
  const [state, setState] = useState<BulkState | null>(null);
  const request = useRef(0);
  const running = useRef(false);
  const mounted = useRef(true);
  const finished = useRef(onFinished);
  finished.current = onFinished;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useUnsavedGuard(state?.phase === 'running', '正在批量批准，离开页面会中断后面的审批。确定离开吗？');

  async function open() {
    const current = ++request.current;
    setState({ phase: 'loading' });
    try {
      const { proposals } = await fetchProposals({ space: spaceSlug, status: 'pending' });
      if (current === request.current) setState({ phase: 'confirm', items: orderForBulkApproval(proposals) });
    } catch (error) {
      if (current === request.current) {
        setState({ phase: 'error', message: (error as Error).message || '加载待审提案失败' });
      }
    }
  }

  function close() {
    request.current++;
    setState(null);
  }

  async function approveAll(items: ProposalSummary[]) {
    if (running.current) return;
    running.current = true;
    setState({ phase: 'running', items, done: 0 });
    const result = await runBulkApproval(
      items,
      (id) => (mounted.current ? approveProposal(id) : Promise.reject(new Error('页面已离开'))),
      (done) => setState({ phase: 'running', items, done }),
    );
    running.current = false;
    if (!mounted.current) return;
    setState({ phase: 'done', result });
    finished.current();
  }

  const items = state?.phase === 'confirm' || state?.phase === 'running' ? state.items : [];
  const superseded = supersededProposalIds(items);

  return (
    <>
      {pendingCount > 0 && (
        <button
          type="button"
          className="lg-btn lg-btn-sm !h-8 shrink-0 whitespace-nowrap"
          disabled={disabled || state !== null}
          onClick={() => void open()}
        >
          全部批准（{pendingCount}）
        </button>
      )}

      {state && (
        <ModalDialog
          role="alertdialog"
          labelledBy="bulk-approve-title"
          describedBy="bulk-approve-body"
          className="max-w-[560px]"
          view={state.phase}
          busy={state.phase === 'running'}
          onClose={close}
          onSubmit={() => {
            if (state.phase === 'confirm' && state.items.length > 0) void approveAll(state.items);
            else if (state.phase === 'done') close();
          }}
        >
          <h2 id="bulk-approve-title" className="text-[17px] font-semibold text-[var(--lg-text)]">
            {state.phase === 'done' ? '批量批准结果' : '全部批准'}
          </h2>

          <div id="bulk-approve-body" className="mt-3 flex flex-col gap-3 text-[13px] leading-relaxed text-[var(--lg-text-2)]">
            {state.phase === 'loading' && <p>正在读取待审提案…</p>}
            {state.phase === 'error' && <p className="break-words text-[var(--lg-red)]">{state.message}</p>}

            {(state.phase === 'confirm' || state.phase === 'running') && (
              <>
                <p>
                  {items.length > 0
                    ? `将逐条批准 ${items[0].spaceSlug} 空间的以下 ${items.length} 条待审提案，内容直接写入线上页面。页面在提交后被改过的提案会变为已过期，不覆盖现有内容；只改某一节的提案，如果那一节没被改过，会套到当前版本上合并。打开此窗口后新提交的提案不在其中。`
                    : `${spaceSlug} 空间现在没有待审提案了，请刷新队列。`}
                </p>
                {items.length > 0 && (
                  <ul
                    tabIndex={0}
                    aria-label="将要批准的提案"
                    className="flex max-h-[45dvh] flex-col divide-y divide-[var(--lg-hairline)] overflow-y-auto rounded-[10px] bg-[var(--lg-surface-subtle)] px-3"
                  >
                    {items.map((item) => (
                      <li key={item.id} className="shrink-0 py-2.5 [overflow-wrap:anywhere]">
                        <div className="font-semibold text-[var(--lg-text)]">
                          {item.action === 'create' ? '新建' : '修改'} · {item.title || item.path}
                        </div>
                        <div className="lg-mono text-[11.5px] text-[var(--lg-text-3)]">{item.path}</div>
                        <div className="text-[12px]">
                          {item.authorName} · {formatRelativeTime(item.createdAt)}
                        </div>
                        <div className="text-[12px]">{item.summary || '（无摘要）'}</div>
                        {superseded.has(item.id) && (
                          <div className="text-[12px] text-[var(--lg-amber)]">
                            同一页面有更新的提案改了同一处，这条预计变为已过期
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}

            {state.phase === 'running' && (
              <div role="status">
                <progress className="w-full" max={state.items.length} value={state.done} />
                <p>
                  已处理 {state.done} / {state.items.length}，请不要关闭页面。
                </p>
              </div>
            )}

            {state.phase === 'done' && (
              <>
                <p role="status" className="font-semibold text-[var(--lg-text)]">
                  批准 {state.result.approved.length} 条 · 过期 {state.result.stale.length} 条 · 失败{' '}
                  {state.result.failed.length} 条
                </p>
                {state.result.stale.length > 0 && <p>过期的提案没有写入页面，可在队列里查看后驳回清理。</p>}
                {state.result.failed.length > 0 && (
                  <ul
                    tabIndex={0}
                    aria-label="失败的提案"
                    className="flex max-h-[45dvh] flex-col divide-y divide-[var(--lg-hairline)] overflow-y-auto rounded-[10px] bg-[var(--lg-surface-subtle)] px-3"
                  >
                    {state.result.failed.map(({ proposal, reason }) => (
                      <li key={proposal.id} className="shrink-0 py-2.5 [overflow-wrap:anywhere]">
                        <div className="font-semibold text-[var(--lg-text)]">{proposal.title || proposal.path}</div>
                        <div className="lg-mono text-[11.5px] text-[var(--lg-text-3)]">{proposal.path}</div>
                        <div className="text-[12px] text-[var(--lg-red)]">{reason}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>

          <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:justify-end">
            {state.phase === 'done' ? (
              <button type="submit" className={`${BUTTON} lg-btn-primary`}>
                完成
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className={BUTTON}
                  onClick={close}
                  disabled={state.phase === 'running'}
                  data-autofocus
                >
                  取消
                </button>
                {items.length > 0 && (
                  <button type="submit" className={`${BUTTON} lg-btn-primary`} disabled={state.phase === 'running'}>
                    {state.phase === 'running' ? '批准中…' : `确认批准（${items.length}）`}
                  </button>
                )}
              </>
            )}
          </div>
        </ModalDialog>
      )}
    </>
  );
}
