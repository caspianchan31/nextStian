'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  ASSET_TRASH_DAYS,
  fetchAssetReferences,
  type AssetItem,
  type AssetReferences,
} from '@/lib/client/assets';
import { ModalDialog } from './ui/modal-dialog';

export function AssetReferenceSummary({
  references,
  spaceSlug,
}: {
  references: AssetReferences;
  spaceSlug: string;
}) {
  const total = references.pages.length + references.hiddenCount;
  if (total === 0) {
    return <p className="text-[12.5px] text-[var(--lg-text-2)]">没有发现正在引用这张图片的页面。</p>;
  }
  return (
    <div className="flex flex-col gap-1.5 text-[12.5px]">
      <p className="font-semibold text-[var(--lg-text)]">有 {total} 个页面正在引用，删除后这些位置会显示裂图：</p>
      {references.pages.length > 0 && (
        <ul className="flex max-h-48 flex-col gap-1 overflow-y-auto rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3 py-2">
          {references.pages.map((page) => (
            <li key={page.url} className="break-words">
              <a className="underline underline-offset-4" href={page.url} target="_blank" rel="noreferrer">
                {page.title}
              </a>
              {page.spaceSlug !== spaceSlug && (
                <span className="text-[var(--lg-text-3)]">（空间 {page.spaceSlug}）</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {references.hiddenCount > 0 && (
        <p className="text-[var(--lg-text-2)]">
          {references.pages.length > 0 ? '另有 ' : ''}
          {references.hiddenCount} 个你无权查看的页面也在引用。
        </p>
      )}
    </div>
  );
}

export function AssetDeleteDialog({
  asset,
  spaceSlug,
  busy,
  onClose,
  onConfirm,
}: {
  asset: AssetItem;
  spaceSlug: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const [references, setReferences] = useState<AssetReferences | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    setFailed(false);
    fetchAssetReferences(spaceSlug, asset.id).then(setReferences, () => setFailed(true));
  }, [asset.id, spaceSlug]);

  useEffect(() => load(), [load]);

  return (
    <ModalDialog
      role="alertdialog"
      labelledBy="asset-delete-title"
      describedBy="asset-delete-warning"
      className="max-w-[440px]"
      busy={busy}
      onClose={onClose}
      onSubmit={() => {
        if (references) onConfirm();
      }}
    >
      <h2 id="asset-delete-title" className="break-all text-[15px] font-semibold text-[var(--lg-text)]">
        删除图片“{asset.filename}”？
      </h2>
      <p id="asset-delete-warning" className="mt-2 text-[12.5px] leading-relaxed text-[var(--lg-red)]">
        删除后 {ASSET_TRASH_DAYS} 天内，空间管理者可以在空间设置的“已删除的图片”里恢复，之后文件会被永久删除。
      </p>
      <div className="mt-3" aria-live="polite">
        {references ? (
          <AssetReferenceSummary references={references} spaceSlug={spaceSlug} />
        ) : failed ? (
          <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-[var(--lg-text-2)]">
            <span>没能检查引用情况，暂时不能删除。</span>
            <button type="button" className="lg-btn lg-btn-sm" onClick={load}>
              重试
            </button>
          </div>
        ) : (
          <p className="flex items-center gap-2 text-[12.5px] text-[var(--lg-text-3)]">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            正在检查哪些页面在引用…
          </p>
        )}
      </div>
      <div className="mt-5 flex justify-end gap-2.5">
        <button type="button" className="lg-btn" onClick={onClose} disabled={busy} data-autofocus>
          取消
        </button>
        <button type="submit" className="lg-btn-destructive" disabled={busy || !references}>
          {busy ? '删除中…' : '删除'}
        </button>
      </div>
    </ModalDialog>
  );
}
