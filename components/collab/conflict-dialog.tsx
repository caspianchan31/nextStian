'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { writeBlocker, type ConflictReport, type ConflictRevision, type WriteBlocker } from '@/lib/collab/types';
import { api, copyText, formatTime } from '@/lib/client/api';
import { DiffViewer } from '../diff-viewer';
import { ModalDialog } from '../ui/modal-dialog';

export type ConflictOperation = 'save' | 'restore' | 'rename' | 'link' | 'move' | 'delete' | 'proposal';

const TITLES: Record<ConflictOperation, string> = {
  save: '这次保存没有生效',
  restore: '版本回滚没有生效',
  rename: '重命名没有生效',
  link: '链接没有修改',
  move: '页面没有移动',
  delete: '页面没有删除',
  proposal: '提案没有合并',
};

const ACTION_LABELS: Record<string, string> = {
  baseline: '纳入版本管理',
  import: '导入页面',
  create: '新建页面',
  patch_section: '修改章节',
  replace: '整篇保存',
  update_frontmatter: '修改标题或属性',
  move: '移动或修改链接',
  restore: '版本回滚',
  delete: '删除页面',
};

const actionLabel = (action: string) => ACTION_LABELS[action] ?? '修改';

const actorLabel = (revision: ConflictRevision) =>
  revision.actorType === 'api_key' ? `AI Agent「${revision.actorName}」` : revision.actorName;

function whatHappened(report: ConflictReport, blocker: WriteBlocker): string {
  const [latest] = report.revisions;
  if (blocker === 'permission') return '你没有权限做这个操作。页面本身没有变化，重试不会成功。';
  if (blocker === 'path') return '这个页面的路径已经变了，按原来的路径写入不会成功。';
  if (report.state === 'deleted') {
    return latest ? `${actorLabel(latest)} 于 ${formatTime(latest.createdAt)} 删除了这个页面。` : '这个页面已经被删除。';
  }
  if (report.state === 'unchanged') {
    return '这个页面本身没有变化。可能是两个写入同时到达，或者目标位置刚刚变了。';
  }
  if (!latest) return `页面现在是 v${report.currentVersion}，而你基于的是 v${report.baseVersion}。`;
  return `${actorLabel(latest)} 于 ${formatTime(latest.createdAt)} 通过“${actionLabel(latest.action)}”把页面改到了 v${report.currentVersion}，而你基于的是 v${report.baseVersion}。`;
}

function nextStep(operation: ConflictOperation, state: ConflictReport['state'], blocker: WriteBlocker): string {
  if (blocker === 'permission') {
    return operation === 'save'
      ? '先复制你的草稿，再联系页面管理员开通编辑权限。'
      : '请联系页面管理员，确认你对这个页面和目标位置都有权限。';
  }
  if (blocker === 'path') {
    return operation === 'save' ? '先复制你的草稿，再载入最新版继续编辑。' : '刷新目录后再操作。';
  }
  if (operation === 'proposal') {
    return state === 'deleted'
      ? '请驳回这个提案。页面恢复后，让提交者重新提交。'
      : '直接合并会覆盖别人的修改，所以已被阻止。请驳回这个提案，让提交者基于最新版本重新提交。';
  }
  if (operation === 'save') {
    if (state === 'deleted') {
      return '先复制你的草稿，再到编辑器右侧的“已删除页面”里点“恢复”（没有恢复权限请联系页面管理员），恢复后把草稿贴回去保存。';
    }
    if (state === 'unchanged') return '返回编辑后再保存一次即可。';
    return '先对比最新版和你的草稿，复制要保留的内容，再载入最新版继续编辑。';
  }
  if (operation === 'restore') {
    if (state === 'deleted') return '如需找回页面，请到编辑器右侧的“已删除页面”里点“恢复”。';
    if (state === 'unchanged') return '关闭后再回滚一次即可。';
    return '先确认这些新修改是否也要回滚。需要的话，载入最新版后重新操作。';
  }
  if (state === 'deleted') return '页面已经不在了，刷新目录即可。';
  if (state === 'unchanged') return '刷新后再试一次。';
  return '刷新后看一下这些修改，再决定是否重新操作。';
}

const BUTTON = 'lg-btn !h-10 justify-center sm:!h-9';

