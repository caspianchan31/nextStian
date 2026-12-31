'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import NumberFlow from '@number-flow/react';
import { Check, Copy, Eye, EyeOff, Play } from 'lucide-react';
import { toast } from 'sonner';
import { copyText } from '@/lib/client/api';
import { getPlaygroundKey, setPlaygroundKey } from '@/lib/client/key-store';
import {
  DEFAULT_SPACE_SLUG,
  fetchSpaces,
  setRememberedSpace,
  useRememberedSpace,
  type SpaceNavItem,
} from '@/lib/client/spaces';
import { refreshStats, useStats } from '@/lib/client/stats';
import { TOOL_CATALOG } from '@/lib/mcp/tool-names';
import { GlassTooltip, PrimaryActionButton, SegmentedControl } from './ui/liquid-primitives';
import { ModalDialog } from './ui/modal-dialog';

type ToolName = (typeof TOOL_CATALOG)[number]['name'];
const PLAYGROUND_TOOLS = TOOL_CATALOG;

const SANDBOX_PATH = 'sandbox/hello';
const SANDBOX_DOC_PATH = `${SANDBOX_PATH}.mdx`;
const SANDBOX_BATCH_PATH = 'sandbox/batch-demo.mdx';

/** Tools that change pages or the tree. An asset upload leaves every page as it is. */
const PAGE_WRITE_TOOLS = new Set<ToolName>(
  TOOL_CATALOG.filter((item) => item.scope !== 'read' && item.name !== 'create_asset_upload').map(
    (item) => item.name,
  ),
);

const WRITE_EFFECTS: Partial<Record<ToolName, string>> = {
  create_doc: '会在沙盒以外新建页面。',
  patch_section: '指定章节的内容会被修改。',
  replace_doc: '整页内容（包括标题和属性）会被参数里的内容覆盖。',
  update_frontmatter: '页面的标题、描述等属性会被修改。',
  batch_write: '批量操作会一次写入下列页面。',
  restore_revision: '页面内容会换成旧版本。',
  move_doc: '页面的链接或位置会改变。',
  reorder_tree: '目录顺序会改变。',
  delete_doc: '页面会被删除。',
};

const SCOPE_DOTS = {
  read: 'bg-[#34C759] dark:bg-[#30D158]',
  write: 'bg-[#F59E0B] dark:bg-[#FF9F0A]',
  tree: 'bg-[#71717A]',
  delete: 'bg-[#FF3B30] dark:bg-[#FF453A]',
  admin: 'bg-[#71717A]',
} as const;

interface Target {
  path: string;
  url: string;
  version: number;
  title?: string;
  heading?: string;
}

function normalizeRelativePath(rawPath: string): string {
  return rawPath.trim().replace(/^\/+|\/+$/g, '') || 'index.mdx';
}

function cleanHeading(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/\s*\[#([^\]]+)\]\s*$/, '').trim();
  return cleaned || undefined;
}

function extractFirstHeadingFromMarkdown(source: string): string | undefined {
  const withoutFrontmatter = source.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '');
  const match = /^#{1,6}[ \t]+(.+?)[ \t]*$/m.exec(withoutFrontmatter);
  return cleanHeading(match?.[1]);
}

function extractHeadingFromUnfoldedRpc(toolName: string, unfolded: any): string | undefined {
  const content = unfolded?.result?.content;
  if (!Array.isArray(content)) return undefined;
  for (const item of content) {
    const payload = item?.json;
    if (!payload || typeof payload !== 'object') continue;
    if (toolName === 'get_doc_outline' && Array.isArray(payload.outline)) {
      const first = payload.outline.find(
        (entry: unknown) =>
          entry &&
          typeof entry === 'object' &&
          (typeof (entry as { title?: unknown }).title === 'string' ||
            typeof (entry as { id?: unknown }).id === 'string'),
      ) as { title?: string; id?: string } | undefined;
      const found = cleanHeading(first?.title) ?? cleanHeading(first?.id);
      if (found) return found;
    }
    if (toolName === 'read_doc' && typeof payload.content === 'string') {
      const found = extractFirstHeadingFromMarkdown(payload.content);
      if (found) return found;
    }
  }
  return undefined;
}

function renamedRelativePath(relPath: string): string {
  if (/\.mdx?$/i.test(relPath)) {
    return relPath.replace(/(\.mdx?)$/i, '-renamed$1');
  }
  return `${relPath}-renamed.mdx`;
}

