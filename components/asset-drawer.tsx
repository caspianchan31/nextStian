'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import {
  Check,
  Copy,
  CornerDownLeft,
  Image as ImageIcon,
  Images,
  Loader2,
  RefreshCw,
  Trash2,
  Upload,
  Video as VideoIcon,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { copyText } from '@/lib/client/api';
import {
  ASSET_ACCEPT_ATTR,
  ASSET_FORMAT_HINT,
  ASSET_TRASH_DAYS,
  MIME_SHORT_LABELS,
  buildAssetMarkdownRef,
  deleteAssetItem,
  fetchAssets,
  formatAssetBytes,
  isVideoAsset,
  useAssetDrawerState,
  uploadAssetFile,
  validateClientAssetFile,
  type AssetItem,
} from '@/lib/client/assets';
import { APPLE_SPRING, SegmentedControl } from './ui/liquid-primitives';
import { AssetDeleteDialog } from './asset-delete-dialog';

export function AssetDrawer({
  open,
  onClose,
  spaceSlug,
  canWrite = false,
  onInsertMarkdown,
}: {
  open: boolean;
  onClose: () => void;
  spaceSlug: string;
  canWrite?: boolean;
  onInsertMarkdown?: ((markdown: string) => void) | null;
}) {
  const prefersReducedMotion = useReducedMotion();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const { documentId } = useAssetDrawerState();
  const [scope, setScope] = useState<'page' | 'space'>('page');
  const listedDocumentId = scope === 'page' ? documentId : null;

  const [assets, setAssets] = useState<AssetItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState<{ name: string; loaded: number; total: number } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<AssetItem | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadAssets = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const list = await fetchAssets(spaceSlug, listedDocumentId);
      setAssets(list);
    } catch (error) {
      const msg = (error as Error).message || '加载附件列表失败';
      setErrorMsg(msg);
      setAssets([]);
    } finally {
      setLoading(false);
    }
  }, [listedDocumentId, spaceSlug]);

  useEffect(() => {
    if (!open) return;
    void loadAssets();
  }, [open, loadAssets]);

  useEffect(() => {
    if (open) setScope('page');
  }, [open, documentId]);

  /** Focus moves into the drawer on open and back to what opened it on close. */
  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const frame = requestAnimationFrame(() => panelRef.current?.focus({ preventScroll: true }));
    return () => {
      cancelAnimationFrame(frame);
      const active = document.activeElement;
      const focusLeftBehind = !active || active === document.body || Boolean(panelRef.current?.contains(active));
      if (opener?.isConnected && focusLeftBehind) opener.focus({ preventScroll: true });
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !pendingDelete) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, pendingDelete]);

  useEffect(() => {
    if (!open) setPendingDelete(null);
  }, [open]);

  const totalBytes = useMemo(
    () => assets.reduce((sum, item) => sum + (item.sizeBytes || 0), 0),
    [assets],
  );

  async function handleFiles(fileList: FileList | null) {
    if (!canWrite || !fileList || fileList.length === 0 || uploading) return;
    const files = Array.from(fileList);
    setUploading(true);
    let uploadedCount = 0;

    try {
      for (const file of files) {
        const validationError = validateClientAssetFile(file);
        if (validationError) {
          toast.error(`${file.name} 无法上传`, { description: validationError });
          continue;
        }
        try {
          setProgress({ name: file.name, loaded: 0, total: file.size });
          const res = await uploadAssetFile(spaceSlug, file, undefined, documentId, (loaded, total) =>
            setProgress({ name: file.name, loaded, total }),
          );
          uploadedCount += 1;
          toast.success(isVideoAsset(res.asset) ? '视频已上传' : '图片已上传', {
            description: `${res.asset.filename} (${formatAssetBytes(res.asset.sizeBytes)})`,
          });
        } catch (error) {
          toast.error(`上传 ${file.name} 失败`, {
            description: (error as Error).message,
          });
        }
      }
      if (uploadedCount > 0) {
        await loadAssets();
      }
    } finally {
      setUploading(false);
      setProgress(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }

  async function handleCopyMarkdown(asset: AssetItem) {
    const ref = buildAssetMarkdownRef(asset);
    try {
      await copyText(ref);
      setCopiedId(asset.id);
      setTimeout(() => {
        setCopiedId((current) => (current === asset.id ? null : current));
      }, 1800);
      toast.success('已复制 Markdown 引用', { description: ref });
    } catch {
      toast.error('复制失败，浏览器拒绝了剪贴板访问');
    }
  }

  function handleInsert(asset: AssetItem) {
    if (!onInsertMarkdown) return;
    const ref = buildAssetMarkdownRef(asset);
    onInsertMarkdown(ref);
  }

  async function handleDelete(asset: AssetItem) {
    if (!canWrite || deleting) return;
    setDeleting(true);
    try {
      await deleteAssetItem(spaceSlug, asset.id);
      setAssets((prev) => prev.filter((item) => item.id !== asset.id));
      toast.success(isVideoAsset(asset) ? '视频已删除' : '图片已删除', {
        description: `${asset.filename}，${ASSET_TRASH_DAYS} 天内可在空间设置里恢复`,
      });
      setPendingDelete(null);
    } catch (error) {
      toast.error('删除附件失败', { description: (error as Error).message });
    } finally {
      setDeleting(false);
    }
  }

  const panelTransition = prefersReducedMotion ? { duration: 0.01 } : APPLE_SPRING;
  const percent = progress && progress.total > 0 ? Math.min(100, Math.round((progress.loaded / progress.total) * 100)) : null;

  return (
    <>
    {open && pendingDelete && (
      <AssetDeleteDialog
        key={pendingDelete.id}
        asset={pendingDelete}
        spaceSlug={spaceSlug}
        busy={deleting}
        onClose={() => setPendingDelete(null)}
        onConfirm={() => void handleDelete(pendingDelete)}
      />
    )}
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            key="asset-drawer-backdrop"
            aria-hidden
            className="fixed inset-0 z-30 bg-black/15 backdrop-blur-[4px] dark:bg-black/45 xl:hidden"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: prefersReducedMotion ? 0.01 : 0.16 }}
            onClick={onClose}
          />

          <motion.aside
            ref={panelRef}
            key="asset-drawer-panel"
            role="dialog"
            aria-label="附件库"
            tabIndex={-1}
            className="lg-float fixed right-3 top-[72px] z-40 flex max-h-[calc(100dvh-88px)] w-[calc(100vw-24px)] flex-col overflow-hidden outline-none sm:right-4 sm:top-[76px] sm:max-h-[calc(100dvh-96px)] sm:w-[364px]"
            initial={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, x: 18, scale: 0.985 }}
            animate={prefersReducedMotion ? { opacity: 1 } : { opacity: 1, x: 0, scale: 1 }}
            exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, x: 14, scale: 0.985 }}
            transition={panelTransition}
          >
            {/* Header matching Screen D */}
            <div className="flex items-center justify-between gap-2 border-b border-[var(--lg-hairline)] px-4 py-3.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text)]">
                  <ImageIcon className="h-4 w-4" strokeWidth={1.85} />
                </span>
                <div className="min-w-0">
                  <div className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--lg-text)]">
                    附件库
                  </div>
                  <div className="lg-mono truncate text-[11px] text-[var(--lg-text-3)] tabular-nums">
                    {spaceSlug} · {assets.length} 个 · {formatAssetBytes(totalBytes)}
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  aria-label="刷新附件列表"
                  onClick={() => void loadAssets()}
                  className="lg-btn lg-btn-icon !h-7 !w-7"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
                    strokeWidth={1.9}
                  />
                </button>
                <button
                  type="button"
                  aria-label="关闭附件库"
                  onClick={onClose}
                  className="lg-btn lg-btn-icon !h-7 !w-7"
                >
                  <X className="h-3.5 w-3.5" strokeWidth={2} />
                </button>
              </div>
            </div>

            {/* Body */}
            <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-4">
              {documentId && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SegmentedControl
                    value={scope}
                    onChange={setScope}
                    layoutId="asset-drawer-scope"
                    ariaLabel="选择显示范围"
                    options={[
                      { id: 'page', label: '本页' },
                      { id: 'space', label: '整个空间' },
                    ]}
                  />
                  <span className="text-[11px] text-[var(--lg-text-3)]">
                    {scope === 'page' ? '本页和空间公用的附件' : '空间里所有你能看到的附件'}
                  </span>
                </div>
              )}
              {/* Drag & Drop Upload Zone (Write-capable users only) */}
              {canWrite ? (
                <div
                  role="button"
                  tabIndex={0}
                  aria-label={`上传图片或视频附件，支持 ${ASSET_FORMAT_HINT}`}
                  onClick={() => fileInputRef.current?.click()}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      fileInputRef.current?.click();
                    }
                  }}
                  onDragOver={(event) => {
                    event.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={(event) => {
                    event.preventDefault();
                    setDragOver(false);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    setDragOver(false);
                    void handleFiles(event.dataTransfer.files);
                  }}
                  className={`relative flex cursor-pointer flex-col items-center justify-center gap-1.5 rounded-[14px] border border-dashed px-4 py-5 text-center transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--lg-focus-ring)] ${
                    dragOver
                      ? 'border-[var(--lg-ink)] bg-[var(--lg-accent-soft)]'
                      : 'border-[var(--lg-border-strong)] bg-[var(--lg-surface-subtle)]/75 hover:border-[var(--lg-ink)]/50 hover:bg-[var(--lg-surface-subtle)]'
                  }`}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept={ASSET_ACCEPT_ATTR}
                    className="sr-only"
                    onChange={(event) => void handleFiles(event.target.files)}
                  />
                  {uploading ? (
                    <Loader2 className="h-5 w-5 animate-spin text-[var(--lg-text)]" strokeWidth={1.9} />
                  ) : (
                    <Upload className="h-5 w-5 text-[var(--lg-text-2)]" strokeWidth={1.8} />
                  )}
                  <div className="text-[12.5px] font-medium text-[var(--lg-text)]">
                    {uploading
                      ? `正在上传 ${progress?.name ?? ''}${percent !== null ? ` · ${percent}%` : '…'}`
                      : '拖拽图片或视频到此处上传，或点击选择'}
                  </div>
                  <div className="lg-mono text-[11px] text-[var(--lg-text-3)] tabular-nums">
                    {ASSET_FORMAT_HINT}
                  </div>
                  {uploading && (
                    <div
                      role="progressbar"
                      aria-label="上传进度"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={percent ?? undefined}
                      className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-[var(--lg-hairline)]"
                    >
                      {percent === null || percent >= 100 ? (
                        <div className="h-full w-2/3 animate-pulse rounded-full bg-[var(--lg-ink)]" />
                      ) : (
                        <div className="h-full rounded-full bg-[var(--lg-ink)] transition-[width]" style={{ width: `${percent}%` }} />
                      )}
                    </div>
                  )}
                </div>
              ) : (
                <div className="rounded-[12px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3.5 py-2.5 text-[12px] leading-relaxed text-[var(--lg-text-2)]">
                  你只有阅读权限，可以浏览附件并复制 Markdown 引用。
                </div>
              )}

              {/* Asset Cards List */}
              {errorMsg ? (
                <div className="flex flex-col items-center gap-2 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-6 text-center">
                  <p className="text-[12.5px] text-[var(--lg-text-2)]">{errorMsg}</p>
                  <button
                    type="button"
                    className="lg-btn lg-btn-sm"
                    onClick={() => void loadAssets()}
                  >
                    重试加载
                  </button>
                </div>
              ) : loading && assets.length === 0 ? (
                <div className="flex items-center justify-center gap-2 py-10 text-[12.5px] text-[var(--lg-text-3)]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>正在载入附件…</span>
                </div>
              ) : assets.length === 0 ? (
                <div className="flex flex-col items-center gap-2 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)]/60 px-4 py-10 text-center">
                  <Images className="h-6 w-6 text-[var(--lg-text-3)]" strokeWidth={1.65} />
                  <div className="text-[13px] font-medium text-[var(--lg-text)]">
                    {scope === 'page' && documentId ? '本页还没有附件' : '还没有附件'}
                  </div>
                  <p className="text-[11.5px] leading-relaxed text-[var(--lg-text-3)]">
                    支持 {ASSET_FORMAT_HINT}，上传后可直接复制 Markdown 嵌入页面。视频只能放进 .mdx 页面。
                  </p>
                </div>
              ) : (
                <ul className="flex flex-col gap-2.5">
                  {assets.map((asset) => {
                    const isCopied = copiedId === asset.id;
                    const formatLabel = MIME_SHORT_LABELS[asset.mimeType] ?? 'IMG';
                    const video = isVideoAsset(asset);

                    return (
                      <li
                        key={asset.id}
                        className="flex flex-col gap-2.5 rounded-[14px] border border-[var(--lg-border)] bg-[var(--lg-sheet)]/90 p-3 transition-colors hover:border-[var(--lg-border-strong)]"
                      >
                        <div className="flex items-start gap-3">
                          {video ? (
                            /* Only the first frame's metadata is fetched, with a Range request. */
                            <span className="relative h-14 w-16 shrink-0 overflow-hidden rounded-[9px] border border-[var(--lg-border)] bg-black">
                              <video
                                src={`${asset.url}#t=0.1`}
                                preload="metadata"
                                muted
                                playsInline
                                aria-label={asset.filename}
                                className="h-full w-full object-cover"
                              />
                              <VideoIcon
                                aria-hidden
                                className="absolute bottom-1 right-1 h-3.5 w-3.5 text-white drop-shadow"
                                strokeWidth={2}
                              />
                            </span>
                          ) : (
                            /* Native <img> strictly required to preserve private space session cookies */
                            <img
                              src={asset.url}
                              alt={asset.filename}
                              loading="lazy"
                              decoding="async"
                              className="h-14 w-16 shrink-0 rounded-[9px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] object-cover"
                            />
                          )}

                          <div className="min-w-0 flex-1">
                            <div
                              className="lg-mono truncate text-[12.5px] font-semibold text-[var(--lg-text)]"
                              title={asset.filename}
                            >
                              {asset.filename}
                            </div>
                            <div className="lg-mono mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] text-[var(--lg-text-3)] tabular-nums">
                              <span>{formatAssetBytes(asset.sizeBytes)}</span>
                              <span>·</span>
                              <span>{formatLabel}</span>
                            </div>
                            <div className="mt-0.5 truncate text-[11px] text-[var(--lg-text-3)]">
                              上传者：{asset.uploadedByName}
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {onInsertMarkdown && (
                              <button
                                type="button"
                                onClick={() => handleInsert(asset)}
                                className="lg-btn lg-btn-primary lg-btn-sm !h-7 !px-2.5 !text-[11.5px]"
                              >
                                <CornerDownLeft className="h-3 w-3" strokeWidth={2} />
                                <span>插入光标处</span>
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={() => void handleCopyMarkdown(asset)}
                              className={`lg-btn lg-btn-sm !h-7 !px-2.5 !text-[11.5px] ${
                                !onInsertMarkdown ? 'lg-btn-primary' : ''
                              }`}
                            >
                              {isCopied ? (
                                <Check className="h-3 w-3" strokeWidth={2.2} />
                              ) : (
                                <Copy className="h-3 w-3" strokeWidth={1.9} />
                              )}
                              <span>{isCopied ? '已复制' : '复制 Markdown'}</span>
                            </button>
                          </div>

                          {canWrite && (
                            <button
                              type="button"
                              onClick={() => setPendingDelete(asset)}
                              aria-haspopup="dialog"
                              aria-label={`删除 ${asset.filename}`}
                              className="lg-btn-destructive shrink-0 whitespace-nowrap !h-7 !px-2 !text-[11.5px]"
                            >
                              <Trash2 className="h-3 w-3" strokeWidth={1.9} />
                              <span>删除</span>
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
    </>
  );
}
