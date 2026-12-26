'use client';

import { useCallback, useRef, useState, type DragEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Download,
  FileArchive,
  Upload,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { refreshStats } from '@/lib/client/stats';
import {
  APPLE_SPRING,
  PrimaryActionButton,
  SegmentedControl,
} from './ui/liquid-primitives';

type ImportMode = 'merge' | 'skip-existing' | 'replace';

export interface ImportApiResult {
  spaceSlug: string;
  importedDocs: number;
  skippedDocs: number;
  importedMeta: number;
  errors: Array<{ path: string; message: string }>;
  message?: string;
}

export interface ImportExportPanelProps {
  /** Target space slug (defaults to "main"). */
  defaultSpaceSlug?: string;
  /** Optional list of selectable spaces; when omitted, targets defaultSpaceSlug. */
  spaces?: Array<{ slug: string; name: string }>;
  /** Optional callback triggered after a successful ZIP import. */
  onImported?: (result: ImportApiResult) => void;
}

const MAX_CLIENT_UPLOAD_BYTES = 25 * 1024 * 1024; // 25 MiB

const MODE_DESCRIPTIONS: Record<ImportMode, string> = {
  merge: '已存在路径递增新版本，不存在则新建文档。',
  'skip-existing': '仅导入尚不存在的路径，跳过已有文档与目录配置。',
  replace: '未包含在 ZIP 内的现有文档将被软删除（历史快照保留），再执行覆盖导入。',
};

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

export function ImportExportPanel({
  defaultSpaceSlug = 'main',
  spaces,
  onImported,
}: ImportExportPanelProps) {
  const [spaceSlug, setSpaceSlug] = useState(defaultSpaceSlug);
  const [mode, setMode] = useState<ImportMode>('merge');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dragging, setDragging] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<ImportApiResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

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
      toast.error('ZIP 文件超过 25 MiB 上限');
      return;
    }
    setSelectedFile(file);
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
        `/api/admin/export?space=${encodeURIComponent(spaceSlug)}`,
        {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
        },
      );

      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.message || `导出失败（HTTP ${response.status}）`);
      }

      const blob = await response.blob();
      const fallbackName = `nextstian-${spaceSlug}-${new Date().toISOString().slice(0, 10)}.zip`;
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

      toast.success('空间导出完成', { description: filename });
    } catch (error) {
      toast.error((error as Error).message || '导出失败');
    } finally {
      setExporting(false);
    }
  }, [spaceSlug]);

  const handleImport = useCallback(async () => {
    if (!selectedFile) return;
    setImporting(true);
    setResult(null);

    try {
      const formData = new FormData();
      formData.append('file', selectedFile);
      formData.append('space', spaceSlug);
      formData.append('mode', mode);

      const response = await fetch('/api/admin/import', {
        method: 'POST',
        credentials: 'same-origin',
        body: formData,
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
          message: data?.message || `导入失败（HTTP ${response.status}）`,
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
        errors: Array.isArray(data?.errors) ? data.errors : [],
      };
      setResult(okResult);
      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';

      await refreshStats().catch(() => undefined);
      onImported?.(okResult);
      toast.success('ZIP 导入完成', {
        description: `导入 ${okResult.importedDocs} 篇文档，跳过 ${okResult.skippedDocs} 篇，更新 ${okResult.importedMeta} 个目录配置`,
      });
    } catch (error) {
      toast.error((error as Error).message || '导入请求失败');
    } finally {
      setImporting(false);
    }
  }, [mode, onImported, selectedFile, spaceSlug]);

  const hasMultipleSpaces = Array.isArray(spaces) && spaces.length > 1;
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
              数据库为唯一事实来源；支持 ZIP 批量导入与按空间单向导出归档。
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-[12px] text-[var(--lg-text-3)]">目标空间</span>
          {hasMultipleSpaces ? (
            <select
              aria-label="选择目标空间"
              value={spaceSlug}
              onChange={(event) => {
                setSpaceSlug(event.target.value);
                setResult(null);
              }}
              className="lg-input !w-auto !py-1.5 !text-[12.5px]"
            >
              {spaces.map((item) => (
                <option key={item.slug} value={item.slug}>
                  {item.name} ({item.slug})
                </option>
              ))}
            </select>
          ) : (
            <span className="lg-chip lg-mono">{spaceSlug}</span>
          )}
        </div>
      </div>

      {/* Main Two-Column Liquid Glass Grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Export Card */}
        <div className="flex flex-col justify-between gap-4 rounded-[16px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-5">
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[13.5px] font-semibold text-[var(--lg-text)]">
                单向导出空间 ZIP
              </span>
              <span className="lg-chip">MDX + meta.json</span>
            </div>
            <p className="text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
              将空间 <code className="lg-mono">{spaceSlug}</code> 内所有未删除文档和目录排序配置打包为标准
              ZIP 文件，可直接备份或重新导入其他实例。
            </p>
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
              上传 ZIP 导入文档
            </span>
            <SegmentedControl<ImportMode>
              value={mode}
              onChange={(next) => {
                setMode(next);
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
                  单包上限 25 MiB · 自动校验 MDX 安全白名单与路径穿越防护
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
              开始导入
            </PrimaryActionButton>
          </div>
        </div>
      </div>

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
                  导入 {result.importedDocs} 篇
                </span>
                <span className="lg-chip">跳过 {result.skippedDocs} 篇</span>
                <span className="lg-chip">meta.json {result.importedMeta} 个</span>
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
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}
