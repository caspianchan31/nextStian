'use client';

import { useCallback, useEffect, useState } from 'react';
import { FileText, Loader2, RotateCcw, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, formatTime, loadErrorMessage } from '@/lib/client/api';
import {
  fetchTrash,
  fetchTrashItem,
  purgeTrashItem,
  restoreTrashItem,
  TRASH_STATUS_LABELS,
  trashRestoreHint,
  type TrashItem,
  type TrashListing,
} from '@/lib/client/trash';
import { EditorPreview, type RenderPreview } from './editor-preview';
import { ModalDialog } from './ui/modal-dialog';

/**
 * The space recycle bin: deleted pages the viewer may restore, with a preview of the content and
 * where it will come back. Space managers can also delete a page permanently.
 */
export function DeletedPagesPanel({ spaceSlug, renderPreview }: { spaceSlug: string; renderPreview: RenderPreview }) {
  const [listing, setListing] = useState<TrashListing | null>(null);
  const [hidden, setHidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    fetchTrash(spaceSlug).then(setListing, (err) => {
      if (err instanceof ApiError && err.status === 403) setHidden(true);
      else setError(loadErrorMessage(err));
    });
  }, [spaceSlug]);

  useEffect(() => load(), [load]);

  if (hidden) return null;
  const items = listing?.items ?? [];
  const opened = items.find((item) => item.docId === openId) ?? null;

  return (
    <section
      id="trash"
      className="scroll-mt-20 overflow-hidden rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] shadow-[var(--lg-shadow-xs)]"
    >
      <div className="flex items-center gap-2.5 border-b border-[var(--lg-hairline)] px-5 py-4">
        <Trash2 className="h-4 w-4 shrink-0 text-[var(--lg-text-2)]" />
        <div>
          <h2 className="text-[14px] font-semibold text-[var(--lg-text)]">回收站 · 已删除的页面</h2>
          <p className="mt-0.5 text-[12px] text-[var(--lg-text-3)]">
            删除的页面会一直留在这里，不会自动清理。恢复前可以先看内容和恢复位置
            {items.length > 0 ? ` · ${items.length} 个` : ''}
          </p>
        </div>
      </div>
      {error ? (
        <div className="flex items-center justify-center gap-2 px-5 py-6 text-[12px] text-[var(--lg-text-2)]">
          <span>{error}</span>
          <button type="button" className="lg-btn lg-btn-sm" onClick={load}>
            重试
          </button>
        </div>
      ) : !listing ? (
        <p className="px-5 py-6 text-center text-[12px] text-[var(--lg-text-3)]">正在加载…</p>
      ) : items.length === 0 ? (
        <p className="px-5 py-6 text-center text-[12px] text-[var(--lg-text-3)]">回收站是空的。</p>
      ) : (
        <ul className="divide-y divide-[var(--lg-hairline)]">
          {items.map((item) => {
            const label = TRASH_STATUS_LABELS[item.status];
            return (
              <li key={item.docId} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-5 py-3 text-[12.5px]">
                <div className="min-w-0 flex-1 basis-[220px]">
                  <p className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-medium text-[var(--lg-text)]" title={item.title}>
                      {item.title || item.path}
                    </span>
                    {label && <span className="lg-chip shrink-0 !text-[11px]">{label}</span>}
                  </p>
                  <p className="lg-mono mt-0.5 truncate text-[11.5px] text-[var(--lg-text-2)]" title={item.path}>
                    {item.path}
                  </p>
                  <p className="mt-0.5 text-[11.5px] text-[var(--lg-text-3)]">
                    {item.deletedBy.name} 删除于 {formatTime(item.deletedAt)}
                  </p>
                </div>
                <button type="button" className="lg-btn lg-btn-sm shrink-0" onClick={() => setOpenId(item.docId)}>
                  <FileText className="h-3 w-3" />
                  预览与恢复
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {opened && listing && (
        <TrashItemDialog
          key={opened.docId}
          spaceSlug={spaceSlug}
          item={opened}
          parentInTrash={opened.parent?.deleted ? items.some((item) => item.docId === opened.parent?.docId) : false}
          canPurge={listing.canPurge}
          renderPreview={renderPreview}
          onOpenParent={() => setOpenId(opened.parent?.docId ?? null)}
          onClose={() => setOpenId(null)}
          onDone={() => {
            setOpenId(null);
            load();
          }}
        />
      )}
    </section>
  );
}

function TrashItemDialog({
  spaceSlug,
  item,
  parentInTrash,
  canPurge,
  renderPreview,
  onOpenParent,
  onClose,
  onDone,
}: {
  spaceSlug: string;
  item: TrashItem;
  parentInTrash: boolean;
  canPurge: boolean;
  renderPreview: RenderPreview;
  onOpenParent: () => void;
  onClose: () => void;
  onDone: () => void;
}) {
  const [content, setContent] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmingPurge, setConfirmingPurge] = useState(false);
  const [busy, setBusy] = useState(false);
  const restorable = item.status === 'restorable';

  const load = useCallback(() => {
    setLoadError(null);
    fetchTrashItem(spaceSlug, item.docId).then(
      (result) => setContent(result.content),
      (err) => setLoadError(loadErrorMessage(err)),
    );
  }, [spaceSlug, item.docId]);

  useEffect(() => load(), [load]);

  async function restore() {
    setBusy(true);
    try {
      const result = await restoreTrashItem(spaceSlug, item.docId);
      toast.success('页面已恢复', {
        description: result.path,
        action: { label: '打开', onClick: () => window.location.assign(result.url) },
      });
      onDone();
    } catch (err) {
      toast.error('恢复失败', { description: loadErrorMessage(err) });
      setBusy(false);
    }
  }

  async function purge() {
    setBusy(true);
    try {
      await purgeTrashItem(spaceSlug, item);
      toast.success('已彻底删除', { description: item.path });
      onDone();
    } catch (err) {
      toast.error('彻底删除失败', { description: loadErrorMessage(err) });
      setBusy(false);
    }
  }

  return (
    <ModalDialog
      role={confirmingPurge ? 'alertdialog' : 'dialog'}
      labelledBy="trash-item-title"
      describedBy="trash-item-target"
      className="max-w-[720px]"
      view={confirmingPurge ? 'purge' : 'preview'}
      busy={busy}
      onClose={onClose}
      onSubmit={() => {
        if (confirmingPurge) void purge();
        else if (restorable) void restore();
      }}
    >
      <h2 id="trash-item-title" className="break-words text-[15px] font-semibold text-[var(--lg-text)]">
        {confirmingPurge ? `彻底删除“${item.title || item.path}”？` : item.title || item.path}
      </h2>
      {confirmingPurge ? (
        <p id="trash-item-target" className="mt-2 text-[12.5px] leading-relaxed text-[var(--lg-red)]">
          彻底删除后无法恢复。{item.path} 的全部修订历史、评论和搜索记录会一起删除，页面里的图片会留在空间里。还有子页面的页面要先处理子页面。
        </p>
      ) : (
        <>
          <p className="mt-1 text-[11.5px] text-[var(--lg-text-3)]">
            {item.deletedBy.name} 删除于 {formatTime(item.deletedAt)} · 删除前是 v{item.version - 1}
          </p>
          <p
            id="trash-item-target"
            className={`mt-3 rounded-[10px] border px-3 py-2 text-[12.5px] leading-relaxed ${
              restorable
                ? 'border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text-2)]'
                : 'border-[var(--lg-red)]/40 text-[var(--lg-text)]'
            }`}
          >
            {trashRestoreHint(item)}
            {item.status === 'parent_deleted' && parentInTrash && (
              <button type="button" className="ml-1 underline underline-offset-4" onClick={onOpenParent}>
                查看父页面
              </button>
            )}
          </p>
          <div className="mt-3 max-h-[min(50dvh,420px)] overflow-y-auto rounded-[12px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-4 py-3">
            {content !== null ? (
              <EditorPreview
                space={spaceSlug}
                format={item.path.endsWith('.md') ? 'md' : 'mdx'}
                content={content}
                render={renderPreview}
              />
            ) : loadError ? (
              <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--lg-text-2)]">
                <span>{loadError}</span>
                <button type="button" className="lg-btn lg-btn-sm" onClick={load}>
                  重试
                </button>
              </div>
            ) : (
              <p className="flex items-center gap-2 text-[12.5px] text-[var(--lg-text-3)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                正在读取删除前的内容…
              </p>
            )}
          </div>
        </>
      )}
      <div className="mt-5 flex flex-wrap items-center justify-end gap-2.5">
        {confirmingPurge ? (
          <>
            <button type="button" className="lg-btn" onClick={() => setConfirmingPurge(false)} disabled={busy} data-autofocus>
              返回
            </button>
            <button type="submit" className="lg-btn-destructive" disabled={busy}>
              {busy ? '删除中…' : '确认彻底删除'}
            </button>
          </>
        ) : (
          <>
            {canPurge && (
              <button
                type="button"
                className="lg-btn mr-auto text-[var(--lg-red)]"
                onClick={() => setConfirmingPurge(true)}
                disabled={busy}
              >
                <Trash2 className="h-3.5 w-3.5" />
                彻底删除
              </button>
            )}
            <button type="button" className="lg-btn" onClick={onClose} disabled={busy} data-autofocus={!restorable || undefined}>
              关闭
            </button>
            <button type="submit" className="lg-btn lg-btn-primary" disabled={busy || !restorable}>
              <RotateCcw className="h-3.5 w-3.5" />
              {busy ? '恢复中…' : '恢复'}
            </button>
          </>
        )}
      </div>
    </ModalDialog>
  );
}
