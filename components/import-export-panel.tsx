'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  Download,
  FileArchive,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { ApiError, apiErrorMessage } from '@/lib/client/api';
import {
  DEFAULT_SPACE_SLUG,
  fetchSpaces,
  useRememberedSpace,
} from '@/lib/client/spaces';
import { refreshStats, useStats } from '@/lib/client/stats';
import {
  APPLE_SPRING,
  PrimaryActionButton,
  SegmentedControl,
} from './ui/liquid-primitives';
import { ModalDialog } from './ui/modal-dialog';

type ImportMode = 'merge' | 'skip-existing' | 'replace';

export interface ImportApiResult {
  spaceSlug: string;
  importedDocs: number;
  skippedDocs: number;
  importedMeta: number;
  importedAssets?: number;
  skippedFiles?: Array<{ path: string; reason: string }>;
  /** Videos the export left out; their pages still link to the exported space. */
  skippedAssets?: Array<{ id: string; filename: string; bytes: number; reason: string }>;
  errors: Array<{ path: string; message: string }>;
  message?: string;
}

export interface ImportExportPanelProps {
  /** Target space slug (defaults to active remembered space or "main"). */
  defaultSpaceSlug?: string;
  /** Optional list of selectable spaces; automatically enriched from /api/admin/spaces. */
  spaces?: Array<{ slug: string; name: string }>;
  /** Optional callback triggered after a successful ZIP import. */
  onImported?: (result: ImportApiResult) => void;
}

/** Matches the raw ZIP limit of /api/admin/import: 25 MiB of pages plus 100 MiB of images. */
const MAX_CLIENT_UPLOAD_BYTES = 125 * 1024 * 1024;
const MAX_EXPORT_IMAGE_MIB = 100;

const MODE_DESCRIPTIONS: Record<ImportMode, string> = {
  merge: '已存在路径递增新版本，不存在则新建页面。',
  'skip-existing': '仅导入尚不存在的路径，跳过已有页面与目录配置。',
  replace: '未包含在 ZIP 内的现有页面将被软删除（历史快照保留），再执行覆盖导入。',
};

const SKIP_REASON_LABELS: Record<string, string> = {
  exists: '空间里已有同路径内容，按“跳过已有”保留原样',
  unsupported_type: '不是 .md、.mdx 或 meta.json，不会导入',
  image_without_manifest: '图片只随“带图片导出”的 ZIP 一起导入，这个 ZIP 没有 manifest.json',
};

