'use client';

import { startTransition, useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Server,
  Terminal,
} from 'lucide-react';
import {
  isSafeOpenApiUrl,
  buildCurlCommand,
  safeParseOpenApiSpec,
  type HttpMethod,
  type NormalizedOpenApiOperation,
} from '@/lib/docs/openapi';

export interface OpenAPIBlockProps {
  spec: string;
  title?: string;
  defaultExpanded?: boolean;
  className?: string;
  /** Set when the server-side document budget rejects this block. */
  parseError?: string;
  /**
   * Set when the block is too large to server-render in full: the number of operations to put in the
   * server HTML (0 skips parsing there). The browser renders the rest after mounting.
   */
  serverOperations?: number;
}

const METHOD_BADGE_CLASSES: Record<HttpMethod, string> = {
  GET: 'bg-[#F4F4F5] text-[#18181B] dark:bg-white/10 dark:text-zinc-100',
  POST: 'bg-[#ECFDF5] text-[#15803D] dark:bg-emerald-500/15 dark:text-emerald-300',
  PUT: 'bg-[#FEF9C3]/75 text-[#A16207] dark:bg-amber-500/15 dark:text-amber-300',
  PATCH: 'bg-[#FEF9C3]/75 text-[#A16207] dark:bg-amber-500/15 dark:text-amber-300',
  DELETE: 'bg-[#FEF2F2] text-[#DC2626] dark:bg-red-500/15 dark:text-red-300',
  HEAD: 'bg-[#F4F4F5] text-[#18181B] dark:bg-white/10 dark:text-zinc-100',
  OPTIONS: 'bg-[#F4F4F5] text-[#18181B] dark:bg-white/10 dark:text-zinc-100',
  TRACE: 'bg-[#F4F4F5] text-[#18181B] dark:bg-white/10 dark:text-zinc-100',
};

function getStatusDotClass(status: string): string {
  if (/^2\d\d$/.test(status)) return 'bg-[#34C759] dark:bg-[#30D158]';
  if (/^4\d\d$/.test(status)) return 'bg-[#F59E0B] dark:bg-[#FF9F0A]';
  if (/^5\d\d$/.test(status)) return 'bg-[#FF3B30] dark:bg-[#FF453A]';
  return 'bg-[var(--lg-text-3)]';
}

function renderPathSegments(path: string): ReactElement {
  const segments = path.split(/(\{[^{}]+\})/g);
  return (
    <span className="font-mono text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--lg-text)] break-all">
      {segments.map((part, idx) =>
        part.startsWith('{') && part.endsWith('}') ? (
          <span
            key={idx}
            className="mx-[1px] rounded-[5px] bg-[var(--lg-track)] px-1 py-[0.5px] font-medium text-[var(--lg-text-2)]"
          >
            {part}
          </span>
        ) : (
          <span key={idx}>{part}</span>
        ),
      )}
    </span>
  );
}

interface UnifiedParamRow {
  key: string;
  name: string;
  badge: string;
  description?: string;
}

function buildParamRows(op: NormalizedOpenApiOperation): UnifiedParamRow[] {
  const rows: UnifiedParamRow[] = [];

  for (const param of op.parameters) {
    const reqLabel = param.required ? '必填' : '可选';
    const badge = `${param.in} · ${param.type} · ${reqLabel}`;
    const extras: string[] = [];
    if (param.description) extras.push(param.description);
    if (param.enumValues && param.enumValues.length > 0) {
      extras.push(`可选值: ${param.enumValues.join(' | ')}`);
    }
    if (param.defaultValue !== undefined) {
      extras.push(`默认: ${param.defaultValue}`);
    }
    rows.push({
      key: `param-${param.in}-${param.name}`,
      name: param.name,
      badge,
      description: extras.join(' · ') || undefined,
    });
  }

  if (op.requestBody) {
    for (const field of op.requestBody.fields) {
      const reqLabel = field.required ? '必填' : '可选';
      const badge = `${field.type} · ${reqLabel}`;
      const extras: string[] = [];
      if (field.description) extras.push(field.description);
      if (field.enumValues && field.enumValues.length > 0) {
        extras.push(`可选值: ${field.enumValues.join(' | ')}`);
      }
      if (field.defaultValue !== undefined) {
        extras.push(`默认: ${field.defaultValue}`);
      }
      rows.push({
        key: `body-${field.name}`,
        name: field.name,
        badge,
        description: extras.join(' · ') || undefined,
      });
    }
  }

  return rows;
}