function isSandboxPath(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const segments = value.replace(/^\/+|\/+$/g, '').replace(/^content\/docs\//, '').split('/');
  return segments[0] === 'sandbox' && !segments.includes('..');
}

/**
 * Targets outside `sandbox/` that a tool call would change. Anything that cannot be proven to stay
 * inside the sandbox of an explicitly named space is listed, so the caller asks first.
 */
export function realPageWriteTargets(name: ToolName, args: Record<string, unknown>): string[] {
  if (!PAGE_WRITE_TOOLS.has(name)) return [];
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const targets = new Set<string>();
  const check = (space: string, path: unknown, hasParent = false) => {
    if (space && isSandboxPath(path) && !hasParent) return;
    const shown = text(path) || (hasParent ? '（父页面下的新页面）' : '（由服务器生成路径）');
    targets.add(`${space || '（未指定空间）'} / ${shown}`);
  };
  const space = text(args.space);

  if (name === 'batch_write') {
    const operations = Array.isArray(args.operations) ? args.operations : [];
    if (operations.length === 0) check(space, undefined);
    for (const operation of operations) {
      const item = (operation ?? {}) as Record<string, unknown>;
      check(text(item.space) || space, item.path, Boolean(item.parentId));
    }
  } else if (name === 'move_doc') {
    if (!space || !isSandboxPath(args.from) || !isSandboxPath(args.to) || args.parentId !== undefined) {
      targets.add(`${space || '（未指定空间）'} / ${text(args.from) || '?'} → ${text(args.to) || '?'}`);
    }
  } else if (name === 'reorder_tree') {
    if (!space || !isSandboxPath(args.folder)) {
      targets.add(`${space || '（未指定空间）'} / ${text(args.folder) || '（空间根目录）'}`);
    }
  } else {
    check(space, args.path, name === 'create_doc' && Boolean(args.parentId));
  }
  return [...targets];
}

/**
 * `doc` is the page the user picked. Without one, read tools use the space home and write tools
 * stay in `sandbox/`.
 */
export function buildPlaygroundTemplate(
  name: ToolName,
  doc: Target | undefined,
  spaceSlug: string,
  resolvedHeading?: string,
): Record<string, unknown> {
  const space = spaceSlug.trim() || DEFAULT_SPACE_SLUG;
  const sandboxed = !doc && PAGE_WRITE_TOOLS.has(name);
  const path = normalizeRelativePath(doc?.path ?? (sandboxed ? SANDBOX_DOC_PATH : 'index.mdx'));
  const heading =
    cleanHeading(resolvedHeading) ??
    cleanHeading(doc?.heading) ??
    cleanHeading(doc?.title) ??
    (sandboxed ? '问候' : 'Overview');
  const version = doc?.version ?? 1;
  const docUrl = doc?.url ?? `/docs/${space}`;
  const folder = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  const described = sandboxed || path === SANDBOX_DOC_PATH ? SANDBOX_BATCH_PATH : path;

  const templates: Record<ToolName, Record<string, unknown>> = {
    get_tree: { space },
    get_doc_outline: { space, path },
    read_doc: { space, path },
    read_section: { space, path, heading },
    search_docs: { space, query: '乐观锁', limit: 5 },
    list_pages: { space },
    get_page: { space, url: docUrl },
    list_revisions: { space, path },
    list_proposals: { space, status: 'pending' },
    create_doc: { space, path: SANDBOX_PATH, title: 'Hello', content: '## 问候\n\n来自 MCP 演练台。' },
    patch_section: {
      space,
      path,
      heading,
      content: '通过 MCP 演练台追加的一行。',
      mode: 'append',
      expectedVersion: version,
    },
    replace_doc: { space, path, content: '---\ntitle: 新标题\n---\n\n正文', expectedVersion: version },
    update_frontmatter: { space, path, set: { description: '由 MCP 更新的描述' }, expectedVersion: version },
    batch_write: {
      space,
      summary: '来自 MCP 演练台的原子批量写入',
      operations: [
        {
          action: 'create_doc',
          path: SANDBOX_BATCH_PATH,
          title: 'Batch Demo',
          content: '## 概览\n\n通过 batch_write 原子创建。',
        },
        {
          action: 'patch_section',
          path: SANDBOX_BATCH_PATH,
          heading: '\u6982\u89c8',
          mode: 'append',
          content: '\nContinued from Playground.',
          expectedVersion: 1,
        },
        {
          action: 'update_frontmatter',
          path: described,
          set: { description: '通过 batch_write 原子更新描述' },
          expectedVersion: described === SANDBOX_BATCH_PATH ? 2 : version,
        },
      ],
    },
    restore_revision: { space, path, version: Math.max(1, version - 1), expectedVersion: version },
    move_doc: { space, from: path, to: renamedRelativePath(path) },
    reorder_tree: {
      space,
      folder,
      pages: ['...'],
    },
    delete_doc: { space, path: SANDBOX_PATH },
    create_asset_upload: { space, filename: 'diagram.png' },
    list_assets: { space },
  };
  return templates[name];
}

/** Enough of a key to tell which one it is, safe to show on a shared screen. */
const maskKey = (value: string) => (value.length > 11 ? `${value.slice(0, 11)}••••` : '••••');

/** A Streamable HTTP response is either JSON or a short SSE stream. */
async function readRpc(response: Response): Promise<unknown> {
  const text = await response.text();
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    const data = text
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    return JSON.parse(data.at(-1) ?? 'null');
  }
  return text ? JSON.parse(text) : null;
}