const MAX_SKIPPED_FILES_SHOWN = 100;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function parseFilenameFromDisposition(header: string | null, fallback: string): string {
  if (!header) return fallback;
  const match = /filename\*?=(?:UTF-8''|")?([^";\r\n"]+)/i.exec(header);
  if (!match?.[1]) return fallback;
  try {
    return decodeURIComponent(match[1].replace(/^"|"$/g, ''));
  } catch {
    return fallback;
  }
}

function exportErrorMessage(status: number, body: Record<string, unknown> | null): string {
  if (status === 413 && body?.error === 'payload_too_large' && typeof body.assetBytes === 'number') {
    const mib = Math.ceil(body.assetBytes / (1024 * 1024));
    const count = typeof body.assetCount === 'number' ? body.assetCount : 0;
    return `页面引用的图片合计 ${mib} MiB（${count} 张），超过带图导出的上限 ${MAX_EXPORT_IMAGE_MIB} MiB / 2000 张。可以取消勾选“包含图片”后再导出。`;
  }
  return new ApiError(status, body ?? {}).message;
}

export function ImportExportPanel({
  defaultSpaceSlug,
  spaces: initialSpaces,
  onImported,
}: ImportExportPanelProps) {
  const rememberedSpace = useRememberedSpace();
  const [liveSpaces, setLiveSpaces] = useState<Array<{ slug: string; name: string }>>(
    initialSpaces ?? [],
  );
  const [manualOverride, setManualOverride] = useState(false);
  const [spaceSlug, setSpaceSlug] = useState(
    defaultSpaceSlug || rememberedSpace || DEFAULT_SPACE_SLUG,
  );
  const [mode, setMode] = useState<ImportMode>('merge');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [includeImages, setIncludeImages] = useState(true);
  const [importing, setImporting] = useState(false);
  const [confirmReplaceOpen, setConfirmReplaceOpen] = useState(false);
  const [spaceDocCount, setSpaceDocCount] = useState<number | null>(null);
  const [result, setResult] = useState<ImportApiResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const liveStats = useStats(spaceSlug);

  useEffect(() => {
    if (initialSpaces && initialSpaces.length > 0) {
      setLiveSpaces(initialSpaces);
    }
  }, [initialSpaces]);

  useEffect(() => {
    let active = true;
    fetchSpaces()
      .then((all) => {
        if (!active || !Array.isArray(all) || all.length === 0) return;
        const list = all.filter((s) => s.canManage).map((s) => ({
          slug: s.slug,
          name: s.name,
        }));
        setLiveSpaces(list);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  // Export and import both require managing the space, so only those spaces are offered.
  const selectableSpaces = liveSpaces;

  useEffect(() => {
    if (manualOverride) return;
    const preferred = defaultSpaceSlug || rememberedSpace || DEFAULT_SPACE_SLUG;
    const valid = selectableSpaces.some((item) => item.slug === preferred)
      ? preferred
      : selectableSpaces[0]?.slug ?? DEFAULT_SPACE_SLUG;
    setSpaceSlug(valid);
  }, [defaultSpaceSlug, manualOverride, rememberedSpace, selectableSpaces]);

  const activeSpaceMeta = useMemo(
    () =>
      selectableSpaces.find((item) => item.slug === spaceSlug) ?? {
        slug: spaceSlug,
        name: spaceSlug,
      },
    [selectableSpaces, spaceSlug],
  );

  useEffect(() => {
    if (!confirmReplaceOpen) return;
    let active = true;
    fetch(`/api/stats?space=${encodeURIComponent(spaceSlug)}`, {
      credentials: 'same-origin',
      cache: 'no-store',
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { docs?: unknown[] } | null) => {
        if (!active) return;
        if (Array.isArray(data?.docs)) {
          setSpaceDocCount(data.docs.length);
        }
      })
      .catch(() => undefined);

    return () => {
      active = false;
    };
  }, [confirmReplaceOpen, spaceSlug]);

  const acceptFile = useCallback((file: File | null) => {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.zip')) {
      toast.error('仅支持 .zip 归档文件');
      return;
    }
    if (file.size === 0) {
      toast.error('所选 ZIP 文件为空');
      return;
    }
    if (file.size > MAX_CLIENT_UPLOAD_BYTES) {
      toast.error('ZIP 文件超过 125 MiB 上限');
      return;
    }
    setSelectedFile(file);
    setConfirmReplaceOpen(false);
    setResult(null);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      setDragging(false);
      const file = event.dataTransfer.files?.[0] ?? null;
      acceptFile(file);
    },
    [acceptFile],
  );

  const handleExport = useCallback(async () => {
    setExporting(true);
    try {
      const response = await fetch(
        `/api/admin/export?space=${encodeURIComponent(spaceSlug)}${includeImages ? '&assets=1' : ''}`,
        {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
        },
      );

      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(exportErrorMessage(response.status, body));
      }

      const blob = await response.blob();
      const fallbackName = `nextstian-${spaceSlug}-${new Date().toISOString().slice(0, 10)}${includeImages ? '-with-images' : ''}.zip`;
      const filename = parseFilenameFromDisposition(
        response.headers.get('content-disposition'),
        fallbackName,
      );

      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);

      const skippedVideos = Number(response.headers.get('x-nextstian-skipped-assets') ?? 0);
      toast.success('空间导出完成', {
        description:
          skippedVideos > 0
            ? `${filename}。${skippedVideos} 个视频太大未打包，清单 manifest.json 的 assets.skipped 里列出了它们，页面里仍链接原地址。`
            : filename,
      });
    } catch (error) {
      toast.error((error as Error).message || '导出失败');
    } finally {
      setExporting(false);
    }
  }, [includeImages, spaceSlug]);

  const executeImport = useCallback(
    async (confirmReplace: boolean) => {
      if (!selectedFile) return;
      setImporting(true);
      setConfirmReplaceOpen(false);
      setResult(null);

      try {
        // Raw ZIP body: the server spools it to a temporary file, so exports with images fit.
        const params = new URLSearchParams({ space: spaceSlug, mode });
        if (mode === 'replace' && confirmReplace) {
          params.set('confirmReplace', 'true');
        }

        const response = await fetch(`/api/admin/import?${params.toString()}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/zip' },
          body: selectedFile,
        });

        const data = (await response.json().catch(() => null)) as
          | (ImportApiResult & { error?: string; message?: string })
          | null;

        if (!response.ok) {
          const normalized: ImportApiResult = {
            spaceSlug: data?.spaceSlug ?? spaceSlug,
            importedDocs: data?.importedDocs ?? 0,
            skippedDocs: data?.skippedDocs ?? 0,
            importedMeta: data?.importedMeta ?? 0,
            errors: Array.isArray(data?.errors) ? data.errors : [],
            message:
              data?.error === 'version_conflict'
                ? '导入时有页面刚被别人修改，没有写入任何内容。请刷新确认后重新导入。'
                : apiErrorMessage(response.status, data ?? {}),
          };
          setResult(normalized);
          toast.error(normalized.message || '导入被安全策略拦截');
          return;
        }

        const okResult: ImportApiResult = {
          spaceSlug: data?.spaceSlug ?? spaceSlug,
          importedDocs: data?.importedDocs ?? 0,
          skippedDocs: data?.skippedDocs ?? 0,
          importedMeta: data?.importedMeta ?? 0,
          importedAssets: data?.importedAssets,
          skippedFiles: Array.isArray(data?.skippedFiles) ? data.skippedFiles : [],
          skippedAssets: Array.isArray(data?.skippedAssets) ? data.skippedAssets : undefined,
          errors: Array.isArray(data?.errors) ? data.errors : [],
        };
        setResult(okResult);
        setSelectedFile(null);
        if (fileInputRef.current) fileInputRef.current.value = '';

        await refreshStats(spaceSlug).catch(() => undefined);
        onImported?.(okResult);
        toast.success(`ZIP 已导入空间 ${okResult.spaceSlug}`, {
          description: `导入 ${okResult.importedDocs} 个页面，跳过 ${okResult.skippedDocs} 个，更新 ${okResult.importedMeta} 个目录配置${
            okResult.importedAssets !== undefined ? `，图片 ${okResult.importedAssets} 张` : ''
          }${okResult.skippedFiles?.length ? `，${okResult.skippedFiles.length} 个文件未导入` : ''}${
            okResult.skippedAssets?.length ? `，${okResult.skippedAssets.length} 个视频导出时未打包` : ''
          }`,
        });
      } catch (error) {
        toast.error((error as Error).message || '导入请求失败');
      } finally {
        setImporting(false);
      }
    },
    [mode, onImported, selectedFile, spaceSlug],
  );

  const handleImport = useCallback(() => {
    if (!selectedFile || importing) return;
    if (mode === 'replace') {
      setSpaceDocCount(liveStats ? liveStats.docs.length : null);
      setConfirmReplaceOpen(true);
      return;
    }
    void executeImport(false);
  }, [executeImport, importing, liveStats, mode, selectedFile]);

  const hasMultipleSpaces = selectableSpaces.length > 1;
  if (selectableSpaces.length === 0) return null;
  const hasErrors = Boolean(result && (result.errors.length > 0 || result.message));

  return (
    <section className="flex flex-col gap-5">
      {/* Header & Space Selector */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <span className="grid h-9 w-9 place-items-center rounded-[11px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] text-[var(--lg-text)]">
            <Archive className="h-4 w-4" strokeWidth={1.9} />
          </span>
          <div>
            <h2 className="text-[15px] font-semibold tracking-[-0.015em] text-[var(--lg-text)]">
              Markdown / MDX 导入与导出
            </h2>
            <p className="text-[12.5px] text-[var(--lg-text-2)]">
              数据库为唯一事实来源；支持按知识空间批量导入 ZIP 与单向导出归档。
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[12px] text-[var(--lg-text-3)]">目标空间</span>
          {hasMultipleSpaces ? (
            <div className="relative inline-flex items-center">
              <select
                aria-label="选择目标空间"
                value={spaceSlug}
                onChange={(event) => {
                  setManualOverride(true);
                  setSpaceSlug(event.target.value);
                  setConfirmReplaceOpen(false);
                  setResult(null);
                }}
                className="lg-input lg-mono !w-auto appearance-none !py-1.5 !pe-8 !text-[12.5px]"
              >
                {selectableSpaces.map((item) => (
                  <option key={item.slug} value={item.slug}>
                    {item.slug}
                    {item.name && item.name !== item.slug ? ` · ${item.name}` : ''}
                  </option>
                ))}
              </select>
              <ChevronDown
                className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--lg-text-3)]"
                strokeWidth={1.85}
              />
            </div>
          ) : (
            <span className="lg-chip lg-mono">{spaceSlug}</span>
          )}
        </div>
      </div>

      {/* Main Two-Column Liquid Glass Grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:items-start">
        {/* Export Card */}
        <div className="flex flex-col justify-between gap-4 rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-5">
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13.5px] font-semibold text-[var(--lg-text)]">
                单向导出空间 ZIP
              </span>
              <span className="lg-chip">{includeImages ? 'MDX + 图片' : 'MDX + meta.json'}</span>
            </div>
            <p className="text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
              将空间 <code className="lg-mono text-[var(--lg-text)]">{spaceSlug}</code>
              {activeSpaceMeta.name && activeSpaceMeta.name !== spaceSlug
                ? `（${activeSpaceMeta.name}）`
                : ''}
              内你能读到的页面的 MDX / Markdown 源文件和目录排序配置打包为 ZIP，可导入其他实例。
              {includeImages ? '页面引用的图片放在 assets/ 目录，解压后链接可直接打开，导回时图片一并恢复。' : ''}
            </p>
            <label className="flex cursor-pointer items-start gap-2 text-[12.5px] text-[var(--lg-text)]">
              <input
                type="checkbox"
                className="mt-0.5 h-3.5 w-3.5 accent-[var(--lg-ink)]"
                checked={includeImages}
                disabled={exporting}
                onChange={(event) => setIncludeImages(event.target.checked)}
              />
              <span>
                包含图片
                <span className="ms-1 text-[var(--lg-text-3)]">
                  只带读得到的页面引用的图片，合计上限 {MAX_EXPORT_IMAGE_MIB} MiB
                </span>
              </span>
            </label>
            <p className="rounded-[10px] bg-[var(--lg-amber-soft)] px-3 py-2 text-[12px] leading-relaxed text-[var(--lg-text)]">
              <strong>不能当作备份。</strong>
              {includeImages
                ? 'ZIP 不含版本历史、页面权限和没有被页面引用的图片。'
                : 'ZIP 不含图片和附件、版本历史、页面权限。'}
            </p>
            <div className="flex flex-col gap-1.5 rounded-[12px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] px-3.5 py-3 text-[12px] text-[var(--lg-text-2)]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--lg-text-3)]">归档内容</span>
                <span className="lg-mono text-[11.5px] font-medium text-[var(--lg-text)]">
                  全部 <code className="lg-mono">*.mdx</code> / <code className="lg-mono">*.md</code> 页面
                </span>
              </div>
              <div className="flex items-center justify-between gap-2 border-t border-[var(--lg-hairline)] pt-1.5">
                <span className="text-[var(--lg-text-3)]">目录结构</span>
                <span className="lg-mono text-[11.5px] font-medium text-[var(--lg-text)]">
                  含各层级 <code className="lg-mono">meta.json</code> 排序快照
                </span>
              </div>
              {liveStats && (
                <div className="flex items-center justify-between gap-2 border-t border-[var(--lg-hairline)] pt-1.5">
                  <span className="text-[var(--lg-text-3)]">当前活跃页面</span>
                  <span className="lg-mono text-[11.5px] font-semibold text-[var(--lg-text)] tabular-nums">
                    {liveStats.docs.length} 个
                  </span>
                </div>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--lg-hairline)] pt-4">
            <span className="text-[11.5px] text-[var(--lg-text-3)]">
              实时打包 · 跳过已软删除页面
            </span>
            <PrimaryActionButton
              loading={exporting}
              disabled={exporting}
              onClick={handleExport}
            >
              <Download className="h-3.5 w-3.5" strokeWidth={2} />
              下载 ZIP 归档
            </PrimaryActionButton>
          </div>
        </div>

        {/* Import Card */}
        <div className="flex flex-col gap-4 rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[13.5px] font-semibold text-[var(--lg-text)]">
              上传 ZIP 导入页面
            </span>
            <SegmentedControl<ImportMode>
              value={mode}
              onChange={(next) => {
                setMode(next);
                setConfirmReplaceOpen(false);
                setResult(null);
              }}
              layoutId="import-mode-pill"
              ariaLabel="选择导入模式"
              options={[
                { id: 'merge', label: '合并更新' },
                { id: 'skip-existing', label: '仅新增' },
                { id: 'replace', label: '全量替换' },
              ]}
            />
          </div>

          <p
            className={`text-[12px] leading-relaxed ${
              mode === 'replace' ? 'text-[var(--lg-amber)]' : 'text-[var(--lg-text-2)]'
            }`}
          >
            {MODE_DESCRIPTIONS[mode]}
          </p>

          {/* Dropzone */}
          <div
            role="button"
            tabIndex={0}
            aria-label="拖拽或点击选择 ZIP 文件"
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            onDragOver={(event) => {
              event.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={handleDrop}
            className={`flex cursor-pointer flex-col items-center justify-center gap-2 rounded-[13px] border border-dashed px-4 py-6 text-center transition-colors ${
              dragging
                ? 'border-[var(--lg-ink)] bg-[var(--lg-accent-soft)]'
                : 'border-[var(--lg-border-strong)] bg-[var(--lg-sheet)] hover:border-[var(--lg-ink)]'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".zip,application/zip"
              className="hidden"
              onChange={(event) => acceptFile(event.target.files?.[0] ?? null)}
            />

            {selectedFile ? (
              <div className="flex w-full items-center justify-between gap-3 rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3 py-2 text-left">
                <div className="flex min-w-0 items-center gap-2.5">
                  <FileArchive className="h-4 w-4 shrink-0 text-[var(--lg-text)]" />
                  <div className="min-w-0">
                    <div className="truncate text-[12.5px] font-medium text-[var(--lg-text)]">
                      {selectedFile.name}
                    </div>
                    <div className="lg-mono text-[11px] text-[var(--lg-text-3)]">
                      {formatBytes(selectedFile.size)}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="清除已选文件"
                  className="lg-btn lg-btn-icon !h-7 !w-7"
                  onClick={(event) => {
                    event.stopPropagation();
                    setSelectedFile(null);
                    if (fileInputRef.current) fileInputRef.current.value = '';
                  }}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              <>
                <Upload className="h-5 w-5 text-[var(--lg-text-2)]" strokeWidth={1.8} />
                <div className="text-[12.5px] font-medium text-[var(--lg-text)]">
                  拖拽 ZIP 到此处，或点击选择文件
                </div>
                <div className="text-[11.5px] text-[var(--lg-text-3)]">
                  目标空间 <code className="lg-mono">{spaceSlug}</code> · 单包上限 125 MiB · 带图 ZIP 会恢复图片
                </div>
              </>
            )}
          </div>

          <div className="flex items-center justify-between gap-3 border-t border-[var(--lg-hairline)] pt-4">
            <span className="text-[11.5px] text-[var(--lg-text-3)]">
              事务级原子写入 · 不合规内容整批拒绝
            </span>
            <PrimaryActionButton
              loading={importing}
              disabled={!selectedFile || importing}
              onClick={handleImport}
            >
              <Upload className="h-3.5 w-3.5" strokeWidth={2} />
              {mode === 'replace' ? '全量替换导入…' : '开始导入'}
            </PrimaryActionButton>
          </div>
        </div>
      </div>

      {confirmReplaceOpen && selectedFile && (
        <ModalDialog
          role="alertdialog"
          labelledBy="replace-confirm-title"
          describedBy="replace-confirm-body"
          className="max-w-md"
          busy={importing}
          onClose={() => setConfirmReplaceOpen(false)}
          onSubmit={() => void executeImport(true)}
        >
          <div className="flex items-start gap-3">
            <span
              className="grid h-10 w-10 shrink-0 place-items-center rounded-[12px] border"
              style={{
                borderColor: 'rgba(255, 59, 48, 0.28)',
                background: 'var(--lg-red-soft)',
                color: 'var(--lg-red)',
              }}
            >
              <AlertTriangle className="h-5 w-5" strokeWidth={2} />
            </span>
            <div className="min-w-0">
              <h3
                id="replace-confirm-title"
                className="text-[15px] font-semibold tracking-[-0.015em] text-[var(--lg-text)]"
              >
                确认全量替换空间「{activeSpaceMeta.name}」？
              </h3>
              <p id="replace-confirm-body" className="mt-1.5 text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
                即将使用 <code className="lg-mono">{selectedFile.name}</code> 覆盖目标空间{' '}
                <strong className="font-semibold text-[var(--lg-text)]">
                  {activeSpaceMeta.name}
                </strong>{' '}
                （<code className="lg-mono">{spaceSlug}</code>
                {spaceDocCount !== null ? (
                  <>
                    ，当前共有 <strong className="tabular-nums text-[var(--lg-text)]">{spaceDocCount}</strong> 个现有页面
                  </>
                ) : null}
                ）。
              </p>
            </div>
          </div>

          <div
            className="mt-4 rounded-[12px] border px-3.5 py-3 text-[12px] leading-relaxed text-[var(--lg-text-2)]"
            style={{
              borderColor: 'rgba(255, 59, 48, 0.22)',
              background: 'var(--lg-red-soft)',
            }}
          >
            未包含在本次 ZIP 内的现有页面会移入回收站（可在空间设置的「回收站 · 已删除的页面」里恢复），未包含的目录{' '}
            <code className="lg-mono">meta.json</code> 配置将被移除。若 ZIP 内不含任何有效页面，服务端将自动拒绝本次替换。
          </div>

          <div className="mt-5 flex items-center justify-end gap-2.5">
            <button
              type="button"
              disabled={importing}
              onClick={() => setConfirmReplaceOpen(false)}
              className="lg-btn"
              data-autofocus
            >
              取消
            </button>
            <button
              type="submit"
              disabled={importing}
              data-confirming="true"
              className="lg-btn-destructive !h-[34px] !px-3.5"
            >
              确认全量替换
            </button>
          </div>
        </ModalDialog>
      )}

      {/* Import Result / Validation Error Banner */}
      <AnimatePresence>
        {result && (
          <motion.div
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={APPLE_SPRING}
            className="rounded-[14px] border p-4"
            style={{
              borderColor: hasErrors
                ? 'rgba(255, 59, 48, 0.28)'
                : 'rgba(21, 128, 61, 0.22)',
              background: hasErrors ? 'var(--lg-red-soft)' : 'var(--lg-green-soft)',
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                {hasErrors ? (
                  <AlertTriangle
                    className="h-4 w-4 shrink-0"
                    style={{ color: 'var(--lg-red)' }}
                  />
                ) : (
                  <CheckCircle2
                    className="h-4 w-4 shrink-0"
                    style={{ color: 'var(--lg-green)' }}
                  />
                )}
                <span className="text-[13px] font-semibold text-[var(--lg-text)]">
                  {hasErrors
                    ? result.message || '导入已拦截，未写入数据库'
                    : `已导入空间 ${result.spaceSlug}`}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="lg-chip" data-tone="green">
                  导入 {result.importedDocs} 个页面
                </span>
                <span className="lg-chip">跳过 {result.skippedDocs} 个页面</span>
                <span className="lg-chip">meta.json {result.importedMeta} 个</span>
                {result.importedAssets !== undefined && (
                  <span className="lg-chip">附件 {result.importedAssets} 个</span>
                )}
                {result.skippedAssets && result.skippedAssets.length > 0 && (
                  <span
                    className="lg-chip"
                    title={result.skippedAssets.map((item) => item.filename).join('\n')}
                  >
                    未打包视频 {result.skippedAssets.length} 个（仍链接原地址）
                  </span>
                )}
              </div>
            </div>

            {result.errors.length > 0 && (
              <ul className="mt-3 flex max-h-52 flex-col gap-1.5 overflow-y-auto rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] p-3">
                {result.errors.map((err, idx) => (
                  <li
                    key={`${err.path}-${idx}`}
                    className="flex flex-col gap-0.5 text-[12px] sm:flex-row sm:items-baseline sm:gap-2"
                  >
                    <code className="lg-mono shrink-0 font-semibold text-[var(--lg-text)]">
                      {err.path}
                    </code>
                    <span className="text-[var(--lg-text-2)]">{err.message}</span>
                  </li>
                ))}
              </ul>
            )}

            {!hasErrors && result.skippedFiles && result.skippedFiles.length > 0 && (
              <details className="mt-3 text-[12px] text-[var(--lg-text-2)]">
                <summary className="cursor-pointer select-none font-medium text-[var(--lg-text)]">
                  {result.skippedFiles.length} 个文件未导入，查看文件名和原因
                </summary>
                <ul className="mt-2 flex max-h-52 flex-col gap-1.5 overflow-y-auto rounded-[10px] border border-[var(--lg-border)] bg-[var(--lg-sheet)] p-3">
                  {result.skippedFiles.slice(0, MAX_SKIPPED_FILES_SHOWN).map((file, idx) => (
                    <li
                      key={`${file.path}-${idx}`}
                      className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2"
                    >
                      <code className="lg-mono shrink-0 break-all font-semibold text-[var(--lg-text)]">
                        {file.path}
                      </code>
                      <span>{SKIP_REASON_LABELS[file.reason] ?? file.reason}</span>
                    </li>
                  ))}
                </ul>
                {result.skippedFiles.length > MAX_SKIPPED_FILES_SHOWN && (
                  <p className="mt-1.5 text-[var(--lg-text-3)]">
                    只列出前 {MAX_SKIPPED_FILES_SHOWN} 个，还有{' '}
                    {result.skippedFiles.length - MAX_SKIPPED_FILES_SHOWN} 个未列出。
                  </p>
                )}
              </details>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}