function OperationCard({
  operation,
  serverUrl,
  initialExpanded,
  singleEndpoint,
}: {
  operation: NormalizedOpenApiOperation;
  serverUrl?: string;
  initialExpanded: boolean;
  singleEndpoint: boolean;
}): ReactElement {
  const [expanded, setExpanded] = useState(initialExpanded);
  const [selectedStatus, setSelectedStatus] = useState(operation.responses[0]?.status ?? '');
  const [copiedCurl, setCopiedCurl] = useState(false);

  const curlCommand = useMemo(
    () =>
      operation.serverSelectable && serverUrl
        ? buildCurlCommand(operation, serverUrl)
        : operation.curl,
    [operation, serverUrl],
  );

  const paramRows = useMemo(() => buildParamRows(operation), [operation]);

  const activeResponse = useMemo(() => {
    if (operation.responses.length === 0) return null;
    return (
      operation.responses.find((item) => item.status === selectedStatus) ?? operation.responses[0]
    );
  }, [operation.responses, selectedStatus]);

  const handleCopyCurl = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(curlCommand);
      setCopiedCurl(true);
      toast.success('已复制 curl 命令');
      window.setTimeout(() => setCopiedCurl(false), 1800);
    } catch {
      toast.error('复制失败，请检查剪贴板权限');
    }
  }, [curlCommand]);

  const responseKindLabel =
    activeResponse?.contentType?.includes('json')
      ? 'JSON 响应'
      : activeResponse?.contentType
        ? activeResponse.contentType
        : '响应';

  return (
    <section
      className="nextstian-openapi-operation"
      data-openapi-operation="true"
      data-method={operation.method}
    >
      {/* Top endpoint bar */}
      <div
        className={`flex flex-wrap items-center justify-between gap-2.5 px-4 py-3 sm:px-5${
          expanded ? ' border-b border-[var(--lg-hairline)]' : ''
        }`}
      >
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className="group flex min-w-0 flex-1 items-center gap-2.5 text-left focus-visible:outline-2 focus-visible:outline-[var(--lg-focus-ring)] focus-visible:outline-offset-2 rounded-lg"
        >
          {!singleEndpoint && (
            <span className="inline-flex shrink-0 text-[var(--lg-text-3)] transition-colors group-hover:text-[var(--lg-text)]">
              {expanded ? (
                <ChevronDown size={14} strokeWidth={1.9} />
              ) : (
                <ChevronRight size={14} strokeWidth={1.9} />
              )}
            </span>
          )}
          <span
            className={`inline-flex shrink-0 items-center justify-center rounded-[7px] px-2 py-[3px] font-mono text-[11px] font-semibold uppercase tracking-[0.03em] leading-none ${
              METHOD_BADGE_CLASSES[operation.method]
            }`}
          >
            {operation.method}
          </span>
          <span className="min-w-0 truncate sm:overflow-visible sm:whitespace-normal">
            {renderPathSegments(operation.path)}
          </span>
          {operation.deprecated && (
            <span className="lg-chip" data-tone="amber">
              Deprecated
            </span>
          )}
          {operation.summary && (
            <span className="hidden min-w-0 truncate text-[12.5px] text-[var(--lg-text-2)] sm:inline">
              {operation.summary}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={handleCopyCurl}
            data-copy-curl="true"
            aria-label={`复制 ${operation.method} ${operation.path} 的 curl 命令`}
            title={curlCommand}
            className="nextstian-openapi-curl-btn"
          >
            {copiedCurl ? (
              <Check size={13} strokeWidth={2} className="text-[var(--lg-green)]" />
            ) : (
              <Terminal size={13} strokeWidth={1.85} />
            )}
            <span>{copiedCurl ? '已复制' : '复制 curl'}</span>
          </button>
        </div>
      </div>

      {/* Summary on very narrow screens */}
      {expanded && operation.summary && (
        <div className="border-b border-[var(--lg-hairline)] px-4 py-2 text-[12.5px] text-[var(--lg-text-2)] sm:hidden">
          {operation.summary}
        </div>
      )}

      {/* Expanded 2-column Screen E body */}
      {expanded && (
        <div className="grid grid-cols-1 divide-y divide-[var(--lg-hairline)] lg:grid-cols-2 lg:divide-x lg:divide-y-0">
          {/* Left column: Request parameters hairline table */}
          <div className="min-w-0 p-4 sm:p-5">
            <div className="mb-3 flex items-center justify-between gap-2">
              <span className="text-[12.5px] font-semibold tracking-[-0.01em] text-[var(--lg-text)]">
                请求参数
              </span>
              {operation.requestBody && (
                <span className="font-mono text-[11px] text-[var(--lg-text-3)]">
                  {operation.requestBody.contentType}
                </span>
              )}
            </div>

            {operation.description && operation.description !== operation.summary && (
              <p className="mb-3 text-[12.5px] leading-relaxed text-[var(--lg-text-2)]">
                {operation.description}
              </p>
            )}

            {paramRows.length > 0 ? (
              <div className="divide-y divide-[var(--lg-hairline)]">
                {paramRows.map((row) => (
                  <div
                    key={row.key}
                    className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1 py-2.5 first:pt-1 last:pb-0 sm:grid-cols-[minmax(96px,auto)_auto_minmax(0,1fr)]"
                  >
                    <code className="font-mono text-[12.5px] font-medium text-[var(--lg-text)] break-all bg-transparent border-0 p-0">
                      {row.name}
                    </code>
                    <span className="inline-flex w-fit items-center rounded-[6px] bg-[var(--lg-tile)] px-2 py-[2px] font-mono text-[11px] text-[var(--lg-text-2)] whitespace-nowrap">
                      {row.badge}
                    </span>
                    <span className="col-span-2 text-[12.5px] leading-[1.55] text-[var(--lg-text-2)] sm:col-span-1">
                      {row.description ?? '—'}
                    </span>
                  </div>
                ))}
              </div>
            ) : operation.requestBody?.exampleJson ? (
              <pre className="nextstian-openapi-code">
                <code>{operation.requestBody.exampleJson}</code>
              </pre>
            ) : (
              <p className="py-2 text-[12.5px] text-[var(--lg-text-3)]">无请求参数</p>
            )}
          </div>

          {/* Right column: Response status tabs + JSON preview */}
          <div className="min-w-0 p-4 sm:p-5">
            {activeResponse ? (
              <>
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-[12.5px] font-semibold tracking-[-0.01em] text-[var(--lg-text)]">
                    <span
                      className={`inline-block h-2 w-2 shrink-0 rounded-full ${getStatusDotClass(
                        activeResponse.status,
                      )}`}
                      aria-hidden="true"
                    />
                    <span>
                      {activeResponse.status}
                      {activeResponse.statusText ? ` ${activeResponse.statusText}` : ''} ·{' '}
                      {responseKindLabel}
                    </span>
                  </div>

                  {operation.responses.length > 1 && (
                    <div
                      className="inline-flex items-center gap-1 rounded-full border border-[var(--lg-hairline)] bg-[var(--lg-track)] p-[2px]"
                      role="tablist"
                      aria-label="响应状态码"
                    >
                      {operation.responses.map((resp) => {
                        const isActive = resp.status === activeResponse.status;
                        return (
                          <button
                            key={resp.status}
                            type="button"
                            role="tab"
                            aria-selected={isActive}
                            onClick={() => setSelectedStatus(resp.status)}
                            className={`rounded-full px-2 py-[2px] font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                              isActive
                                ? 'bg-[var(--lg-sheet)] text-[var(--lg-text)] shadow-xs'
                                : 'text-[var(--lg-text-3)] hover:text-[var(--lg-text)]'
                            }`}
                          >
                            {resp.status}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {activeResponse.description && (
                  <p className="mb-2.5 text-[12px] text-[var(--lg-text-2)]">
                    {activeResponse.description}
                  </p>
                )}

                {activeResponse.exampleJson ? (
                  <pre className="nextstian-openapi-code">
                    <code>{activeResponse.exampleJson}</code>
                  </pre>
                ) : activeResponse.fields.length > 0 ? (
                  <div className="divide-y divide-[var(--lg-hairline)] rounded-[12px] border border-[var(--lg-hairline)] bg-[var(--lg-code-bg)] px-3.5 py-1.5">
                    {activeResponse.fields.map((field) => (
                      <div
                        key={field.name}
                        className="flex flex-wrap items-baseline justify-between gap-2 py-2 text-[12px]"
                      >
                        <code className="font-mono font-medium text-[var(--lg-text)] bg-transparent border-0 p-0">
                          {field.name}
                        </code>
                        <span className="font-mono text-[11px] text-[var(--lg-text-3)]">
                          {field.type}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="nextstian-openapi-code text-[var(--lg-text-3)]">
                    {activeResponse.description || 'Empty response body'}
                  </div>
                )}
              </>
            ) : (
              <div className="text-[12.5px] text-[var(--lg-text-3)]">未定义响应结构</div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export function OpenAPIBlock({
  spec,
  parseError,
  title,
  defaultExpanded,
  className,
  serverOperations,
}: OpenAPIBlockProps): ReactElement {
  const [complete, setComplete] = useState(serverOperations === undefined);
  useEffect(() => {
    if (!complete) startTransition(() => setComplete(true));
  }, [complete]);
  const skipped = !complete && serverOperations === 0;
  const parsed = useMemo(
    () =>
      skipped ? null : parseError ? { ok: false as const, error: parseError } : safeParseOpenApiSpec(spec),
    [spec, parseError, skipped],
  );
  const [selectedServerIdx, setSelectedServerIdx] = useState(0);
  const [copiedSource, setCopiedSource] = useState(false);

  const handleCopySource = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(spec);
      setCopiedSource(true);
      toast.success('已复制 OpenAPI 源码');
      window.setTimeout(() => setCopiedSource(false), 1800);
    } catch {
      toast.error('复制失败，请检查剪贴板权限');
    }
  }, [spec]);

  if (!parsed) {
    return (
      <div
        className={`nextstian-openapi-block${className ? ` ${className}` : ''}`}
        data-openapi-block="true"
        data-openapi-deferred="true"
      >
        <div className="nextstian-openapi-meta">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[13px] font-semibold text-[var(--lg-text)]">
              {title ?? 'OpenAPI Specification'}
            </span>
            <span className="nextstian-mermaid-badge">OpenAPI</span>
          </div>
        </div>
        <div className="px-5 py-6 text-center text-[13px] text-[var(--lg-text-3)]" role="status">
          内容较大，正在浏览器中渲染…
        </div>
      </div>
    );
  }

  if (!parsed.ok) {
    return (
      <div
        className={`nextstian-openapi-block${className ? ` ${className}` : ''}`}
        data-openapi-block="true"
        data-openapi-fallback="true"
      >
        <div className="nextstian-openapi-meta">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-[13px] font-semibold text-[var(--lg-text)]">
              {title ?? 'OpenAPI Specification'}
            </span>
            <span className="nextstian-mermaid-badge">OpenAPI</span>
          </div>
          <button
            type="button"
            onClick={handleCopySource}
            aria-label="复制源码"
            className="nextstian-openapi-curl-btn"
          >
            {copiedSource ? <Check size={13} strokeWidth={2} /> : <Copy size={13} strokeWidth={1.85} />}
            <span>{copiedSource ? '已复制' : '复制源码'}</span>
          </button>
        </div>

        <div className="flex flex-col gap-2.5 p-4">
          <div className="nextstian-mermaid-error" role="alert">
            <AlertTriangle size={14} strokeWidth={1.85} className="shrink-0" />
            <span className="min-w-0 break-words">OpenAPI 规范解析失败：{parsed.error}</span>
          </div>
          <pre className="nextstian-openapi-code">
            <code>{spec}</code>
          </pre>
        </div>
      </div>
    );
  }

  const normalized = parsed.spec;
  const displayTitle = title?.trim() || normalized.info.title;
  const activeServer = normalized.servers[selectedServerIdx] ?? normalized.servers[0];
  const hasExplicitMeta = Boolean(
    title?.trim() ||
      (normalized.info.title && normalized.info.title !== 'API Reference') ||
      normalized.info.version ||
      normalized.servers.length > 0 ||
      normalized.operations.length > 1,
  );
  const singleEndpoint = normalized.operations.length === 1;
  const shownOperations = complete ? normalized.operations : normalized.operations.slice(0, serverOperations);
  const pendingCount = normalized.operations.length - shownOperations.length;

  return (
    <div
      className={`nextstian-openapi-block${className ? ` ${className}` : ''}`}
      data-openapi-block="true"
    >
      {hasExplicitMeta && (
        <div className="nextstian-openapi-meta">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--lg-text)]">
              {displayTitle}
            </span>
            {normalized.info.version && (
              <span className="lg-chip font-mono">v{normalized.info.version}</span>
            )}
            {activeServer && (
              <span className="inline-flex max-w-full items-center gap-1.5 rounded-[7px] border border-[var(--lg-hairline)] bg-[var(--lg-surface-subtle)] px-2 py-[2px] font-mono text-[11px] text-[var(--lg-text-2)]">
                <Server size={11.5} strokeWidth={1.8} className="shrink-0 text-[var(--lg-text-3)]" />
                {normalized.servers.length > 1 ? (
                  <select
                    aria-label="Base Server URL"
                    value={selectedServerIdx}
                    onChange={(event) => setSelectedServerIdx(Number(event.target.value))}
                    className="bg-transparent font-mono text-[11px] text-[var(--lg-text-2)] outline-none cursor-pointer"
                  >
                    {normalized.servers.map((srv, idx) => (
                      <option key={`${srv.url}-${idx}`} value={idx}>
                        {srv.url}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="truncate">{activeServer.url}</span>
                )}
              </span>
            )}
            {normalized.externalDocs && isSafeOpenApiUrl(normalized.externalDocs.url) && (
              <a
                href={normalized.externalDocs.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[11.5px] text-[var(--lg-text-2)] underline-offset-2 hover:text-[var(--lg-text)] hover:underline"
              >
                <span>{normalized.externalDocs.description ?? '文档'}</span>
                <ExternalLink size={11} strokeWidth={1.8} />
              </a>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span className="nextstian-mermaid-badge">OpenAPI {normalized.specVersion}</span>
          </div>
        </div>
      )}

      {normalized.info.description && (
        <div className="border-b border-[var(--lg-hairline)] px-4 py-2.5 text-[12.5px] leading-relaxed text-[var(--lg-text-2)] sm:px-5">
          {normalized.info.description}
        </div>
      )}

      {normalized.operations.length === 0 ? (
        <div className="px-5 py-6 text-center text-[13px] text-[var(--lg-text-3)]">
          当前 OpenAPI 规范未包含可展示的端点定义
        </div>
      ) : (
        <div className="divide-y divide-[var(--lg-hairline)]">
          {shownOperations.map((op, index) => (
            <OperationCard
              key={`${op.method}-${op.path}-${index}`}
              operation={op}
              serverUrl={op.serverSelectable ? activeServer?.url : undefined}
              initialExpanded={
                defaultExpanded === true
                  ? true
                  : defaultExpanded === false
                    ? false
                    : index === 0
              }
              singleEndpoint={singleEndpoint}
            />
          ))}
          {pendingCount > 0 && (
            <div
              className="px-5 py-4 text-center text-[13px] text-[var(--lg-text-3)]"
              role="status"
              data-openapi-deferred="true"
            >
              内容较大，其余 {pendingCount} 个端点正在浏览器中渲染…
            </div>
          )}
        </div>
      )}
    </div>
  );
}