/** Tool results carry JSON as text; unfold it so it reads as JSON. */
function unfold(payload: any) {
  const content = payload?.result?.content;
  if (!Array.isArray(content)) return payload;
  return {
    ...payload,
    result: {
      ...payload.result,
      content: content.map((item: { type: string; text?: string }) => {
        try {
          return { type: item.type, json: JSON.parse(item.text ?? '') };
        } catch {
          return item;
        }
      }),
    },
  };
}

export function Playground({ initialSpaces = [] }: { initialSpaces?: SpaceNavItem[] } = {}) {
  const router = useRouter();
  const rememberedSpace = useRememberedSpace();
  const [spaces, setSpaces] = useState<SpaceNavItem[]>(initialSpaces);
  const [spaceSlug, setSpaceSlug] = useState<string>(rememberedSpace || DEFAULT_SPACE_SLUG);
  const stats = useStats(spaceSlug);
  const [key, setKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [tool, setTool] = useState<ToolName>('get_tree');
  const [readPath, setReadPath] = useState('mcp/overview.mdx');
  const [writePath, setWritePath] = useState('');
  const [pendingWrite, setPendingWrite] = useState<{ body: unknown; tool: ToolName; targets: string[] } | null>(
    null,
  );
  const [outlineHeadings, setOutlineHeadings] = useState<Record<string, string>>({});
  const [args, setArgs] = useState('{}');
  const [result, setResult] = useState('');
  const [status, setStatus] = useState<number | null>(null);
  const [latencyMs, setLatencyMs] = useState<number>(0);
  const [copiedResult, setCopiedResult] = useState(false);
  const [showEnvelope, setShowEnvelope] = useState(false);
  const [connectTab, setConnectTab] = useState<'claude' | 'cursor'>('claude');
  const [copiedConnect, setCopiedConnect] = useState(false);
  const [origin, setOrigin] = useState('http://127.0.0.1:3000');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setKey(getPlaygroundKey());
    setOrigin(window.location.origin);
    const paramSpace = new URLSearchParams(window.location.search).get('space')?.trim().toLowerCase();
    if (paramSpace) {
      setSpaceSlug(paramSpace);
      setRememberedSpace(paramSpace);
    }
  }, []);

  useEffect(() => {
    if (rememberedSpace && rememberedSpace !== spaceSlug) {
      setSpaceSlug(rememberedSpace);
    }
  }, [rememberedSpace]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    let active = true;
    fetchSpaces()
      .then((list) => {
        if (!active || !Array.isArray(list) || list.length === 0) return;
        setSpaces(
          list.map((s) => ({
            id: s.id,
            slug: s.slug,
            name: s.name,
            description: s.description,
            visibility: s.visibility,
            allowMcpWrite: s.allowMcpWrite,
            myRole: s.myRole,
            canManage: s.canManage,
          })),
        );
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const selectableSpaces = useMemo(() => {
    if (spaces.length > 0) return spaces;
    return [
      {
        id: 'space_main',
        slug: DEFAULT_SPACE_SLUG,
        name: 'Main',
        description: '',
        visibility: 'public' as const,
        allowMcpWrite: true,
        myRole: null,
        canManage: false,
      },
    ];
  }, [spaces]);

  const writing = PAGE_WRITE_TOOLS.has(tool);
  const pickedDoc = writePath ? stats?.docs.find((item) => item.path === writePath) : undefined;
  const doc = writing
    ? (pickedDoc ?? stats?.docs.find((item) => item.path === SANDBOX_DOC_PATH))
    : (stats?.docs.find((item) => item.path === readPath) ?? stats?.docs[0]);
  const currentTool = PLAYGROUND_TOOLS.find((item) => item.name === tool) ?? PLAYGROUND_TOOLS[0];
  const activeDocKey = doc ? `${spaceSlug}:${doc.path}` : null;
  const resolvedHeading = activeDocKey ? outlineHeadings[activeDocKey] : undefined;

  const templateKey = JSON.stringify(
    buildPlaygroundTemplate(tool, doc && { ...doc, version: 1 }, spaceSlug, resolvedHeading),
  );

  useEffect(() => {
    setArgs(JSON.stringify(buildPlaygroundTemplate(tool, doc, spaceSlug, resolvedHeading), null, 2));
  }, [tool, templateKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (
      (tool !== 'read_section' && tool !== 'patch_section') ||
      !doc ||
      !activeDocKey ||
      resolvedHeading ||
      cleanHeading(doc.heading) ||
      !key.trim()
    ) {
      return;
    }

    const controller = new AbortController();
    const targetPath = doc.path;
    const targetSpace = spaceSlug;
    fetch('/api/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${key.trim()}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_doc_outline', arguments: { space: targetSpace, path: targetPath } },
      }),
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) return;
        const payload = await readRpc(response);
        const found = extractHeadingFromUnfoldedRpc('get_doc_outline', unfold(payload));
        if (found) {
          setOutlineHeadings((prev) =>
            prev[activeDocKey] === found ? prev : { ...prev, [activeDocKey]: found },
          );
        }
      })
      .catch(() => undefined);

    return () => {
      controller.abort();
    };
  }, [tool, doc, activeDocKey, resolvedHeading, key, spaceSlug]);

  useEffect(() => {
    if (!doc || tool === 'batch_write') return;
    setArgs((value) =>
      value.replace(/("expectedVersion"\s*:\s*)\d+/, (_match, prefix: string) => `${prefix}${doc.version}`),
    );
  }, [doc?.version]); // eslint-disable-line react-hooks/exhaustive-deps

  const { parsed, argsError } = useMemo(() => {
    try {
      const value = JSON.parse(args);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { parsed: null, argsError: '需为 JSON 对象' };
      }
      return { parsed: value as Record<string, unknown>, argsError: null };
    } catch {
      return { parsed: null, argsError: 'JSON 语法错误' };
    }
  }, [args]);

  const argLines = useMemo(() => Math.max(1, args.split(/\r?\n/).length), [args]);
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: parsed } };

  const mcpUrl = `${origin}/api/mcp`;
  const connectSnippet = (token: string) =>
    connectTab === 'claude'
      ? `claude mcp add --transport http nextstian ${mcpUrl} --header "Authorization: Bearer ${token || '$NEXTSTIAN_API_KEY'}"`
      : JSON.stringify(
          {
            mcpServers: {
              nextstian: {
                url: mcpUrl,
                headers: { Authorization: `Bearer ${token || '${env:NEXTSTIAN_API_KEY}'}` },
              },
            },
          },
          null,
          2,
        );

  async function send(body: unknown, label: string) {
    setBusy(true);
    const start = performance.now();
    try {
      const response = await fetch('/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${key.trim()}`,
        },
        body: JSON.stringify(body),
      });
      const payload = (await readRpc(response)) as any;
      const unfolded = unfold(payload);
      const elapsed = Math.max(1, Math.round(performance.now() - start));
      setLatencyMs(elapsed);
      setStatus(response.status);
      setResult(JSON.stringify(unfolded, null, 2));
      if (!response.ok) toast.error(`HTTP ${response.status}`, { description: payload?.message });
      else if (payload?.error || payload?.result?.isError) {
        toast.error('调用被拒绝', { description: payload?.error?.message ?? '详情见返回结果' });
      } else {
        const discovered = extractHeadingFromUnfoldedRpc(label, unfolded);
        if (discovered && parsed && typeof parsed.path === 'string') {
          const targetSpace =
            typeof parsed.space === 'string' && parsed.space.trim() ? parsed.space.trim() : spaceSlug;
          const targetKey = `${targetSpace}:${normalizeRelativePath(parsed.path)}`;
          setOutlineHeadings((prev) =>
            prev[targetKey] === discovered ? prev : { ...prev, [targetKey]: discovered },
          );
        }
        toast.success(`MCP 调用成功 · ${label} · ${elapsed} ms`);
      }
      await refreshStats(spaceSlug);
      router.refresh();
    } catch (error) {
      toast.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function execute() {
    if (!key || !parsed || busy) return;
    const targets = realPageWriteTargets(tool, parsed);
    if (targets.length > 0) setPendingWrite({ body: request, tool, targets });
    else void send(request, tool);
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {/* Compact single-row connection bar (Design Master 04 + v0.3 Space Selector) */}
      <div className="flex flex-wrap items-center gap-2.5 border-b border-[var(--lg-hairline)] px-5 pb-5 sm:px-7">
        <div className="relative min-w-[230px] flex-1 max-w-[320px]">
          <input
            id="pg-api-key"
            aria-label="Bearer API Key"
            type={showKey ? 'text' : 'password'}
            autoComplete="off"
            className="lg-input lg-mono !pe-9"
            placeholder="sk_doc_…（仅存本页内存）"
            value={key}
            onChange={(event) => {
              setKey(event.target.value);
              setPlaygroundKey(event.target.value);
            }}
          />
          <button
            type="button"
            aria-label={showKey ? '隐藏 Key' : '显示 Key'}
            className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1 text-[var(--lg-text-3)] hover:text-[var(--lg-text)]"
            onClick={() => setShowKey((v) => !v)}
          >
            {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </button>
        </div>

        <select
          aria-label="目标知识空间"
          className="lg-input lg-mono !w-auto max-w-[190px]"
          value={spaceSlug}
          onChange={(event) => {
            const next = event.target.value;
            setSpaceSlug(next);
            setWritePath('');
            setRememberedSpace(next);
          }}
        >
          {selectableSpaces.map((item) => (
            <option key={item.id} value={item.slug}>
              {item.slug}
            </option>
          ))}
        </select>

        <select
          aria-label="目标文档"
          className="lg-input !w-auto max-w-[240px]"
          value={writing ? (pickedDoc?.path ?? '') : (doc?.path ?? '')}
          disabled={!stats || stats.docs.length === 0}
          onChange={(event) => (writing ? setWritePath : setReadPath)(event.target.value)}
        >
          {writing && <option value="">沙盒 sandbox/（默认）</option>}
          {stats && stats.docs.length > 0 ? (
            stats.docs.map((item) => (
              <option key={item.path} value={item.path}>
                {item.path} (v{item.version})
              </option>
            ))
          ) : writing ? null : (
            <option value="">该空间暂无文档</option>
          )}
        </select>

        <GlassTooltip label="向 /api/mcp 发起 tools/list 探活">
          <button
            type="button"
            className="lg-btn !h-[38px]"
            disabled={busy || !key}
            onClick={() => send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'tools/list')}
          >
            tools/list
          </button>
        </GlassTooltip>

        {!key && (
          <Link
            href="/keys"
            className="ms-auto text-[12px] font-medium text-[var(--lg-text-2)] underline decoration-[var(--lg-border-strong)] underline-offset-4 hover:text-[var(--lg-text)]"
          >
            去签发 API Key →
          </Link>
        )}
      </div>

      {/* Architectural 2-column split separated by 1px hairline (Design Master 04) */}
      <div className="grid min-h-[520px] flex-1 divide-y divide-[var(--lg-hairline)] lg:grid-cols-[264px_minmax(0,1fr)] lg:divide-x lg:divide-y-0">
        {/* Left: Available Tools */}
        <div className="flex flex-col p-5">
          <div className="mb-3 px-2 text-[12.5px] font-semibold text-[var(--lg-text)]">
            可用 Tools · {PLAYGROUND_TOOLS.length}
          </div>
          <div className="flex max-h-[540px] flex-col gap-0.5 overflow-y-auto pe-0.5">
            {PLAYGROUND_TOOLS.map((item) => {
              const active = tool === item.name;
              return (
                <button
                  key={item.name}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    setTool(item.name);
                    setWritePath('');
                  }}
                  className={`flex cursor-pointer items-center justify-between gap-2 rounded-[10px] border px-3 py-2 text-start transition-all focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--lg-focus-ring)] ${
                    active
                      ? 'border-[var(--lg-border)] bg-[var(--lg-surface-elevated)] text-[var(--lg-text)] shadow-[var(--lg-shadow-xs)]'
                      : 'border-transparent bg-transparent text-[var(--lg-text-2)] hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)]'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <span className={`h-2 w-2 shrink-0 rounded-full ${SCOPE_DOTS[item.scope]}`} />
                    <span className={`lg-mono truncate text-[12.5px] ${active ? 'font-semibold' : ''}`}>
                      {item.name}
                    </span>
                  </span>
                  <span className="text-[11px] text-[var(--lg-text-3)]">{item.scope}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Right: Parameters + JSON Response + Quick Connect */}
        <div className="flex min-w-0 flex-col gap-5 p-5 pb-10 sm:p-6 sm:pb-12">
          {/* Tool Header & Actions */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <span className="lg-mono text-[15px] font-bold text-[var(--lg-text)]">{currentTool.name}</span>
              <span className="inline-flex items-center gap-1.5 text-[12px] text-[var(--lg-text-3)]">
                <span className={`h-1.5 w-1.5 rounded-full ${SCOPE_DOTS[currentTool.scope]}`} />
                {currentTool.scope}
              </span>
              <span className="lg-chip lg-mono !rounded-full !px-2 !py-0 !text-[10.5px]">
                {spaceSlug}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {argsError && (
                <span className="lg-chip" data-tone="red">
                  {argsError}
                </span>
              )}
              <button
                type="button"
                className="lg-btn lg-btn-sm"
                onClick={() => setShowEnvelope((v) => !v)}
              >
                {showEnvelope ? '隐藏 RPC' : 'RPC 包络'}
              </button>
              <PrimaryActionButton
                loading={busy}
                disabled={!key || !parsed}
                className="lg-btn-sm !h-[32px]"
                onClick={execute}
              >
                <Play className="h-3 w-3 fill-current" />
                <span>执行调用</span>
              </PrimaryActionButton>
            </div>
          </div>

          {/* Parameter JSON Editor with line number gutter (Design Master 04) */}
          <div className="flex overflow-hidden rounded-[12px] border border-[var(--lg-border)] bg-[var(--lg-code-bg)] focus-within:border-[var(--lg-ink)] focus-within:ring-2 focus-within:ring-[var(--lg-focus-ring)]">
            <div
              aria-hidden
              className="lg-mono w-10 shrink-0 select-none border-r border-[var(--lg-hairline)] py-3 pe-2.5 text-end text-[11.5px] leading-[1.65] text-[var(--lg-text-3)]"
            >
              {Array.from({ length: argLines }).map((_, i) => (
                <div key={i}>{i + 1}</div>
              ))}
            </div>
            <textarea
              id="tool-args"
              aria-label="arguments JSON"
              className="lg-mono min-h-[76px] w-full flex-1 resize-y bg-transparent px-3.5 py-3 text-[12.5px] leading-[1.65] text-[var(--lg-text)] outline-none"
              spellCheck={false}
              rows={Math.min(10, Math.max(2, argLines))}
              value={args}
              onChange={(event) => setArgs(event.target.value)}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                  event.preventDefault();
                  execute();
                }
              }}
            />
          </div>

          {writing && (
            <p className="-mt-2.5 text-[12px] text-[var(--lg-text-3)]">
              写类工具默认写到 sandbox/。参数指向其他页面时，执行前会要求确认。
              {!doc && tool !== 'create_doc' && tool !== 'batch_write' && ' 沙盒页面还不存在时，先执行 create_doc。'}
            </p>
          )}

          {showEnvelope && <pre className="lg-code max-h-44">{JSON.stringify(request, null, 2)}</pre>}

          {/* Response Section */}
          <div className="flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span className="text-[13px] font-semibold text-[var(--lg-text)]">响应结果</span>
                {status !== null && (
                  <span
                    className="lg-chip lg-mono"
                    data-tone={status >= 200 && status < 300 ? 'green' : 'red'}
                  >
                    HTTP {status}
                  </span>
                )}
                <span className="lg-mono inline-flex items-baseline gap-0.5 text-[12.5px] text-[var(--lg-text-2)]">
                  <NumberFlow value={latencyMs} className="font-semibold tabular-nums" />
                  <span>ms</span>
                </span>
              </div>

              <button
                type="button"
                className="lg-btn lg-btn-sm"
                disabled={!result}
                onClick={() => {
                  if (!result) return;
                  copyText(result).then(
                    () => {
                      setCopiedResult(true);
                      setTimeout(() => setCopiedResult(false), 1600);
                      toast.success('已复制 JSON 响应');
                    },
                    () => toast.error('复制失败'),
                  );
                }}
              >
                {copiedResult ? (
                  <Check className="h-3.5 w-3.5 text-[var(--lg-green-dot)]" />
                ) : (
                  <Copy className="h-3.5 w-3.5 text-[var(--lg-text-2)]" />
                )}
                {copiedResult ? '已复制' : '复制 JSON'}
              </button>
            </div>

            <pre className="lg-code max-h-[360px] min-h-[190px]" aria-live="polite">
              {result || '// 输入 Bearer API Key 后点击「执行调用」（或 ⌘↵）查看实时 JSON 响应…'}
            </pre>
          </div>

          {/* Subtle Client Quick-Connect Footer */}
          <div className="mt-auto rounded-[12px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-4">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12.5px] font-semibold text-[var(--lg-text)]">客户端一键接入</span>
              <div className="flex items-center gap-2">
                <SegmentedControl
                  value={connectTab}
                  onChange={setConnectTab}
                  layoutId="pg-connect-pill"
                  ariaLabel="选择接入客户端"
                  options={[
                    { id: 'claude', label: 'Claude Code' },
                    { id: 'cursor', label: 'Cursor' },
                  ]}
                />
                <button
                  type="button"
                  className="lg-btn lg-btn-sm"
                  onClick={() =>
                    copyText(connectSnippet(key.trim())).then(
                      () => {
                        setCopiedConnect(true);
                        setTimeout(() => setCopiedConnect(false), 1600);
                        toast.success('已复制接入命令');
                      },
                      () => toast.error('复制失败'),
                    )
                  }
                >
                  {copiedConnect ? (
                    <Check className="h-3.5 w-3.5 text-[var(--lg-green-dot)]" />
                  ) : (
                    <Copy className="h-3.5 w-3.5 text-[var(--lg-text-2)]" />
                  )}
                  {copiedConnect ? '已复制' : '复制'}
                </button>
              </div>
            </div>
            <pre className="lg-code !bg-[var(--lg-sheet)]">{connectSnippet(key.trim() && maskKey(key.trim()))}</pre>
          </div>
        </div>
      </div>

      {pendingWrite && (
        <ModalDialog
          role="alertdialog"
          labelledBy="pg-write-title"
          describedBy="pg-write-body"
          className="max-w-[440px]"
          onClose={() => setPendingWrite(null)}
          onSubmit={() => {
            setPendingWrite(null);
            void send(pendingWrite.body, pendingWrite.tool);
          }}
        >
          <h2 id="pg-write-title" className="text-[17px] font-semibold text-[var(--lg-text)]">
            确认修改真实页面
          </h2>
          <div id="pg-write-body" className="mt-2 flex flex-col gap-3 text-[12.5px] text-[var(--lg-text-2)]">
            <p>
              <span className="lg-mono font-semibold">{pendingWrite.tool}</span> 的目标不在 sandbox/ 里。
              {WRITE_EFFECTS[pendingWrite.tool]}
            </p>
            <ul className="lg-mono flex max-h-40 flex-col gap-1 overflow-y-auto rounded-[10px] bg-[var(--lg-red-soft)] px-3 py-2.5 text-[var(--lg-red)]">
              {pendingWrite.targets.map((target) => (
                <li key={target} className="break-all">
                  {target}
                </li>
              ))}
            </ul>
          </div>
          <div className="mt-5 flex justify-end gap-2.5">
            <button type="button" className="lg-btn" onClick={() => setPendingWrite(null)} data-autofocus>
              返回
            </button>
            <PrimaryActionButton type="submit">仍要执行</PrimaryActionButton>
          </div>
        </ModalDialog>
      )}
    </div>
  );
}
