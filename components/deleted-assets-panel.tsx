'use client';

import { useCallback, useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { formatTime, loadErrorMessage } from '@/lib/client/api';
import {
  ASSET_TRASH_DAYS,
  fetchDeletedAssets,
  formatAssetBytes,
  restoreAssetItem,
  type DeletedAssetItem,
} from '@/lib/client/assets';

/** Deleted images that can still be restored. Deleted images do not count toward the space total. */
export function DeletedAssetsPanel({ spaceSlug }: { spaceSlug: string }) {
  const [assets, setAssets] = useState<DeletedAssetItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const load = useCallback(() => {
    setError(null);
    fetchDeletedAssets(spaceSlug).then(setAssets, (err) => setError(loadErrorMessage(err)));
  }, [spaceSlug]);

  useEffect(() => load(), [load]);

  async function restore(asset: DeletedAssetItem) {
    setRestoringId(asset.id);
    try {
      await restoreAssetItem(spaceSlug, asset.id);
      setAssets((prev) => prev?.filter((item) => item.id !== asset.id) ?? null);
      toast.success('图片已恢复', { description: asset.filename });
    } catch (err) {
      toast.error('恢复失败', { description: loadErrorMessage(err) });
    } finally {
      setRestoringId(null);
    }
  }

  const totalBytes = assets?.reduce((sum, item) => sum + item.sizeBytes, 0) ?? 0;

  return (
    <section className="overflow-hidden rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] shadow-[var(--lg-shadow-xs)]">
      <div className="flex items-center gap-2.5 border-b border-[var(--lg-hairline)] px-5 py-4">
        <Trash2 className="h-4 w-4 shrink-0 text-[var(--lg-text-2)]" />
        <div>
          <h2 className="text-[14px] font-semibold text-[var(--lg-text)]">已删除的图片</h2>
          <p className="mt-0.5 text-[12px] text-[var(--lg-text-3)]">
            删除后保留 {ASSET_TRASH_DAYS} 天，期间可以恢复，不计入空间的图片总量
            {assets && assets.length > 0 ? ` · ${assets.length} 个，${formatAssetBytes(totalBytes)}` : ''}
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
      ) : !assets ? (
        <p className="px-5 py-6 text-center text-[12px] text-[var(--lg-text-3)]">正在加载…</p>
      ) : assets.length === 0 ? (
        <p className="px-5 py-6 text-center text-[12px] text-[var(--lg-text-3)]">没有可以恢复的图片。</p>
      ) : (
        <ul className="divide-y divide-[var(--lg-hairline)]">
          {assets.map((asset) => (
            <li key={asset.id} className="flex items-center justify-between gap-3 px-5 py-3 text-[12.5px]">
              <div className="min-w-0">
                <p className="truncate font-medium text-[var(--lg-text)]" title={asset.filename}>
                  {asset.filename}
                </p>
                <p className="mt-0.5 text-[11.5px] text-[var(--lg-text-3)]">
                  {formatAssetBytes(asset.sizeBytes)} · {asset.deletedByName ?? '未知'} 删除于 {formatTime(asset.deletedAt)} ·{' '}
                  {formatTime(asset.purgeAfter)} 后永久删除
                </p>
              </div>
              <button
                type="button"
                className="lg-btn lg-btn-sm shrink-0"
                disabled={restoringId !== null}
                onClick={() => void restore(asset)}
              >
                {restoringId === asset.id ? '恢复中…' : '恢复'}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