/** Explains a refused write: who changed the page, what is still safe, and what to do next. */
export function ConflictDialog({
  documentId,
  baseVersion,
  operation,
  draft,
  refusedAsMissing = false,
  onLoadLatest,
  onRefresh,
  onClose,
}: {
  documentId: string;
  baseVersion: number;
  operation: ConflictOperation;
  /** The reader's unsaved source, when there is any. */
  draft?: string;
  /** The write was answered `not_found`, which is also how a missing permission is answered. */
  refusedAsMissing?: boolean;
  /** Discards the draft and opens the latest version at `path`. */
  onLoadLatest?: (path: string) => void;
  onRefresh?: () => void;
  onClose: () => void;
}) {
  /** `undefined` while loading, `null` when the page can no longer be read. */
  const [report, setReport] = useState<ConflictReport | null | undefined>(undefined);
  const [comparing, setComparing] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);

  useEffect(() => {
    let active = true;
    setReport(undefined);
    api<ConflictReport>(
      `/api/collab/conflict?documentId=${encodeURIComponent(documentId)}&baseVersion=${baseVersion}`,
    )
      .then((next) => {
        if (active) setReport(next);
      })
      .catch(() => {
        if (active) setReport(null);
      });
    return () => {
      active = false;
    };
  }, [documentId, baseVersion]);

  function copyDraft() {
    if (draft === undefined) return;
    void copyText(draft).then(
      () => toast.success('草稿已复制'),
      () => toast.error('复制失败', { description: '请关闭此窗口，在编辑框里全选后手动复制。' }),
    );
  }

  const blocker = report ? writeBlocker(report, refusedAsMissing) : null;

  const showDiff = comparing && draft !== undefined && Boolean(report);
  const canLoadLatest = Boolean(onLoadLatest && report && report.state !== 'deleted');

  return (
    <ModalDialog
      role="alertdialog"
      labelledBy="conflict-title"
      describedBy="conflict-body"
      className={showDiff ? 'max-w-[960px]' : 'max-w-[520px]'}
      view={showDiff ? 'diff' : report === undefined ? 'loading' : 'report'}
      onClose={onClose}
      onSubmit={onClose}
    >
      <h2 id="conflict-title" className="text-[17px] font-semibold text-[var(--lg-text)]">
        {TITLES[operation]}
      </h2>

      {showDiff && report ? (
        <div
          id="conflict-body"
          className="mt-3 flex h-[55dvh] min-h-[240px] min-w-0 flex-col overflow-hidden rounded-[10px] border border-[var(--lg-border)]"
        >
          <DiffViewer
            original={report.currentContent}
            proposed={draft ?? ''}
            originalLabel={`最新版 v${report.currentVersion}`}
            proposedLabel={`我的草稿（基于 v${report.baseVersion}）`}
          />
        </div>
      ) : (
        <div id="conflict-body" className="mt-3 flex flex-col gap-3 text-[13px] leading-relaxed text-[var(--lg-text-2)]">
          {report === undefined ? (
            <p>正在查看是谁改了这个页面…</p>
          ) : report === null ? (
            <p>无法读取页面的最新状态，它可能已被删除，或你的访问权限有变化。请先复制需要保留的内容，再刷新确认。</p>
          ) : (
            <>
              <p className="break-words text-[var(--lg-text)]">{whatHappened(report, blocker)}</p>
              {report.moved && <p className="break-all">页面现在的路径是 {report.path}。</p>}
              {report.revisions.length > 0 && (
                <ol className="flex max-h-40 flex-col divide-y divide-[var(--lg-hairline)] overflow-y-auto rounded-[10px] bg-[var(--lg-surface-subtle)] px-3 text-[12px]">
                  {report.revisions.map((revision) => (
                    <li key={revision.version} className="shrink-0 break-words py-2">
                      <span className="lg-mono font-semibold text-[var(--lg-text)]">v{revision.version}</span>
                      {` · ${actorLabel(revision)} · ${actionLabel(revision.action)} · ${formatTime(revision.createdAt)}`}
                      {revision.summary && <span className="block text-[var(--lg-text-3)]">{revision.summary}</span>}
                    </li>
                  ))}
                </ol>
              )}
            </>
          )}
          {draft !== undefined && <p>你的修改没有保存，内容还在编辑框里。</p>}
          {report && (
            <p className="rounded-[10px] bg-[var(--lg-accent-soft)] px-3 py-2.5 text-[var(--lg-text)]">
              下一步：{nextStep(operation, report.state, blocker)}
            </p>
          )}
        </div>
      )}

      <div className="mt-5 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:justify-end">
        {showDiff ? (
          <button type="button" className={BUTTON} onClick={() => setComparing(false)} data-autofocus>
            返回说明
          </button>
        ) : (
          <button
            type="button"
            className={BUTTON}
            onClick={onClose}
            data-autofocus={draft === undefined && !onRefresh ? true : undefined}
          >
            {draft !== undefined ? '返回编辑' : '关闭'}
          </button>
        )}
        {canLoadLatest && report && (
          <button
            type="button"
            className={`${BUTTON} ${draft !== undefined ? '!text-[var(--lg-red)]' : ''}`}
            onClick={() => {
              if (draft !== undefined && !confirmingDiscard) return setConfirmingDiscard(true);
              onLoadLatest?.(report.path);
            }}
            onBlur={() => setConfirmingDiscard(false)}
          >
            {draft === undefined ? '载入最新版' : confirmingDiscard ? '确认放弃草稿' : '放弃草稿，载入最新版'}
          </button>
        )}
        {!showDiff && draft !== undefined && report?.state === 'changed' && (
          <button type="button" className={BUTTON} onClick={() => setComparing(true)}>
            对比最新版与我的草稿
          </button>
        )}
        {draft !== undefined && (
          <button type="button" className={`${BUTTON} lg-btn-primary`} onClick={copyDraft} data-autofocus={showDiff ? undefined : true}>
            复制我的草稿
          </button>
        )}
        {onRefresh && (
          <button type="button" className={`${BUTTON} lg-btn-primary`} onClick={onRefresh} data-autofocus>
            刷新查看最新状态
          </button>
        )}
      </div>
    </ModalDialog>
  );
}
