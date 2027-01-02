'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { motion } from 'motion/react';
import {
  AlertTriangle,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  History,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { parse as parseYaml } from 'yaml';
import { api, ApiError, copyText, formatTime, loadErrorMessage } from '@/lib/client/api';
import {
  registerAssetInsertHandler,
  setAssetDrawerDocumentId,
  uploadAssetFile,
} from '@/lib/client/assets';
import { sourceImageFiles, uploadIntoSource } from '@/lib/client/image-upload';
import {
  editorDraftKey,
  readEditorDraft,
  removeEditorDraft,
  writeEditorDraft,
  type EditorDraft,
} from '@/lib/client/editor-drafts';
import { describeSaveFailure } from '@/lib/client/editor-save-error';
import { editInPlace, noteOwnWrite } from '@/lib/client/edit-in-place';
import { pageLink } from '@/lib/client/page-tree';
import { DEFAULT_SPACE_SLUG, extractSpaceFromPathname, fetchSpace } from '@/lib/client/spaces';
import { refreshStats, useStats } from '@/lib/client/stats';
import { leavesPage, useUnsavedGuard } from '@/lib/client/unsaved-guard';
import { BUILT_IN_TEMPLATES, referencesAssets, spaceTemplates, templateBody } from '@/lib/docs/templates';
import type { BlockEditorHandle } from './block-editor';
import { mayLeaveBlocks, removedQuestion } from '@/lib/editor/leave';
import { isSaveShortcut } from '@/lib/editor/shortcuts';
import { foldableFrontmatter, hiddenLineCount } from '@/lib/editor/frontmatter-fold';
import { ConflictDialog } from './collab/conflict-dialog';
import { DiffViewer } from './diff-viewer';
import { EditorPreview, type RenderPreview } from './editor-preview';
import { RealtimeBar, useRealtimeRoom, type RoomEnd } from './realtime-room';
import {
  APPLE_SPRING,
  GlassTooltip,
  PrimaryActionButton,
  SegmentedControl,
} from './ui/liquid-primitives';
import { LoadError } from './load-error';
import { isVideoMarkup } from '@/lib/editor/video-markup';

const BlockEditor = dynamic(() => import('./block-editor').then((module) => module.BlockEditor), {
  ssr: false,
  loading: () => <div className="ns-blocks-loading">正在载入块编辑…</div>,
});

interface Actor {
  type: 'user' | 'api_key' | 'system';
  id?: string | null;
  name: string;
  keyId?: string;
}
interface DocInfo {
  path: string;
  url: string;
  title: string;
  description?: string;
  docId?: string;
  parentId?: string | null;
  version: number;
}
interface DeletedDoc {
  path: string;
  version: number;
}
interface Doc extends DocInfo {
  content: string;
}
interface Revision {
  version: number;
  path: string;
  action: string;
  actor: Actor;
  timestamp: string;
  summary: string;
}

type ViewMode = 'edit' | 'blocks' | 'split' | 'preview';

/* One id, so a later success can take the refusal away. */
const SAVE_REFUSED_TOAST = 'editor-save-refused';
/** Pause in typing after which the draft is written to the page. */
export const AUTOSAVE_DELAY_MS = 1500;
/* Browsers refuse `keepalive` bodies above 64 KiB. */
const KEEPALIVE_LIMIT = 60_000;

/**
 * Why autosave stopped. `content` is what could not be saved: only a new edit tries again,
 * except after a lost answer or a server error, which are retried (`retry` counts the attempts).
 */
type SaveIssue =
  | { kind: 'conflict'; missing: boolean; currentVersion?: number }
  | { kind: 'confirm'; content: string }
  | { kind: 'error'; message: string; content: string; retry: number | null };

export type SaveState = 'saved' | 'pending' | 'saving' | 'error' | 'conflict';

const SAVE_STATE_LABELS: Record<SaveState, string> = {
  saved: '已保存',
  pending: '有改动',
  saving: '保存中…',
  error: '保存失败',
  conflict: '有冲突，未保存',
};

/** What a save sent, so its answer can be applied to whatever was typed meanwhile. */
interface SentDraft {
  draft: string;
  title: string;
  description: string;
  metadata: boolean;
}

/** End of a top-level key: folded and block values continue on indented or blank lines. */
function frontmatterKeyEnd(lines: readonly string[], start: number): number {
  let end = start + 1;
  while (end < lines.length && /^(?:\s|$)/.test(lines[end])) end += 1;
  while (end > start + 1 && lines[end - 1].trim() === '') end -= 1;
  return end;
}

/** `undefined` when the key is absent, `null` while its value cannot be parsed. */
function readFrontmatterValue(lines: readonly string[], key: 'title' | 'description'): string | null | undefined {
  const start = lines.findIndex((line) => new RegExp(`^${key}\\s*:`).test(line));
  if (start < 0) return undefined;
  try {
    const block = lines.slice(start, frontmatterKeyEnd(lines, start)).join('\n');
    const value = (parseYaml(block, { maxAliasCount: 0 }) as Record<string, unknown>)[key];
    return value == null ? '' : String(value);
  } catch {
    return null;
  }
}

export function parseEditorFrontmatter(source: string): {
  title?: string | null;
  description?: string | null;
  body: string;
} {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n*/.exec(source);
  if (!match) return { body: source };
  const lines = match[1].split(/\r?\n/);
  return {
    title: readFrontmatterValue(lines, 'title'),
    description: readFrontmatterValue(lines, 'description'),
    body: source.slice(match[0].length),
  };
}

export function comparableDocumentUrl(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

/** Inserts at the selection; a caret inside the frontmatter block appends to the end instead. */
export function insertEditorMarkdown(source: string, markdown: string, start: number, end: number) {
  const bodyStart = /^---\r?\n[\s\S]*?\r?\n---(\r?\n|$)/.exec(source)?.[0].length ?? 0;
  if (start < bodyStart) {
    const head = source === '' || source.endsWith('\n') ? source : `${source}\n`;
    return { value: `${head}${markdown}\n`, caret: head.length + markdown.length };
  }
  if (isVideoMarkup(markdown)) {
    /* A video is a block: blank lines around it keep it out of the paragraph at the caret. */
    const before = source.slice(0, start);
    const after = source.slice(end);
    const lead = before === '' || /\n[ \t]*\n$/.test(before) || before.length === bodyStart ? '' : before.endsWith('\n') ? '\n' : '\n\n';
    const trail = after === '' ? '\n' : /^\r?\n[ \t]*\r?\n/.test(after) ? '' : /^\r?\n/.test(after) ? '\n' : '\n\n';
    const inserted = `${lead}${markdown.trim()}${trail}`;
    return { value: `${before}${inserted}${after}`, caret: before.length + inserted.length };
  }
  return { value: `${source.slice(0, start)}${markdown}${source.slice(end)}`, caret: start + markdown.length };
}

/** Updates only title and description while preserving other frontmatter keys and the body. */
export function updateEditorFrontmatter(source: string, title: string, description: string): string {
  const cleanTitle = title.trim() || 'Untitled';
  const cleanDescription = description.trim();
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n*/.exec(source);
  const lines = match ? match[1].split(/\r?\n/) : [];
  const nextLines: string[] = [];
  let hasTitle = false;
  let hasDescription = false;

  for (let index = 0; index < lines.length; ) {
    const line = lines[index];
    const key = /^(title|description)\s*:/i.exec(line)?.[1].toLowerCase();
    if (key === 'title') {
      nextLines.push(`title: ${JSON.stringify(cleanTitle)}`);
      hasTitle = true;
    } else if (key === 'description') {
      if (cleanDescription) nextLines.push(`description: ${JSON.stringify(cleanDescription)}`);
      hasDescription = true;
    } else {
      nextLines.push(line);
    }
    index = key ? frontmatterKeyEnd(lines, index) : index + 1;
  }

  if (!hasTitle) nextLines.unshift(`title: ${JSON.stringify(cleanTitle)}`);
  if (cleanDescription && !hasDescription) {
    const titleIndex = nextLines.findIndex((line) => /^\s*title\s*:/i.test(line));
    nextLines.splice(titleIndex + 1, 0, `description: ${JSON.stringify(cleanDescription)}`);
  }

  const body = match ? source.slice(match[0].length) : source;
  return `---\n${nextLines.join('\n')}\n---\n${body.startsWith('\n') ? '' : '\n'}${body}`;
}

/** Shown when the page moved on under a draft: the writer compares, then picks what to keep. */
function DraftCompare({
  latest,
  mine,
  note,
  onResume,
  onCopy,
  onDiscard,
}: {
  latest: Doc;
  mine: EditorDraft;
  /** Why the draft is shown, when it is not a draft the page moved on under. */
  note?: string;
  onResume: () => void;
  onCopy: () => void;
  onDiscard: () => void;
}) {
  const retitled =
    mine.title.trim() !== latest.title.trim() || mine.description.trim() !== (latest.description ?? '').trim();
  return (
    <section aria-label="草稿对比" className="flex min-h-[540px] flex-1 flex-col lg:h-[calc(100dvh-252px)] lg:flex-none">
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--lg-hairline)] px-4 py-3 text-[12.5px] sm:px-5">
        <p className="min-w-0 flex-1 basis-[240px] text-[var(--lg-text)]">
          {note ?? `页面现在是 v${latest.version}，你的草稿基于 v${mine.baseVersion}，还没有保存。`}
        </p>
        <button type="button" className="lg-btn lg-btn-sm" onClick={onResume}>
          用草稿继续编辑
        </button>
        <button type="button" className="lg-btn lg-btn-sm" onClick={onCopy}>
          复制草稿
        </button>
        <button type="button" className="lg-btn lg-btn-sm" onClick={onDiscard}>
          丢弃草稿
        </button>
      </div>
      <DiffViewer
        original={latest.content}
        proposed={retitled ? updateEditorFrontmatter(mine.content, mine.title, mine.description) : mine.content}
        originalLabel={`服务器 v${latest.version}`}
        proposedLabel="我的草稿"
      />
    </section>
  );
}

/** The draft as the reading page will show it: its title and description, then the rendered body. */
function DraftPreview({
  space,
  path,
  content,
  render,
}: {
  space: string;
  path: string;
  content: string;
  render: RenderPreview;
}) {
  const { title, description } = useMemo(() => parseEditorFrontmatter(content), [content]);
  return (
    <div className="flex flex-col gap-3.5 break-words">
      {title && (
        <div className="border-b border-[var(--lg-hairline)] pb-3">
          <h1 className="text-[1.45rem] font-bold tracking-[-0.025em] text-[var(--lg-text)]">{title}</h1>
          {description && <p className="mt-1 text-[13px] text-[var(--lg-text-2)]">{description}</p>}
        </div>
      )}
      <EditorPreview space={space} format={path.endsWith('.md') ? 'md' : 'mdx'} content={content} render={render} />
    </div>
  );
}

/**
 * Normalizes a space-relative document path for `/api/admin/doc` and `/api/admin/revisions`
 * requests that always carry an explicit `space` parameter.
 * Never prepends `${spaceSlug}/` and never strips a leading directory matching `spaceSlug`,
 * so both `intro.mdx` and `guide/intro.mdx` inside space `guide` stay unambiguous.
 */
export function normalizeEditorDocPath(relPath: string): string {
  return relPath.trim().replace(/^\/+|\/+$/g, '');
}

/** Converts the single page name shown in the create flow into a readable file stem. */
export function slugifyDocumentName(name: string): string {
  const stem = name
    .trim()
    .normalize('NFKC')
    .replace(/\.(?:md|mdx)$/i, '')
    .replace(/[\\/]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return stem || 'new-document';
}

/** Returns a usable space-relative path that does not collide with the current list. */
export function suggestCreateDocPath(
  existingPaths: readonly string[],
  emptySpacePath = 'index.mdx',
): string {
  const used = new Set(existingPaths.map((item) => normalizeEditorDocPath(item).toLowerCase()));
  const preferred = normalizeEditorDocPath(emptySpacePath) || 'index.mdx';
  if (!used.has(preferred.toLowerCase())) return preferred;

  const dot = preferred.lastIndexOf('.');
  const stem = dot > 0 ? preferred.slice(0, dot) : preferred;
  const extension = dot > 0 ? preferred.slice(dot) : '.mdx';
  for (let index = 2; index < 10_000; index += 1) {
    const candidate = `${stem}-${index}${extension}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return `${stem}-${Date.now()}${extension}`;
}

/**
 * Builds query parameters (`space` + pure space-relative `path`) for editor API calls.
 */
export function buildEditorDocQuery(
  spaceSlug: string,
  relPath: string,
  extra?: Record<string, string | number>,
): string {
  const params = new URLSearchParams({
    space: spaceSlug.trim().replace(/^\/+|\/+$/g, ''),
    path: normalizeEditorDocPath(relPath),
  });
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      params.set(key, String(value));
    }
  }
  return params.toString();
}

export function buildEditorDocumentPath(spaceSlug: string, relPath: string): string {
  return pageLink(spaceSlug.trim().replace(/^\/+|\/+$/g, ''), normalizeEditorDocPath(relPath), '/edit');
}

const ROLLBACK_DENIED = '恢复旧版本需要本空间的管理员或所有者角色';

/** Mirrors `restoreRevision`: restoring an old version needs the space `admin` scope, whatever the page grant says. */
export function RollbackButton({
  allowed,
  busy,
  confirming,
  onClick,
  onBlur,
}: {
  allowed: boolean;
  busy: boolean;
  confirming: boolean;
  onClick: () => void;
  onBlur: () => void;
}) {
  return (
    <button
      type="button"
      className={`lg-btn lg-btn-sm !h-[26px] !px-2.5 !text-[11.5px] ${
        confirming ? '!border-[var(--lg-red)] !text-[var(--lg-red)]' : ''
      }`}
      disabled={busy || !allowed}
      title={allowed ? undefined : ROLLBACK_DENIED}
      onClick={onClick}
      onBlur={onBlur}
    >
      {confirming ? '确认恢复' : '恢复此版本'}
    </button>
  );
}

export function Editor({
  initialUrl,
  startCreate = false,
  parentId,
  folder,
  returnTo,
  pageOrder,
  canRollback,
  renderPreview,
  inline = false,
  onDone,
  realtime = false,
}: {
  initialUrl: string;
  startCreate?: boolean;
  parentId?: string;
  /** Directory without a home page to create the new page in. A chosen parent page wins. */
  folder?: string;
  /** Where cancelling a new page opened by link goes back to. */
  returnTo?: string;
  /** Page ids in sidebar order, so the parent picker lists pages the way the sidebar does. */
  pageOrder?: readonly string[];
  canRollback: boolean;
  /** Server action that renders the draft like the reading page. */
  renderPreview: RenderPreview;
  /** Edits the page in place on the reading page: one page, block or source view, no history column. */
  inline?: boolean;
  /** Called once the writer is done and everything typed is saved, or the writer chose to leave it. */
  onDone?: () => void;
  /** The realtime switch is on: the block editor edits the page together with others. */
  realtime?: boolean;
}) {
  const router = useRouter();
  const spaceSlug = useMemo(
    () => extractSpaceFromPathname(initialUrl) ?? DEFAULT_SPACE_SLUG,
    [initialUrl],
  );

  const stats = useStats(spaceSlug);
  const [docs, setDocs] = useState<DocInfo[]>([]);
  const [deleted, setDeleted] = useState<DeletedDoc[]>([]);
  const [doc, setDoc] = useState<Doc | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [draft, setDraft] = useState('');
  const [pageTitle, setPageTitle] = useState('');
  const [pageDescription, setPageDescription] = useState('');
  const [revisions, setRevisions] = useState<Revision[]>([]);
  const [preview, setPreview] = useState<{ version: number; content: string } | null>(null);
  /* In place there is no split view: `split` only means the opening rule below has not picked one yet. */
  const [mode, setMode] = useState<ViewMode>('split');
  const [confirmVersion, setConfirmVersion] = useState<number | null>(null);
  const [conflict, setConflict] = useState<{
    operation: 'save' | 'restore';
    documentId: string;
    baseVersion: number;
    /** The write was answered `not_found` rather than `version_conflict`. */
    refusedAsMissing?: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  /* An input method is spelling a word; its letters are not saved until the word is chosen. */
  const [composing, setComposing] = useState(false);
  /* Set before the first await, so a second save cannot start in the same tick. */
  const savingRef = useRef(false);
  /* What the save in flight writes; leaving the page does not stop it. */
  const inFlight = useRef<string | null>(null);
  const [saveIssue, setSaveIssue] = useState<SaveIssue | null>(null);
  /* Content whose removed read only blocks the writer agreed to; autosave may write it. */
  const confirmedRemoval = useRef<string | null>(null);
  /* The last body sent on the way out, so leaving twice does not write twice. */
  const flushedBody = useRef<string | null>(null);
  /* The server's page next to the writer's draft. `stored`: the draft is only in storage so far. */
  const [compare, setCompare] = useState<{ latest: Doc; mine: EditorDraft; stored: boolean; note?: string } | null>(null);
  const [refusal, setRefusal] = useState<{ message: string; uncertain?: boolean } | null>(null);
  const writtenDraftKey = useRef<string | null>(null);
  const [createOpen, setCreateOpen] = useState(startCreate);
  const [createBusy, setCreateBusy] = useState(false);
  const [createPath, setCreatePath] = useState('index.mdx');
  const [createTitle, setCreateTitle] = useState('空间首页');
  const [createDescription, setCreateDescription] = useState('');
  const [createContent, setCreateContent] = useState('');
  const [createPathTouched, setCreatePathTouched] = useState(false);
  const [createAdvanced, setCreateAdvanced] = useState(false);
  const [createParentId, setCreateParentId] = useState(parentId ?? '');
  const [createFolder, setCreateFolder] = useState(parentId ? '' : (folder ?? ''));
  /* `''` is a blank page, `builtin:<id>` a template in code, `page:<path>` a page under `templates/`. */
  const [createTemplate, setCreateTemplate] = useState('');
  const [createTemplateBusy, setCreateTemplateBusy] = useState(false);
  /* The body the chosen template filled in, so replacing it untouched needs no confirmation. */
  const appliedTemplate = useRef('');
  const templateRequest = useRef(0);
  const gutterRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  /* The source box can hide the frontmatter; only what it shows changes, never the draft that is saved. */
  const [frontmatterFolded, setFrontmatterFolded] = useState(true);
  /* What the source box holds, whole, and how many characters of it are hidden ahead of the box's text. */
  const sourceNow = useRef({ full: '', offset: 0 });
  /* `null` until the server says. */
  const [blockSpace, setBlockSpace] = useState<boolean | null>(null);
  const [blockSpaceFailed, setBlockSpaceFailed] = useState(false);
  const [blockSpaceAttempt, setBlockSpaceAttempt] = useState(0);
  const blocks = mode === 'blocks' && blockSpace === true;
  const blockHandle = useRef<BlockEditorHandle | null>(null);
  /* The last source the block editor wrote; a save of exactly that text is still a block save. */
  const blockOutput = useRef<string | null>(null);
  /* Once the source was edited by hand, the block editor counts removals from what it opened with. */
  const handEdited = useRef(false);

  useEffect(() => {
    let active = true;
    setBlockSpace(null);
    setBlockSpaceFailed(false);
    fetchSpace(spaceSlug).then(
      (space) => active && setBlockSpace(space.blockEditor === true),
      () => active && setBlockSpaceFailed(true),
    );
    return () => {
      active = false;
    };
  }, [blockSpaceAttempt, spaceSlug]);

  /* A draft may ask for the block editor after the space turned it off. */
  useEffect(() => {
    if (blockSpace === false && (mode === 'blocks' || (inline && mode === 'split'))) setMode('edit');
    else if (inline && blockSpaceFailed && mode === 'split') setMode('edit');
  }, [blockSpace, blockSpaceFailed, inline, mode]);

  /* The page whose view is still to be chosen. A restored draft or the writer's own choice settles it. */
  const pendingOpening = useRef<string | null>(null);
  /* Once the writer picks another view, later pages keep it rather than opening in blocks. */
  const choseView = useRef(false);

  /** A draft written in the block editor goes back there, so removals are still asked about. */
  const reopenDraft = useCallback((mine: EditorDraft) => {
    pendingOpening.current = null;
    if (mine.blocks) setMode('blocks');
    else if (inline) setMode('edit');
    handEdited.current = !mine.blocks;
  }, [inline]);

  /* With block editing on, a page opens in it, unless it cannot or would be mostly read only blocks. */
  useEffect(() => {
    const key = doc && (doc.docId ?? doc.path);
    if (!doc || blockSpace !== true || choseView.current || pendingOpening.current !== key) return;
    let active = true;
    void import('@/lib/editor/opening').then(({ openingMode }) => {
      if (!active || pendingOpening.current !== key) return;
      pendingOpening.current = null;
      const choice = openingMode(doc.content, doc.path.endsWith('.md') ? 'md' : 'mdx');
      if (choice.blocks) setMode('blocks');
      else {
        setMode((current) => (current === 'blocks' || (inline && current === 'split') ? 'edit' : current));
        toast.info('已用源码打开', { id: 'editor-opening', description: choice.reason });
      }
    });
    return () => {
      active = false;
    };
  }, [blockSpace, doc, inline]);
  const [pageAccess, setPageAccess] = useState<{ documentId: string; level: string } | null>(null);

  const createParentOptions = useMemo(() => {
    const rank = new Map(pageOrder?.map((id, index) => [id, index]));
    const place = (item: DocInfo) => (item.docId ? rank.get(item.docId) : undefined) ?? Number.MAX_SAFE_INTEGER;
    const byParent = new Map<string, DocInfo[]>();
    for (const item of docs) {
      const key = item.parentId ?? '';
      const bucket = byParent.get(key) ?? [];
      bucket.push(item);
      byParent.set(key, bucket);
    }
    for (const bucket of byParent.values()) bucket.sort((a, b) => place(a) - place(b) || a.path.localeCompare(b.path));

    const result: Array<{ item: DocInfo; depth: number }> = [];
    const visit = (parent: string, depth: number, seen: Set<string>) => {
      for (const item of byParent.get(parent) ?? []) {
        if (!item.docId || seen.has(item.docId)) continue;
        const nextSeen = new Set(seen).add(item.docId);
        result.push({ item, depth });
        visit(item.docId, depth + 1, nextSeen);
      }
    };
    visit('', 0, new Set());
    return result;
  }, [docs, pageOrder]);

  const createParentTrail = useMemo(() => {
    if (!createParentId) return [];
    const byId = new Map(docs.filter((item) => item.docId).map((item) => [item.docId!, item]));
    const trail: string[] = [];
    const seen = new Set<string>();
    let current = byId.get(createParentId);
    while (current?.docId && !seen.has(current.docId)) {
      seen.add(current.docId);
      trail.unshift(current.title || current.path);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return trail;
  }, [createParentId, docs]);

  const createTemplates = useMemo(() => spaceTemplates(docs), [docs]);

  /* Untouched paths are chosen by the server; this mirrors its parent-directory rule for the preview. */
  const previewCreatePath = useMemo(() => {
    if (!createPathTouched && !createParentId && createFolder) {
      return suggestCreateDocPath(
        docs.map((item) => item.path),
        `${createFolder}/${slugifyDocumentName(createTitle)}.mdx`,
      );
    }
    if (createPathTouched || !createParentId) return createPath;
    const parentPath = docs.find((item) => item.docId === createParentId)?.path;
    if (!parentPath) return createPath;
    const segments = parentPath.replace(/\.mdx?$/i, '').split('/');
    if (segments.at(-1)?.toLowerCase() === 'index') segments.pop();
    return suggestCreateDocPath(
      docs.map((item) => item.path),
      [...segments, `${slugifyDocumentName(createTitle)}.mdx`].join('/'),
    );
  }, [createFolder, createParentId, createPath, createPathTouched, createTitle, docs]);

  const docPathNow = useRef(doc?.path);
  docPathNow.current = doc?.path;
  const insertAtCursor = useCallback((markdown: string) => {
    const video = isVideoMarkup(markdown);
    if (video && docPathNow.current?.toLowerCase().endsWith('.md')) {
      toast.error('.md 页面不能放视频，请改用 .mdx 页面');
      return;
    }
    if (blockHandle.current) {
      blockHandle.current.insertImage(markdown);
      toast.success(video ? '已插入视频' : '已插入图片', { description: markdown });
      return;
    }
    const textarea = textareaRef.current;
    if (!textarea) {
      setDraft((prev) => (prev.endsWith('\n') || prev === '' ? `${prev}${markdown}\n` : `${prev}\n${markdown}\n`));
      toast.success(video ? '已插入视频' : '已插入图片 Markdown');
      return;
    }

    const { full, offset } = sourceNow.current;
    const start = (textarea.selectionStart ?? textarea.value.length) + offset;
    const end = (textarea.selectionEnd ?? textarea.selectionStart ?? textarea.value.length) + offset;

    const { value, caret } = insertEditorMarkdown(full, markdown, start, end);
    setDraft(value);

    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const at = Math.max(0, caret - sourceNow.current.offset);
      el.setSelectionRange(at, at);
    });
    toast.success('已插入光标处', { description: markdown });
  }, []);

  useEffect(() => {
    if (!doc || createOpen || compare) return;
    return registerAssetInsertHandler(insertAtCursor);
  }, [compare, createOpen, doc, insertAtCursor]);

  const uploadImage = useCallback(
    (file: File) => uploadAssetFile(spaceSlug, file, undefined, doc?.docId).then((result) => result.markdownRef),
    [doc?.docId, spaceSlug],
  );

  /** Pasted or dropped images upload and go in at the caret, as the block editor does. */
  const draftNow = useRef(draft);
  draftNow.current = draft;
  const uploadToSource = (data: DataTransfer | null, paste: boolean, event: { preventDefault: () => void }) => {
    const files = sourceImageFiles(data, paste);
    const textarea = textareaRef.current;
    if (!files.length || !textarea || textarea.readOnly) return;
    event.preventDefault();
    handEdited.current = true;
    void uploadIntoSource(
      files,
      (textarea.selectionStart ?? textarea.value.length) + sourceNow.current.offset,
      () => sourceNow.current.full,
      setDraft,
      uploadImage,
      (source, markdown, at) => insertEditorMarkdown(source, markdown, at, at),
      doc?.path.toLowerCase().endsWith('.md') ? 'md' : 'mdx',
    );
  };

  useEffect(() => {
    setAssetDrawerDocumentId(doc?.docId);
    return () => setAssetDrawerDocumentId(null);
  }, [doc?.docId]);

  useEffect(() => {
    const documentId = doc?.docId;
    if (!documentId) return;
    let active = true;
    const query = new URLSearchParams({ space: spaceSlug, documentId });
    api<{ effective: { viewer: { level: string } } }>(`/api/admin/doc/permissions?${query}`)
      .then((data) => {
        if (active) setPageAccess({ documentId, level: data.effective.viewer.level });
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [doc?.docId, spaceSlug]);

  /* Unknown access keeps the controls on; the server still checks every write. */
  const accessLevel = doc && pageAccess?.documentId === doc.docId ? pageAccess?.level : undefined;
  const viewOnly = accessLevel === 'viewer' || accessLevel === 'none';

  const metadataDirty =
    doc !== null &&
    (pageTitle.trim() !== doc.title.trim() || pageDescription.trim() !== (doc.description ?? '').trim());
  const contentForSave = useMemo(
    () => (metadataDirty ? updateEditorFrontmatter(draft, pageTitle, pageDescription) : draft),
    [draft, metadataDirty, pageDescription, pageTitle],
  );
  const dirty = doc !== null && contentForSave !== doc.content;
  const remoteVersion = stats?.docs.find((item) => item.path === doc?.path)?.version;
  const stale = doc !== null && remoteVersion !== undefined && remoteVersion > doc.version;
  const lines = useMemo(() => (draft ? draft.split(/\r?\n/) : ['']), [draft]);
  /*
   * The source box: with the frontmatter folded it shows the draft after the header, so typing there
   * keeps every byte of the header. Unfolded it shows what will be saved, title and description included.
   */
  const foldableHeader = useMemo(() => foldableFrontmatter(draft), [draft]);
  const hiddenHeader = frontmatterFolded && foldableHeader ? foldableHeader : '';
  const sourceFull = hiddenHeader ? draft : contentForSave;
  const sourceText = sourceFull.slice(hiddenHeader.length);
  sourceNow.current = { full: sourceFull, offset: hiddenHeader.length };
  const sourceLines = useMemo(() => (sourceText ? sourceText.split(/\r?\n/) : ['']), [sourceText]);
  const firstSourceLine = hiddenLineCount(hiddenHeader) + 1;

  /*
   * Realtime: the block editor edits in the page's room, which saves by itself. The page's own
   * autosave stays out of it. Anything unsaved outside the room is saved first, then the room opens.
   */
  const [settling, setSettling] = useState(false);
  const [leavingRoom, setLeavingRoom] = useState(false);
  const docNow = useRef(doc);
  docNow.current = doc;
  const metaNow = useRef({ title: pageTitle, description: pageDescription });
  metaNow.current = { title: pageTitle, description: pageDescription };
  const room = useRealtimeRoom({
    enabled: realtime,
    documentId: doc?.docId,
    wanted: blocks && !viewOnly && !compare && !createOpen && !leavingRoom,
    canStart: !dirty && !saving && !busy && !settling && saveIssue === null,
    onEnd: (documentId, reason) => void handBack(documentId, reason),
    onLeave: (documentId, state) => void settleRoom(documentId, state),
    onInjected: () => void refreshFromRoom(),
  });
  const inRoom = room.session !== null && (room.phase === 'live' || room.phase === 'offline');
  const roomPending = room.phase === 'joining' || room.phase === 'connecting';

  function sharedDraft(latest: Doc, content: string): EditorDraft {
    return { baseVersion: latest.version, content, blocks: true, ...metaNow.current };
  }

  async function latestDoc(): Promise<Doc | null> {
    const current = docNow.current;
    if (!current) return null;
    return api<Doc>(`/api/admin/doc?${buildEditorDocQuery(spaceSlug, current.path)}`).catch(() => null);
  }

  /** The page as the room last saved it, with what this writer sees now as the draft. */
  function adoptLatest(latest: Doc) {
    setDoc(latest);
    setDraft(latest.content);
    blockOutput.current = null;
    api<{ revisions: Revision[] }>(`/api/admin/revisions?${buildEditorDocQuery(spaceSlug, latest.path)}`).then(
      (history) => setRevisions(history.revisions),
      () => undefined,
    );
  }

  async function refreshFromRoom() {
    const latest = await latestDoc();
    if (latest && latest.docId === docNow.current?.docId) setDoc(latest);
  }

  /**
   * The room ended under the writer: rebuilt from a newer version, or their access changed. What
   * they see is compared with the saved page; only a difference is handed back to them.
   */
  async function handBack(documentId: string, reason: RoomEnd) {
    if (docNow.current?.docId !== documentId) return;
    const mine = draftNow.current;
    if (reason === 'deleted') {
      setPageAccess({ documentId, level: 'none' });
      toast.error('页面已被删除，多人编辑已结束', { description: '你看到的内容仍在编辑器里，需要保留请先复制。' });
      return;
    }
    if (reason === 'revoked') void refreshAccess(documentId);
    const latest = await latestDoc();
    if (!latest || docNow.current?.docId !== documentId) {
      toast.error('多人编辑已断开，没能读取最新版本', { description: '你看到的内容仍在编辑器里，请复制后刷新页面。' });
      return;
    }
    if (latest.content === mine) {
      adoptLatest(latest);
      if (reason === 'revoked') toast.info('你的编辑权限有变化，已退出多人编辑');
      return;
    }
    setCompare({
      latest,
      mine: sharedDraft(latest, mine),
      stored: false,
      note:
        reason === 'revoked'
          ? '你的编辑权限有变化，已退出多人编辑。下面是你这边还没存上的内容，可以先复制。'
          : `页面在多人编辑期间被别处改到了 v${latest.version}，房间已按新版本重建。下面是你这边还没存上的内容，由你决定要不要补回去。`,
    });
  }

  /**
   * The writer left the room, for source or to finish. The room saves within seconds; the editor
   * waits for the saved page to hold what the writer saw, then carries on from that version.
   */
  async function settleRoom(documentId: string, state: { unsynced: boolean; others: boolean }) {
    if (docNow.current?.docId !== documentId) return;
    const mine = draftNow.current;
    setSettling(true);
    try {
      const started = Date.now();
      const patience = state.others && !state.unsynced ? 4_000 : 12_000;
      let latest = await latestDoc();
      while (latest?.content !== mine && Date.now() - started < patience) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (docNow.current?.docId !== documentId) return;
        latest = await latestDoc();
      }
      if (docNow.current?.docId !== documentId) return;
      if (!latest) {
        toast.error('没能读取最新版本', { description: '你看到的内容仍在编辑器里，请复制后刷新页面。' });
        return;
      }
      /* Everything this writer typed reached the room; the others' typing goes on there. */
      if (latest.content === mine || (state.others && !state.unsynced)) {
        adoptLatest(latest);
        return;
      }
      setFinishing(false);
      setLeavingRoom(false);
      setCompare({
        latest,
        mine: sharedDraft(latest, mine),
        stored: false,
        note: `离开多人编辑时，你这边还有改动没存进 v${latest.version}。下面是差异，由你决定要不要补回去。`,
      });
    } finally {
      setSettling(false);
    }
  }

  async function refreshAccess(documentId: string) {
    const query = new URLSearchParams({ space: spaceSlug, documentId });
    try {
      const data = await api<{ effective: { viewer: { level: string } } }>(`/api/admin/doc/permissions?${query}`);
      setPageAccess({ documentId, level: data.effective.viewer.level });
    } catch (failed) {
      if (failed instanceof ApiError && [403, 404].includes(failed.status)) setPageAccess({ documentId, level: 'none' });
    }
  }

  /* Auto-fallback from split to edit on viewports < 1024px where split tab is hidden */
  useEffect(() => {
    if (inline) return;
    const mq = window.matchMedia('(max-width: 1023px)');
    const sync = () => {
      if (mq.matches) setMode((current) => (current === 'split' ? 'edit' : current));
    };
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, [inline]);

  const fail = (error: unknown) => toast.error((error as Error).message);

  const beginCreate = useCallback(
    (existingPaths: readonly string[] = []) => {
      const emptySpace = existingPaths.length === 0;
      const title = emptySpace ? '空间首页' : '';
      const path = suggestCreateDocPath(existingPaths, emptySpace ? 'index.mdx' : 'new-document.mdx');
      setCreatePath(path);
      setCreateTitle(title);
      setCreateDescription('');
      setCreateContent('');
      setCreatePathTouched(false);
      setCreateAdvanced(false);
      setCreateParentId(parentId ?? '');
      setCreateFolder(parentId ? '' : (folder ?? ''));
      setCreateTemplate('');
      setCreateTemplateBusy(false);
      appliedTemplate.current = '';
      templateRequest.current += 1;
      setCreateOpen(true);
    },
    [folder, parentId],
  );

  const loadList = useCallback(async () => {
    const data = await api<{ docs: DocInfo[]; deleted: DeletedDoc[] }>(
      `/api/admin/doc?space=${encodeURIComponent(spaceSlug)}`,
    );
    setDocs(data.docs);
    setDeleted(data.deleted);
    return data.docs;
  }, [spaceSlug]);

  const open = useCallback(
    async (path: string) => {
      const query = buildEditorDocQuery(spaceSlug, path);
      const [next, history] = await Promise.all([
        api<Doc>(`/api/admin/doc?${query}`),
        api<{ revisions: Revision[] }>(`/api/admin/revisions?${query}`),
      ]);
      setDoc(next);
      setDraft(next.content);
      pendingOpening.current = next.docId ?? next.path;
      blockOutput.current = null;
      handEdited.current = false;
      const parsed = parseEditorFrontmatter(next.content);
      const title = next.title || parsed.title || '';
      const description = next.description ?? parsed.description ?? '';
      setPageTitle(title);
      setPageDescription(description);
      setRevisions(history.revisions);
      setPreview(null);
      setConfirmVersion(null);
      setCompare(null);
      setRefusal(null);
      setSaveIssue(null);
      confirmedRemoval.current = null;

      const key = editorDraftKey(spaceSlug, next);
      const kept = readEditorDraft(key);
      if (!kept) return;
      if (kept.content === next.content && kept.title === title && kept.description === description) {
        removeEditorDraft(key);
      } else if (kept.baseVersion === next.version) {
        reopenDraft(kept);
        setDraft(kept.content);
        setPageTitle(kept.title);
        setPageDescription(kept.description);
        toast.info('已恢复未保存的修改', {
          id: key,
          duration: 10000,
          action: {
            label: '放弃修改',
            onClick: () => {
              removeEditorDraft(key);
              setDraft(next.content);
              setPageTitle(title);
              setPageDescription(description);
            },
          },
        });
      } else {
        writtenDraftKey.current = null;
        setCompare({ latest: next, mine: kept, stored: true });
      }
    },
    [reopenDraft, spaceSlug],
  );

  useEffect(() => {
    let active = true;
    setLoaded(false);
    setLoadError(null);
    setDoc(null);
    loadList()
      .then((list) => {
        if (!active) return undefined;
        const exact = list.find((item) => comparableDocumentUrl(item.url) === comparableDocumentUrl(initialUrl));
        /* In place, only the page being read may open; another one would be edited unseen. */
        if (inline && !exact) {
          setLoadError('没有找到这个页面，它可能刚被移动或删除。请刷新后再试。');
          return undefined;
        }
        const target = exact ?? list.find((item) => item.url === `/docs/${spaceSlug}`) ?? list[0];
        if (!target) {
          beginCreate(list.map((item) => item.path));
          return undefined;
        }
        if (startCreate) {
          beginCreate(list.map((item) => item.path));
        } else {
          setCreateOpen(false);
        }
        return open(target.path);
      })
      .catch((error) => {
        if (active) setLoadError(loadErrorMessage(error));
      })
      .finally(() => {
        if (active) setLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [beginCreate, initialUrl, inline, loadAttempt, loadList, open, spaceSlug, startCreate]);

  useEffect(() => {
    /* An undecided draft must not be overwritten by whatever is typed meanwhile. */
    /* A room holds its own content, and saves it; a tab copy of it would come back as a stale draft. */
    if (!doc || compare?.stored || inRoom || settling) return;
    const key = editorDraftKey(spaceSlug, doc);
    if (dirty) {
      const kept = writeEditorDraft(key, {
        baseVersion: doc.version,
        content: draft,
        ...(mode === 'blocks' ? { blocks: true } : {}),
        title: pageTitle,
        description: pageDescription,
      });
      if (kept) writtenDraftKey.current = key;
    } else if (writtenDraftKey.current === key) {
      removeEditorDraft(key);
      writtenDraftKey.current = null;
    }
  }, [compare, dirty, doc, draft, inRoom, mode, pageDescription, pageTitle, settling, spaceSlug]);

  const discardDraft = () => {
    if (!doc) return;
    const key = editorDraftKey(spaceSlug, doc);
    removeEditorDraft(key);
    toast.dismiss(key);
  };

  const openDraftKey = doc ? editorDraftKey(spaceSlug, doc) : null;
  useEffect(() => {
    if (!openDraftKey) return;
    return () => {
      toast.dismiss(openDraftKey);
    };
  }, [openDraftKey]);

  /* While autosave works, leaving sends what is pending; the guard is for drafts it cannot write. */
  const unsaved = inRoom ? room.unsynced : dirty && !settling && (saveIssue !== null || viewOnly || compare !== null);
  useUnsavedGuard(
    unsaved || (createOpen && createContent.trim() !== ''),
    inRoom && unsaved
      ? '连接中断，还有改动没同步出去。离开后这些改动会丢失，确定离开？'
      : unsaved
        ? '修改没能自动保存。离开后草稿只暂存在当前标签页，确定离开？'
        : '新页面还没有创建，离开后填写的内容会丢失。确定离开？',
  );

  async function afterWrite(path: string) {
    try {
      await Promise.all([loadList(), open(path), refreshStats(spaceSlug)]);
    } catch {
      toast.warning('内容已写入，但编辑器刷新失败，请重新载入页面');
    }
    router.refresh();
  }

  async function createDocument() {
    if (createBusy || createTemplateBusy) return;
    const relPath = normalizeEditorDocPath(createPath);
    const title = createTitle.trim();
    const selectedParentId = createParentId.trim();
    const folderPath = !createPathTouched && !selectedParentId && createFolder ? previewCreatePath : '';
    if (!title) {
      toast.error('请输入页面名称');
      return;
    }
    if (createPathTouched && !relPath) {
      toast.error('请输入文件路径');
      return;
    }

    setCreateBusy(true);
    try {
      const result = await api<{ path: string; version: number }>('/api/admin/doc', 'POST', {
        space: spaceSlug,
        ...(createPathTouched ? { path: relPath } : folderPath ? { path: folderPath } : {}),
        ...(selectedParentId ? { parentId: selectedParentId } : {}),
        ...(!createPathTouched && !folderPath && createContent.startsWith('---') ? {} : { title }),
        ...(createDescription.trim() ? { description: createDescription.trim() } : {}),
        content: createContent,
      });
      setCreateOpen(false);
      await afterWrite(result.path);
      router.replace(buildEditorDocumentPath(spaceSlug, result.path));
      toast.success('页面已创建', { description: `${spaceSlug}/${result.path}` });
    } catch (error) {
      fail(error);
    } finally {
      setCreateBusy(false);
    }
  }

  /** The block editor's verified MDX, or `null` once the writer declines to go on. */
  function checkedBlocks(handle: BlockEditorHandle): string | null {
    const result = handle.check();
    if (!result.ok) {
      /* What the block editor cannot save may still be saved from source, as a source save. */
      blockOutput.current = null;
      toast.error('无法保存为 MDX', { id: SAVE_REFUSED_TOAST, description: result.reason, duration: 10000 });
      return null;
    }
    const question = removedQuestion(result.removed, '确定保存？');
    if (question && !window.confirm(question)) return null;
    return result.source;
  }

  /** Before anything that takes the block editor off the screen while keeping its content. */
  function leaveBlocks(): boolean {
    const handle = blockHandle.current;
    if (!handle) return true;
    const result = handle.check();
    if (!mayLeaveBlocks(result, (question) => window.confirm(question))) return false;
    if (!result.ok) blockOutput.current = null;
    return true;
  }

  function changeMode(next: ViewMode) {
    if (next !== 'blocks' && !leaveBlocks()) return;
    pendingOpening.current = null;
    choseView.current = next !== 'blocks';
    setMode(next);
  }

  function reportRefusal(error: unknown) {
    const failure = describeSaveFailure(error);
    if (failure.kind === 'other') return void toast.error(failure.message, { id: SAVE_REFUSED_TOAST });
    if (failure.kind !== 'blocked') return fail(error);
    setRefusal(failure);
    toast.error(failure.message, { id: SAVE_REFUSED_TOAST });
  }

  /** A refused write may mean access was withdrawn while the page was open. */
  async function recheckAccess(error: unknown) {
    const documentId = doc?.docId;
    if (!documentId || !(error instanceof ApiError) || ![403, 404].includes(error.status)) return;
    if (error.body.blockEditor === 'disabled') return;
    await refreshAccess(documentId);
  }

  /** Shows the server's current page next to `mine`; nothing is written until the writer decides. */
  async function openCompare(mine: EditorDraft) {
    if (!doc) return;
    try {
      const latest = await api<Doc>(`/api/admin/doc?${buildEditorDocQuery(spaceSlug, doc.path)}`);
      setCompare({ latest, mine, stored: false });
    } catch (error) {
      reportRefusal(error);
    }
  }

  function resumeDraft() {
    if (!compare) return;
    const { latest, mine } = compare;
    setDoc(latest);
    setDraft(mine.content);
    setPageTitle(mine.title);
    setPageDescription(mine.description);
    reopenDraft(mine);
    blockOutput.current = null;
    setCompare(null);
    setRefusal(null);
    setSaveIssue(null);
    api<{ revisions: Revision[] }>(`/api/admin/revisions?${buildEditorDocQuery(spaceSlug, latest.path)}`).then(
      (history) => setRevisions(history.revisions),
      fail,
    );
  }

  function takeLatest() {
    if (!compare || !window.confirm('丢弃这份草稿并使用服务器上的版本？')) return;
    const { latest } = compare;
    discardDraft();
    /* The editor state must match the server before the draft effect runs, or it writes the draft back. */
    setDoc(latest);
    setDraft(latest.content);
    setPageTitle(latest.title);
    setPageDescription(latest.description ?? '');
    setCompare(null);
    open(latest.path).catch(reportRefusal);
  }

  /**
   * What a save would write, or `null` when it must wait. Autosave never asks: content the block
   * editor cannot write, or read only blocks removed without consent, stop it until the writer acts.
   */
  function contentToSave(auto: boolean): { content: string; fromBlocks: boolean } | null {
    const handle = blockHandle.current;
    if (!handle) {
      /* The block editor is still loading; saving its draft as source would skip its checks. */
      if (auto && blocks) return null;
      return { content: contentForSave, fromBlocks: draft === blockOutput.current };
    }
    if (!auto) {
      const source = checkedBlocks(handle);
      if (source === null) return null;
      confirmedRemoval.current = contentForSave;
      return { content: metadataDirty ? updateEditorFrontmatter(source, pageTitle, pageDescription) : source, fromBlocks: true };
    }
    const result = handle.check();
    if (!result.ok) {
      blockOutput.current = null;
      setSaveIssue({ kind: 'error', message: result.reason, content: contentForSave, retry: null });
      return null;
    }
    if (result.removed.length > 0 && confirmedRemoval.current !== contentForSave) {
      setSaveIssue({ kind: 'confirm', content: contentForSave });
      return null;
    }
    return {
      content: metadataDirty ? updateEditorFrontmatter(result.source, pageTitle, pageDescription) : result.source,
      fromBlocks: true,
    };
  }

  function saveBody(base: Doc, content: string, fromBlocks: boolean, auto = true) {
    return {
      space: spaceSlug,
      path: normalizeEditorDocPath(base.path),
      content,
      expectedVersion: base.version,
      ...(auto ? { autosave: true } : {}),
      ...(fromBlocks ? { editor: 'blocks' } : {}),
    };
  }

  /** The page now holds `content` at `version`. What was typed during the save stays a draft. */
  function adoptSave(base: Doc, content: string, version: number, sent: SentDraft) {
    noteOwnWrite(spaceSlug, normalizeEditorDocPath(base.path), version);
    const parsed = parseEditorFrontmatter(content);
    setDoc((current) =>
      current && current.path === base.path && current.version === base.version
        ? {
            ...current,
            content,
            version,
            title: parsed.title || current.title,
            description: parsed.description === undefined ? '' : (parsed.description ?? current.description),
          }
        : current,
    );
    setDraft((current) =>
      current === sent.draft
        ? content
        : sent.metadata
          ? updateEditorFrontmatter(current, sent.title, sent.description)
          : current,
    );
    setSaveIssue(null);
    setRefusal(null);
    toast.dismiss(SAVE_REFUSED_TOAST);
    toast.dismiss(editorDraftKey(spaceSlug, base));
    api<{ revisions: Revision[] }>(`/api/admin/revisions?${buildEditorDocQuery(spaceSlug, base.path)}`).then(
      (history) => setRevisions(history.revisions),
      () => undefined,
    );
    void refreshStats(spaceSlug).catch(() => undefined);
    if (sent.metadata) {
      void loadList().catch(() => undefined);
      router.refresh();
    }
  }

  async function saveFailed(error: unknown, base: Doc, content: string, sent: SentDraft, auto: boolean) {
    void recheckAccess(error);
    const code = error instanceof ApiError ? error.body.error : undefined;
    if (code === 'invalid_content') blockOutput.current = null;
    if (code === 'version_conflict') {
      /* A save whose answer was lost may have landed: then the page already holds this content. */
      try {
        const latest = await api<Doc>(`/api/admin/doc?${buildEditorDocQuery(spaceSlug, base.path)}`);
        if (latest.content === content) return adoptSave(base, content, latest.version, sent);
      } catch {}
    }
    // A moved or deleted page answers `not_found` to a save by path.
    if (base.docId && (code === 'version_conflict' || code === 'not_found')) {
      const currentVersion = (error as ApiError).body.currentVersion;
      setSaveIssue({
        kind: 'conflict',
        missing: code === 'not_found',
        ...(typeof currentVersion === 'number' ? { currentVersion } : {}),
      });
      void refreshStats(spaceSlug).catch(() => undefined);
      if (!auto) {
        setConflict({
          operation: 'save',
          documentId: base.docId,
          baseVersion: base.version,
          refusedAsMissing: code === 'not_found',
        });
      }
      return;
    }
    const failure = describeSaveFailure(error);
    if (failure.kind === 'blocks_disabled') {
      blockOutput.current = null;
      setBlockSpace(false);
      setMode('edit');
      toast.error('该空间已关闭块编辑', {
        description: '草稿仍在源码编辑框中，之后会按源码自动保存。',
        duration: 10000,
      });
      return;
    }
    /* No answer, or a server error: tried again later. A refusal waits for the next edit. */
    const transient =
      (failure.kind === 'blocked' && failure.uncertain === true) ||
      (error instanceof ApiError && error.status >= 500);
    const attempts = saveIssue?.kind === 'error' && saveIssue.retry !== null ? saveIssue.retry + 1 : 0;
    setSaveIssue({
      kind: 'error',
      message: 'message' in failure ? failure.message : String((error as Error).message),
      content: sent.metadata ? updateEditorFrontmatter(sent.draft, sent.title, sent.description) : sent.draft,
      retry: transient ? attempts : null,
    });
    if (!auto) reportRefusal(error);
    else if (failure.kind === 'blocked' && !transient) setRefusal(failure);
  }

  /** Resolves `false` when nothing was sent. */
  async function save(auto = false): Promise<boolean> {
    /* A room saves by itself; leaving it waits for that save before this one may run. */
    if (!doc || savingRef.current || !dirty || compare || viewOnly || inRoom || settling) return false;
    if (auto && composing) return false;
    const prepared = contentToSave(auto);
    if (!prepared) return false;
    const base = doc;
    const sent: SentDraft = { draft, title: pageTitle, description: pageDescription, metadata: metadataDirty };
    savingRef.current = true;
    inFlight.current = contentForSave;
    setSaving(true);
    try {
      const result = await api<{ version: number }>('/api/admin/doc', 'PUT', saveBody(base, prepared.content, prepared.fromBlocks, auto));
      adoptSave(base, prepared.content, result.version, sent);
      if (!auto) {
        toast.success('已保存', { description: `${spaceSlug}/${normalizeEditorDocPath(base.path)} 已写入 v${result.version}` });
      }
    } catch (error) {
      await saveFailed(error, base, prepared.content, sent, auto);
    } finally {
      savingRef.current = false;
      inFlight.current = null;
      setSaving(false);
    }
    return true;
  }

  /**
   * Sends what is pending without waiting for the answer: the page is being left. `safe` is false
   * when something typed could not be sent; `unload` says whether the request outlives the tab.
   */
  function flushPending(): { safe: boolean; unload: boolean } {
    if (inRoom) return { safe: !room.unsynced, unload: !room.unsynced };
    if (settling) return { safe: true, unload: true };
    if (!doc || !dirty) return { safe: true, unload: true };
    const kept = { safe: false, unload: false };
    if (savingRef.current && inFlight.current === contentForSave) return { safe: true, unload: false };
    if (savingRef.current || compare || viewOnly || saveIssue) return kept;
    const handle = blockHandle.current;
    let prepared: { content: string; fromBlocks: boolean };
    if (handle) {
      const result = handle.check();
      if (!result.ok || (result.removed.length > 0 && confirmedRemoval.current !== contentForSave)) return kept;
      const content = metadataDirty ? updateEditorFrontmatter(result.source, pageTitle, pageDescription) : result.source;
      prepared = { content, fromBlocks: true };
    } else if (blocks) {
      return kept;
    } else {
      prepared = { content: contentForSave, fromBlocks: draft === blockOutput.current };
    }
    const body = JSON.stringify(saveBody(doc, prepared.content, prepared.fromBlocks));
    const keepalive = new TextEncoder().encode(body).length < KEEPALIVE_LIMIT;
    if (flushedBody.current === body) return { safe: true, unload: keepalive };
    flushedBody.current = body;
    const key = editorDraftKey(spaceSlug, doc);
    const sentDraft = draft;
    void fetch('/api/admin/doc', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body,
      cache: 'no-store',
      keepalive,
    }).then(
      (response) => {
        /* The tab's copy is only for a save that did not arrive. */
        if (response.ok && readEditorDraft(key)?.content === sentDraft) removeEditorDraft(key);
      },
      () => undefined,
    );
    return { safe: true, unload: keepalive };
  }

  const saveRef = useRef(save);
  saveRef.current = save;
  const flushRef = useRef(flushPending);
  flushRef.current = flushPending;

  /* A save that was refused for this exact content is not repeated until the writer changes it. */
  const issueActive =
    saveIssue !== null && (saveIssue.kind === 'conflict' || saveIssue.content === contentForSave);
  const saveState: SaveState | 'confirm' = saving || settling
    ? 'saving'
    : saveIssue?.kind === 'conflict'
      ? 'conflict'
      : issueActive
        ? saveIssue?.kind === 'confirm'
          ? 'confirm'
          : 'error'
        : dirty
          ? 'pending'
          : 'saved';
  const retryIn =
    issueActive && saveIssue?.kind === 'error' && saveIssue.retry !== null
      ? Math.min(30_000, 2_000 * 2 ** saveIssue.retry)
      : null;

  useEffect(() => {
    if (!dirty || saving || busy || compare || viewOnly || createOpen || composing || inRoom || settling) return;
    if (issueActive && retryIn === null) return;
    const timer = setTimeout(() => void saveRef.current(true), retryIn ?? AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [busy, compare, composing, contentForSave, createOpen, dirty, inRoom, issueActive, retryIn, saving, settling, viewOnly]);

  useEffect(() => {
    const online = () => void saveRef.current(true);
    window.addEventListener('online', online);
    return () => window.removeEventListener('online', online);
  }, []);

  /* Done in place: what is pending is saved first. What autosave cannot write is left to the writer. */
  const [finishing, setFinishing] = useState(false);
  const inlinePath = inline && doc ? normalizeEditorDocPath(doc.path) : null;
  useEffect(() => (inlinePath ? editInPlace(spaceSlug, inlinePath) : undefined), [inlinePath, spaceSlug]);
  function finish() {
    if (inRoom) {
      if (room.unsynced && !window.confirm('连接中断，还有改动没同步出去。现在完成会丢掉这些改动，确定完成？')) return;
      setFinishing(true);
      setLeavingRoom(true);
      return;
    }
    if (!dirty) return onDone?.();
    if (issueActive || viewOnly || compare) {
      if (window.confirm('修改没能自动保存。离开后草稿只暂存在当前标签页，确定离开？')) onDone?.();
      return;
    }
    setFinishing(true);
  }
  useEffect(() => {
    if (!finishing || inRoom || settling || roomPending) return;
    if (!dirty) {
      setFinishing(false);
      onDone?.();
    } else if (issueActive || compare || viewOnly) {
      setFinishing(false);
    } else if (!saving && !composing) {
      void saveRef.current(true).then((sent) => {
        if (!sent) setFinishing(false);
      });
    }
  }, [compare, composing, dirty, finishing, inRoom, issueActive, onDone, roomPending, saving, settling, viewOnly]);

  /* Leaving while autosave works: what is pending is sent on the way out, without asking. */
  useEffect(() => {
    if (!dirty || unsaved) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (!flushRef.current().unload) event.preventDefault();
    };
    const intercept = (event: MouseEvent) => {
      const anchor = (event.target as Element | null)?.closest?.('a[href]');
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const link = { href: anchor.href, target: anchor.target, download: anchor.hasAttribute('download') };
      if (!leavesPage(event, link, window.location.href) || flushRef.current().safe) return;
      if (window.confirm('还有修改没能保存。离开后草稿只暂存在当前标签页，确定离开？')) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('beforeunload', warn);
    window.addEventListener('click', intercept, true);
    return () => {
      window.removeEventListener('beforeunload', warn);
      window.removeEventListener('click', intercept, true);
    };
  }, [dirty, unsaved]);

  useEffect(() => () => void flushRef.current(), []);

  useEffect(() => {
    if (createOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (!isSaveShortcut(event)) return;
      event.preventDefault();
      if (event.isComposing) return;
      void saveRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [createOpen]);

  const previewRef = useRef<HTMLDivElement>(null);
  const historyRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (preview) previewRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [preview]);

  async function restore(path: string, version: number, expectedVersion: number) {
    setBusy(true);
    try {
      const relPath = normalizeEditorDocPath(path);
      const undeleting = deleted.some((item) => normalizeEditorDocPath(item.path) === relPath);
      const result = await api<{ version: number }>('/api/admin/revisions', 'POST', {
        space: spaceSlug,
        path: relPath,
        version,
        expectedVersion,
      });
      if (doc && normalizeEditorDocPath(doc.path) === relPath) discardDraft();
      if (undeleting) {
        toast.success('页面已恢复', { description: `${spaceSlug}/${relPath}` });
        await refreshStats(spaceSlug).catch(() => undefined);
        router.replace(buildEditorDocumentPath(spaceSlug, relPath));
        router.refresh();
        return;
      }
      await afterWrite(relPath);
      toast.success(`已恢复到 v${version}`, {
        description: `保存为新版本 v${result.version}`,
      });
    } catch (error) {
      if (error instanceof ApiError && error.body.error === 'version_conflict') {
        if (doc?.docId && normalizeEditorDocPath(doc.path) === normalizeEditorDocPath(path)) {
          setConflict({ operation: 'restore', documentId: doc.docId, baseVersion: expectedVersion });
        } else {
          // A page restored from the deleted list has no open version to compare with.
          fail(error);
          await loadList().catch(fail);
        }
      } else reportRefusal(error);
    } finally {
      setBusy(false);
      setConfirmVersion(null);
    }
  }

  async function show(version: number) {
    if (!doc) return;
    if (preview?.version === version) return setPreview(null);
    setMode((current) => (current === 'preview' ? 'edit' : current));
    try {
      setPreview(await api(`/api/admin/revisions?${buildEditorDocQuery(spaceSlug, doc.path, { version })}`));
    } catch (error) {
      fail(error);
    }
  }

  /** Fills the initial body from a template. A page template is read like any page, with the reader's access. */
  async function chooseTemplate(value: string) {
    const edited = createContent.trim() !== '' && createContent !== appliedTemplate.current;
    if (edited && !window.confirm('选模板会替换已填写的初始正文。确定替换？')) return;
    const previous = createTemplate;
    const request = ++templateRequest.current;
    const fill = (body: string) => {
      appliedTemplate.current = body;
      setCreateContent(body);
    };
    setCreateTemplate(value);
    setCreateTemplateBusy(false);
    if (!value) {
      fill('');
      return;
    }
    const builtIn = BUILT_IN_TEMPLATES.find((item) => `builtin:${item.id}` === value);
    if (builtIn) {
      fill(builtIn.body);
      return;
    }
    setCreateTemplateBusy(true);
    try {
      const template = await api<Doc>(`/api/admin/doc?${buildEditorDocQuery(spaceSlug, value.slice('page:'.length))}`);
      if (request === templateRequest.current) fill(templateBody(template.content));
    } catch (error) {
      if (request !== templateRequest.current) return;
      setCreateTemplate(previous);
      fail(error);
    } finally {
      if (request === templateRequest.current) setCreateTemplateBusy(false);
    }
  }

  function cancelCreate() {
    const edited = createContent.trim() !== '' && createContent !== appliedTemplate.current;
    if (edited && !window.confirm('新页面还没有创建，填写的内容会丢失。确定取消？')) return;
    setCreateOpen(false);
    if (!startCreate) return;
    if (returnTo) router.replace(returnTo);
    else if (doc) router.replace(buildEditorDocumentPath(spaceSlug, doc.path));
  }

  function renderCreatePanel(showCancel: boolean) {
    return (
      <form
        className="border-b border-[var(--lg-hairline)] bg-[var(--lg-surface-subtle)] px-5 py-5"
        onSubmit={(event) => {
          event.preventDefault();
          void createDocument();
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) {
            if (event.key === 'Enter') event.preventDefault();
            return;
          }
          if (event.key === 'Escape' && showCancel && !createBusy) {
            event.preventDefault();
            cancelCreate();
          }
        }}
      >
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--lg-text)]">
              {createParentId ? '新建子页面' : docs.length === 0 ? '创建空间的第一个页面' : '新建页面'}
            </h2>
            <p className="mt-1 text-[12.5px] text-[var(--lg-text-2)]">
              {createParentId ? '创建后会继承父页面的层级和可见性。' : null} 输入一次页面名称，系统会自动生成标题、路径和 URL。正文可在创建后继续编辑。
            </p>
          </div>

          <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text-2)]" htmlFor="new-doc-parent">
            父页面（可选）
            <select
              id="new-doc-parent"
              className="lg-input"
              value={createParentId}
              onChange={(event) => {
                setCreateParentId(event.target.value);
                setCreateFolder('');
              }}
            >
              <option value="">{createFolder ? `目录 ${createFolder}` : '空间根目录'}</option>
              {createParentOptions.map(({ item, depth }) => (
                <option key={item.docId ?? item.path} value={item.docId ?? ''}>
                  {'　'.repeat(depth)}{item.title || item.path}
                </option>
              ))}
            </select>
            <span className="text-[11px] font-normal text-[var(--lg-text-3)]">
              {createParentTrail.length > 0
                ? `当前位置：${createParentTrail.join(' / ')} / 新页面`
                : createFolder
                  ? `当前位置：目录 ${createFolder} / 新页面`
                  : '当前位置：空间根目录 / 新页面'}
            </span>
          </label>

          <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text-2)]" htmlFor="new-doc-title">
            页面名称
            <input
              id="new-doc-title"
              autoFocus
              className="lg-input"
              value={createTitle}
              onChange={(event) => {
                const nextTitle = event.target.value;
                setCreateTitle(nextTitle);
                if (!createPathTouched) {
                  const preferred = `${slugifyDocumentName(nextTitle)}.mdx`;
                  setCreatePath(suggestCreateDocPath(docs.map((item) => item.path), preferred));
                }
              }}
              placeholder="例如：OAuth 接入指南"
              autoComplete="off"
            />
          </label>

          <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text-2)]" htmlFor="new-doc-template">
            模板
            <select
              id="new-doc-template"
              className="lg-input"
              value={createTemplate}
              aria-busy={createTemplateBusy}
              onChange={(event) => void chooseTemplate(event.target.value)}
            >
              <option value="">空白页面</option>
              <optgroup label="内置模板">
                {BUILT_IN_TEMPLATES.map((item) => (
                  <option key={item.id} value={`builtin:${item.id}`}>
                    {item.title}
                  </option>
                ))}
              </optgroup>
              {createTemplates.length > 0 && (
                <optgroup label="本空间 templates/ 目录">
                  {createTemplates.map((item) => (
                    <option key={item.path} value={`page:${item.path}`}>
                      {item.title || item.path}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            <span className="text-[11px] font-normal text-[var(--lg-text-3)]" aria-live="polite">
              {createTemplateBusy
                ? '正在读取模板…'
                : createTemplate
                  ? '模板正文已填入初始正文，可在“高级设置”里修改。新页面用上面的名称，不带模板页的权限设置。'
                  : '放进本空间 templates/ 目录的页面会出现在这里。'}
            </span>
            {!createTemplateBusy && createTemplate && referencesAssets(createContent) && (
              <span className="flex items-start gap-1.5 text-[11px] font-normal text-[var(--lg-text-2)]">
                <AlertTriangle className="mt-px h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                模板里的图片和附件仍按它们原来所在页面的权限显示，读不到那个页面的人看不到它们。
              </span>
            )}
          </label>

          <div className="rounded-xl border border-[var(--lg-hairline)] bg-[var(--lg-surface)] px-3.5 py-3 text-[12px] text-[var(--lg-text-2)]">
            <div className="flex items-center justify-between gap-3">
              <span>路径预览</span>
              <code className="lg-mono break-all text-[var(--lg-text)]">{previewCreatePath || 'new-document.mdx'}</code>
            </div>
            {!createPathTouched && (
              <p className="mt-1 text-[11px] text-[var(--lg-text-3)]">创建时由系统生成链接，重名会自动加序号。</p>
            )}
          </div>

          <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text-2)]" htmlFor="new-doc-description">
            描述（可选）
            <input
              id="new-doc-description"
              className="lg-input"
              value={createDescription}
              onChange={(event) => setCreateDescription(event.target.value)}
              placeholder="这个页面讲什么？"
              autoComplete="off"
            />
          </label>

          <div className="rounded-xl border border-[var(--lg-hairline)] bg-[var(--lg-surface)]">
            <button
              type="button"
              className="flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left text-[12px] font-medium text-[var(--lg-text-2)]"
              onClick={() => setCreateAdvanced((current) => !current)}
              aria-expanded={createAdvanced}
            >
              <span>高级设置</span>
              <span className="text-[var(--lg-text-3)]">{createAdvanced ? '收起' : '文件路径和初始正文'}</span>
            </button>
            {createAdvanced && (
              <div className="space-y-3 border-t border-[var(--lg-hairline)] px-3.5 py-3">
                <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text-2)]" htmlFor="new-doc-path">
                  文件路径（可选）
                  <input
                    id="new-doc-path"
                    className="lg-input"
                    value={previewCreatePath}
                    onChange={(event) => {
                      setCreatePathTouched(true);
                      setCreatePath(event.target.value);
                    }}
                    placeholder="guide/getting-started.mdx"
                    autoComplete="off"
                  />
                </label>
                <label className="flex flex-col gap-1.5 text-[12px] font-medium text-[var(--lg-text-2)]" htmlFor="new-doc-content">
                  初始正文（可选）
                  <textarea
                    id="new-doc-content"
                    className="lg-input lg-mono min-h-[150px] resize-y !py-3 text-[12.5px] leading-relaxed"
                    value={createContent}
                    onChange={(event) => setCreateContent(event.target.value)}
                    placeholder="创建后也可以在编辑器中继续填写正文。"
                    spellCheck={false}
                  />
                </label>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2.5">
            {showCancel && (
              <button type="button" className="lg-btn" onClick={cancelCreate} disabled={createBusy}>
                取消
              </button>
            )}
            <PrimaryActionButton type="submit" loading={createBusy} disabled={createTemplateBusy}>
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
              创建并编辑
            </PrimaryActionButton>
          </div>
        </div>
      </form>
    );
  }

  if (!doc) {
    if (!loaded) {
      return (
        <div className="flex flex-1 items-center justify-center gap-2.5 p-10 text-[13px] text-[var(--lg-text-2)]">
          <RefreshCw className="h-4 w-4 animate-spin text-[var(--lg-text-3)]" />
          正在载入空间 <code className="lg-mono">{spaceSlug}</code> 的页面和版本历史…
        </div>
      );
    }
    /* A list or page that did not arrive says nothing about whether the space is empty. */
    if (loadError) {
      return (
        <LoadError
          title={`没能载入空间 ${spaceSlug} 的页面`}
          message={loadError}
          onRetry={() => setLoadAttempt((attempt) => attempt + 1)}
        />
      );
    }
    return (
      <div className="flex min-w-0 flex-1 flex-col">
        {createOpen ? (
          renderCreatePanel(false)
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-10 text-center">
            <div className="text-[14px] font-semibold text-[var(--lg-text)]">
              空间 <code className="lg-mono">{spaceSlug}</code> 还没有页面
            </div>
            <p className="max-w-md text-[12.5px] text-[var(--lg-text-2)]">
              现在可以直接在这里创建第一个页面，也可以通过 MCP <code className="lg-mono">create_doc</code> 或 ZIP 导入。
            </p>
            <button type="button" className="lg-btn lg-btn-primary" onClick={() => leaveBlocks() && beginCreate([])}>
              <Plus className="h-3.5 w-3.5" />
              新建第一个页面
            </button>
          </div>
        )}
      </div>
    );
  }

  if (createOpen) {
    return <div className="flex min-w-0 flex-1 flex-col">{renderCreatePanel(true)}</div>;
  }

  const roomState = room.phase === 'offline' ? 'offline' : room.unsynced ? 'syncing' : 'synced';
  const statusChip = inRoom ? (
    <GlassTooltip label="多人编辑：改动实时同步给其他人，服务器每隔几秒自动保存一次">
      <span className="inline-flex cursor-default items-center gap-1.5 rounded-full border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3 py-1 text-[12px] font-medium text-[var(--lg-text-2)]">
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            roomState === 'offline'
              ? 'bg-[var(--lg-red-dot)]'
              : roomState === 'syncing'
                ? 'bg-[var(--lg-amber-dot)]'
                : 'bg-[var(--lg-green-dot)]'
          }`}
        />
        <span>多人编辑</span>
        <span>·</span>
        <span role="status" aria-label="保存状态" data-state={roomState}>
          {roomState === 'offline' ? '离线' : roomState === 'syncing' ? '同步中…' : '已同步'}
        </span>
      </span>
    </GlassTooltip>
  ) : (
    <GlassTooltip label={`正在编辑 v${doc.version}。别人先保存了新版本时会提示冲突，不会覆盖对方的内容`}>
      <span
        className="inline-flex cursor-default items-center gap-1.5 rounded-full border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-3 py-1 text-[12px] font-medium text-[var(--lg-text-2)]"
      >
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            stale
              ? 'bg-[var(--lg-red-dot)]'
              : dirty
                ? 'bg-[var(--lg-amber-dot)]'
                : 'bg-[var(--lg-green-dot)]'
          }`}
        />
        <span className="lg-mono">v{doc.version}</span>
        <span>·</span>
        <span role="status" aria-label="保存状态" data-state={saveState}>
          {saveState === 'confirm' ? '待确认' : SAVE_STATE_LABELS[saveState]}
        </span>
        {stale && <span>· 远端已更新</span>}
      </span>
    </GlassTooltip>
  );

  /* In place the editor grows with the reading page; in the editor page it fills its column. */
  const surfaceClass = inline
    ? `relative flex ${blocks ? '' : 'min-h-[60dvh]'}`
    : `relative flex min-h-[480px] flex-1 max-lg:flex-none lg:min-h-[240px] ${
        blocks ? '' : 'max-lg:h-[calc(100dvh-270px)] max-lg:min-h-[320px]'
      }`;
  const blocksPending =
    inline && (mode === 'split' || mode === 'preview' || (mode === 'blocks' && blockSpace === null && !blockSpaceFailed));

  /* On a narrow screen the block editor grows with its page, so the window is the only scroller.
     Leaving the field ends a composition too, in case the input method never says so. */
  const surface = (
    <div
      className={surfaceClass}
      onCompositionStart={() => setComposing(true)}
      onCompositionEnd={() => setComposing(false)}
      onBlur={() => setComposing(false)}
    >
      {blocksPending ? (
        <div className="ns-blocks-loading">正在载入块编辑…</div>
      ) : blocks && (roomPending || settling) ? (
        <div className="ns-blocks-loading">{settling ? '正在保存多人编辑的内容…' : '正在连接多人编辑…'}</div>
      ) : blocks ? (
        <BlockEditor
          key={`${doc.docId ?? doc.path}:${inRoom ? room.session!.room : 'solo'}`}
          value={draft}
          saved={inRoom || !handEdited.current ? doc.content : undefined}
          format={doc.path.endsWith('.md') ? 'md' : 'mdx'}
          readOnly={busy || viewOnly}
          onChange={(source) => {
            blockOutput.current = source;
            setDraft(source);
          }}
          onExit={() => setMode('edit')}
          handleRef={blockHandle}
          uploadImage={uploadImage}
          shared={inRoom ? room.session! : undefined}
          header={inRoom ? <RealtimeBar phase={room.phase} people={room.people} unsynced={room.unsynced} /> : undefined}
        />
      ) : (
        <div className="flex min-w-0 flex-1 flex-col">
          {foldableHeader && (
            <button
              type="button"
              aria-controls="doc-source"
              aria-expanded={!hiddenHeader}
              onClick={() => setFrontmatterFolded((folded) => !folded)}
              className="flex w-full shrink-0 items-center gap-1.5 border-b border-[var(--lg-hairline)] px-4 py-1.5 text-start text-[12px] text-[var(--lg-text-2)] transition-colors hover:text-[var(--lg-text)] sm:ps-5"
            >
              <ChevronRight
                aria-hidden
                className={`h-3.5 w-3.5 shrink-0 transition-transform ${hiddenHeader ? '' : 'rotate-90'}`}
                strokeWidth={1.9}
              />
              <span className="font-medium">{hiddenHeader ? '展开页头' : '收起页头'}</span>
              <span className="min-w-0 truncate text-[var(--lg-text-3)]">
                {hiddenHeader
                  ? `frontmatter ${hiddenLineCount(hiddenHeader)} 行，原样保留；标题和描述在上方修改`
                  : 'frontmatter，和上方的标题、描述是同一份'}
              </span>
            </button>
          )}
          <div className="flex min-h-0 min-w-0 flex-1">
            <div
              ref={gutterRef}
              aria-hidden
              className="lg-mono hidden w-11 shrink-0 select-none overflow-hidden pb-8 pe-3 pt-4 text-end text-[11.5px] leading-[21.5px] text-[var(--lg-text-3)] sm:block"
            >
              {sourceLines.map((_, idx) => (
                <div key={idx}>{idx + firstSourceLine}</div>
              ))}
            </div>
            <textarea
              ref={textareaRef}
              id="doc-source"
              aria-label={inline ? 'Markdown / MDX 源码' : undefined}
              className="lg-mono w-full flex-1 resize-none overflow-x-auto whitespace-pre-wrap break-words bg-transparent py-4 pe-5 ps-4 text-[12.5px] leading-[21.5px] text-[var(--lg-text)] outline-none sm:whitespace-pre sm:break-normal sm:ps-1"
              spellCheck={false}
              value={sourceText}
              readOnly={busy || viewOnly || settling}
              onPaste={(event) => uploadToSource(event.clipboardData, true, event)}
              onDrop={(event) => uploadToSource(event.dataTransfer, false, event)}
              onScroll={(event) => {
                if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop;
              }}
              onChange={(event) => {
                const nextDraft = hiddenHeader + event.target.value;
                handEdited.current = true;
                const before = parseEditorFrontmatter(sourceFull);
                const after = parseEditorFrontmatter(nextDraft);
                setDraft(nextDraft);
                if (after.title !== null && after.title !== before.title) setPageTitle(after.title ?? '');
                if (after.description !== null && after.description !== before.description) {
                  setPageDescription(after.description ?? '');
                }
              }}
            />
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className={inline ? '' : 'border-b border-[var(--lg-hairline)] px-4 py-2 sm:px-7 sm:py-5'}>
        <input
          aria-label="页面标题"
          data-sky={inline ? 'doc-title' : undefined}
          className={
            inline
              ? 'w-full bg-transparent text-[1.9rem] font-bold leading-[1.2] tracking-[-0.03em] text-[var(--lg-text)] outline-none placeholder:text-[var(--lg-text-3)]'
              : 'w-full bg-transparent text-[18px] font-semibold tracking-[-0.035em] text-[var(--lg-text)] outline-none placeholder:text-[var(--lg-text-3)] sm:text-[26px]'
          }
          value={pageTitle}
          readOnly={busy || viewOnly || compare !== null || inRoom || settling}
          title={inRoom ? '多人编辑时标题和描述请在源码模式里修改' : undefined}
          onChange={(event) => setPageTitle(event.target.value)}
          placeholder="未命名页面"
        />
        <input
          aria-label="页面描述"
          data-sky={inline ? 'doc-lead' : undefined}
          className={
            inline
              ? 'mt-2 w-full bg-transparent text-[14.5px] leading-relaxed text-[var(--lg-text-2)] outline-none placeholder:text-[var(--lg-text-3)]'
              : 'w-full bg-transparent text-[13px] text-[var(--lg-text-2)] outline-none placeholder:text-[var(--lg-text-3)] sm:mt-2'
          }
          value={pageDescription}
          readOnly={busy || viewOnly || compare !== null || inRoom || settling}
          title={inRoom ? '多人编辑时标题和描述请在源码模式里修改' : undefined}
          onChange={(event) => setPageDescription(event.target.value)}
          placeholder="添加页面描述…"
        />
      </div>
      {inline ? (
        <div className="mt-4 mb-3 flex flex-wrap items-center gap-2">
          {statusChip}
          {blockSpace && (
            <SegmentedControl
              value={blockSpaceFailed && mode === 'blocks' ? 'edit' : mode}
              onChange={changeMode}
              layoutId="inline-editor-mode-pill"
              ariaLabel="编辑视图模式"
              options={[
                { id: 'blocks' as const, label: '块编辑' },
                { id: 'edit', label: '源码' },
              ]}
            />
          )}
          <div className="ms-auto flex items-center gap-2">
            <Link className="lg-btn lg-btn-sm !h-[32px]" href={initialUrl.replace(/^\/docs/, '/edit')}>
              完整编辑器
            </Link>
            <PrimaryActionButton loading={finishing} onClick={finish} className="!h-[32px]">
              <span>完成</span>
            </PrimaryActionButton>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--lg-hairline)] px-4 py-3 max-sm:flex-col max-sm:items-stretch max-sm:gap-2 max-sm:px-3 max-sm:py-2 sm:px-5">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5 max-sm:w-full">
            <span className="lg-chip lg-mono !rounded-full !px-2.5 !py-0.5">{spaceSlug}</span>
            {statusChip}
            <button
              type="button"
              className="lg-btn lg-btn-sm !h-[28px] ms-auto lg:hidden"
              onClick={() => historyRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
            >
              <History className="h-3.5 w-3.5" strokeWidth={1.9} />
              <span>版本历史</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 max-sm:flex-nowrap max-sm:gap-2">
            <button
              type="button"
              className="lg-btn lg-btn-sm !h-[32px]"
              onClick={() => leaveBlocks() && beginCreate(docs.map((item) => item.path))}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.9} />
              <span>
                新建<span className="max-sm:hidden">页面</span>
              </span>
            </button>
            <SegmentedControl
              value={blockSpaceFailed && mode === 'blocks' ? 'edit' : mode}
              onChange={changeMode}
              layoutId="editor-mode-pill"
              ariaLabel="编辑视图模式"
              options={[
                { id: 'edit', label: '源码' },
                ...(blockSpace ? [{ id: 'blocks' as const, label: '块编辑' }] : []),
                { id: 'split', label: '分栏', hideOnMobile: true },
                { id: 'preview', label: '预览' },
              ]}
            />

            <PrimaryActionButton
              loading={saving}
              disabled={!dirty || busy || viewOnly || compare !== null || inRoom || settling}
              onClick={() => void save()}
              className="!h-[32px] max-sm:flex-1"
            >
              <span>立即保存</span>
            </PrimaryActionButton>
          </div>
        </div>
      )}

      {blockSpaceFailed && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 border-b border-[var(--lg-hairline)] bg-[var(--lg-amber-soft)] px-5 py-2.5 text-[12.5px] text-[var(--lg-amber)]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" strokeWidth={2} />
          <span className="min-w-0 flex-1">没能读取本空间的块编辑设置，现在只能编辑源码。</span>
          <button
            type="button"
            className="lg-btn lg-btn-sm shrink-0"
            onClick={() => setBlockSpaceAttempt((attempt) => attempt + 1)}
          >
            重试
          </button>
        </div>
      )}

      {viewOnly && (
        <div
          role="status"
          className="border-b border-[var(--lg-hairline)] bg-[var(--lg-amber-soft)] px-5 py-2.5 text-[12.5px] text-[var(--lg-amber)]"
        >
          {accessLevel === 'none'
            ? '你已经看不到这个页面（权限被收回，或页面已删除），修改无法保存。需要保留请先复制内容。'
            : '你对本页只有查看权限，修改无法保存。需要编辑请联系页面管理者。'}
        </div>
      )}

      {refusal && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 border-b border-[var(--lg-hairline)] bg-[var(--lg-amber-soft)] px-5 py-2.5 text-[12.5px] text-[var(--lg-amber)]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" strokeWidth={2} />
          <span className="min-w-0 flex-1">
            {refusal.message}。
            {refusal.uncertain ? '不确定这次操作是否已经生效，请刷新确认' : '这次操作没有写入任何内容'}
            {dirty ? '，未保存的草稿仍保留在本标签页' : ''}。
          </span>
          {dirty && (
            <button
              type="button"
              className="lg-btn lg-btn-sm shrink-0"
              onClick={() => void copyText(contentForSave).then(() => toast.success('草稿已复制'), fail)}
            >
              <Copy className="h-3 w-3" />
              复制草稿
            </button>
          )}
        </div>
      )}

      {!refusal && issueActive && saveIssue?.kind !== 'conflict' && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 border-b border-[var(--lg-hairline)] bg-[var(--lg-amber-soft)] px-5 py-2.5 text-[12.5px] text-[var(--lg-amber)]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" strokeWidth={2} />
          <span className="min-w-0 flex-1">
            {saveIssue?.kind === 'confirm'
              ? '块编辑里删除或改动了只读内容，自动保存已暂停。确认后点“立即保存”。'
              : `自动保存失败：${saveIssue?.message}。${retryIn === null ? '修改后会再试' : '稍后会自动重试'}，草稿暂存在本标签页。`}
          </span>
          {saveIssue?.kind === 'confirm' && (
            <button type="button" className="lg-btn lg-btn-sm shrink-0" onClick={() => void save()}>
              立即保存
            </button>
          )}
        </div>
      )}

      {saveIssue?.kind === 'conflict' && !compare && (
        <div
          role="alert"
          className="flex flex-wrap items-center gap-3 border-b border-[var(--lg-hairline)] bg-[var(--lg-amber-soft)] px-5 py-2.5 text-[12.5px] text-[var(--lg-amber)]"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" strokeWidth={2} />
          <span className="min-w-0 flex-1">
            {saveIssue.missing
              ? '页面已移动或删除，自动保存已暂停。你的修改还在本标签页。'
              : `页面已被别人改到${saveIssue.currentVersion ? ` v${saveIssue.currentVersion}` : '新版本'}，自动保存已暂停，没有覆盖对方的内容。你的修改还在本标签页。`}
          </span>
          {!saveIssue.missing && (
            <button
              type="button"
              className="lg-btn lg-btn-sm shrink-0"
              onClick={() => {
                if (!leaveBlocks()) return;
                void openCompare({
                  baseVersion: doc.version,
                  content: draft,
                  ...(mode === 'blocks' ? { blocks: true } : {}),
                  title: pageTitle,
                  description: pageDescription,
                });
              }}
            >
              对比改动
            </button>
          )}
          {doc.docId && (
            <button
              type="button"
              className="lg-btn lg-btn-sm shrink-0"
              onClick={() =>
                setConflict({
                  operation: 'save',
                  documentId: doc.docId!,
                  baseVersion: doc.version,
                  refusedAsMissing: saveIssue.missing,
                })
              }
            >
              查看详情
            </button>
          )}
        </div>
      )}

      {stale && !compare && !inRoom && !settling && !roomPending && saveIssue?.kind !== 'conflict' && (
        <div className="flex flex-wrap items-center gap-3 border-b border-[var(--lg-hairline)] bg-[var(--lg-amber-soft)] px-5 py-2.5 text-[12.5px] text-[var(--lg-amber)]">
          <AlertTriangle className="h-4 w-4 shrink-0" strokeWidth={2} />
          <span className="min-w-0 flex-1">
            页面已被更新到 <strong className="lg-mono">v{remoteVersion}</strong>，你正在编辑的是{' '}
            <code className="lg-mono">v{doc.version}</code>，直接保存会提示冲突。
          </span>
          {dirty && (
            <button
              type="button"
              className="lg-btn lg-btn-sm shrink-0"
              onClick={() => {
                if (!leaveBlocks()) return;
                void openCompare({
                  baseVersion: doc.version,
                  content: draft,
                  ...(mode === 'blocks' ? { blocks: true } : {}),
                  title: pageTitle,
                  description: pageDescription,
                });
              }}
            >
              对比改动
            </button>
          )}
          <button
            type="button"
            className="lg-btn lg-btn-sm shrink-0"
            onClick={() => {
              if (dirty && !window.confirm('载入最新版本会丢弃草稿，继续？')) return;
              discardDraft();
              open(doc.path).catch(fail);
            }}
          >
            <RefreshCw className="h-3 w-3" />
            载入最新
          </button>
        </div>
      )}

      {compare ? (
        <DraftCompare
          latest={compare.latest}
          mine={compare.mine}
          note={compare.note}
          onResume={() => {
            if (
              window.confirm(
                `继续后草稿会自动保存，整篇替换 v${compare.latest.version}，对方的改动需要你手动合并进草稿。继续？`,
              )
            ) {
              resumeDraft();
            }
          }}
          onCopy={() => void copyText(compare.mine.content).then(() => toast.success('草稿已复制'), fail)}
          onDiscard={takeLatest}
        />
      ) : inline ? (
        <div className="ns-inline flex min-w-0 flex-col rounded-[12px] border border-[var(--lg-border)] bg-[var(--lg-surface)]">
          {surface}
        </div>
      ) : (
        /* Architectural 3-column / 2-column split separated by 1px hairline dividers (Design Master 03) */
        <div
          className={`grid min-h-[540px] flex-1 divide-y divide-[var(--lg-hairline)] lg:h-[calc(100dvh-252px)] lg:min-h-[360px] lg:flex-none lg:grid-rows-[minmax(0,1fr)] lg:divide-x lg:divide-y-0 ${
            mode === 'split'
              ? 'lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_300px]'
              : 'lg:grid-cols-[minmax(0,1fr)_300px]'
          }`}
        >
          {/* Column 1: Markdown / MDX Source Editor with Line Number Gutter */}
          {mode !== 'preview' && (
            <div className="flex min-w-0 flex-col lg:min-h-0 lg:overflow-y-auto">
              <div className="flex items-center justify-between border-b border-[var(--lg-hairline)] px-5 py-2.5 text-[12px] max-sm:sr-only">
                <label htmlFor={blocks ? undefined : 'doc-source'} className="font-medium text-[var(--lg-text)]">
                  {blocks ? '块编辑' : 'Markdown / MDX 源码'} · 自动保存
                </label>
                <span className="lg-mono text-[11px] text-[var(--lg-text-3)]">
                  {lines.length} 行 · {draft.length} 字
                </span>
              </div>

              {surface}

              {preview && (
                <motion.div
                  ref={previewRef}
                  className="border-t border-[var(--lg-hairline)] bg-[var(--lg-surface-subtle)] p-4"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={APPLE_SPRING}
                >
                  <div className="mb-2 flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[12px] font-semibold text-[var(--lg-text)]">
                        <span className="lg-mono">v{preview.version}</span> 和当前版本的差异
                      </div>
                      <p className="mt-0.5 text-[11.5px] text-[var(--lg-text-3)]">
                        恢复到 v{preview.version} 时，红色的行会被删掉，绿色的行会加回来。
                      </p>
                    </div>
                    <button type="button" className="lg-btn lg-btn-sm shrink-0" onClick={() => setPreview(null)}>
                      收起
                    </button>
                  </div>
                  <div className="flex max-h-[420px] min-h-[120px] flex-col overflow-hidden rounded-[10px] border border-[var(--lg-hairline)]">
                    <DiffViewer
                      original={doc.content}
                      proposed={preview.content}
                      originalLabel={`当前版本 v${doc.version}`}
                      proposedLabel={`v${preview.version}`}
                      mode="unified"
                    />
                  </div>
                </motion.div>
              )}
            </div>
          )}

          {/* Column 2: Real-time Safe Preview */}
          {(mode === 'split' || mode === 'preview') && (
            <div className="flex min-w-0 flex-col lg:min-h-0">
              <div className="border-b border-[var(--lg-hairline)] px-5 py-2.5 text-[12px] font-medium text-[var(--lg-text)]">
                实时预览
              </div>
              <div className="min-h-[480px] flex-1 overflow-y-auto px-6 py-5 lg:min-h-0">
                <DraftPreview
                  key={`${spaceSlug}/${doc.path}`}
                  space={spaceSlug}
                  path={doc.path}
                  content={contentForSave}
                  render={renderPreview}
                />
              </div>
            </div>
          )}

          {/* Column 3: Version history (Design Master 03) */}
          <aside ref={historyRef} aria-label="版本历史" className="flex min-w-0 scroll-mt-16 flex-col lg:min-h-0">
            <div className="border-b border-[var(--lg-hairline)] px-5 py-2.5 text-[12px] font-medium text-[var(--lg-text)]">
              版本历史 · {revisions.length} 个版本
            </div>

            {!canRollback && revisions.length > 1 && (
              <p className="px-5 pt-3 text-[11.5px] leading-relaxed text-[var(--lg-text-3)]">{ROLLBACK_DENIED}。</p>
            )}
            <ol className="flex max-h-[620px] flex-1 flex-col gap-2.5 overflow-y-auto p-4 lg:max-h-none lg:min-h-0">
              {revisions.map((revision, index) => {
                const isAgent = revision.actor.type === 'api_key';
                const isSystem = revision.actor.type === 'system';
                const isViewing = preview?.version === revision.version;
                const isConfirming = confirmVersion === revision.version;
                const actorLabel = isAgent
                  ? `AI Agent · ${revision.actor.name}`
                  : isSystem
                    ? `系统 · ${revision.actor.name}`
                    : `成员 · ${revision.actor.name}`;

                return (
                  <motion.li
                    layout
                    key={`${doc.path}-${revision.version}`}
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={APPLE_SPRING}
                    className={`flex flex-col gap-2 rounded-[12px] border p-3.5 transition-colors ${
                      index === 0
                        ? 'border-[var(--lg-border-strong)] bg-[var(--lg-surface-subtle)]'
                        : 'border-[var(--lg-border)] bg-[var(--lg-sheet)] hover:border-[var(--lg-border-strong)]'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
                      <span className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[11.5px] font-medium text-[var(--lg-text)]">
                        {index === 0 && <span className="lg-status-dot !h-1.5 !w-1.5" />}
                        <span className="lg-mono font-semibold">v{revision.version}</span>
                      </span>

                      <span
                        className="lg-chip !shrink min-w-0 max-w-full truncate !rounded-full !text-[10.5px]"
                        title={actorLabel}
                      >
                        <span className="truncate">{actorLabel}</span>
                      </span>
                    </div>

                    <div className="text-[13px] font-medium leading-snug text-[var(--lg-text)]">
                      {revision.summary}
                    </div>

                    <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                      <span className="lg-mono shrink-0 text-[11px] text-[var(--lg-text-3)]">
                        {formatTime(revision.timestamp)}
                      </span>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {index === 0 ? (
                          <span className="whitespace-nowrap rounded-md bg-[var(--lg-tile)] px-2 py-1 text-[11px] font-medium text-[var(--lg-text-3)]">
                            当前版本
                          </span>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="lg-btn lg-btn-sm !h-[26px] !px-2.5 !text-[11.5px]"
                              aria-pressed={isViewing}
                              onClick={() => show(revision.version)}
                            >
                              {isViewing ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                              {isViewing ? '收起' : '对比'}
                            </button>
                            <RollbackButton
                              allowed={canRollback}
                              busy={busy}
                              confirming={isConfirming}
                              onClick={() => {
                                if (!isConfirming) return setConfirmVersion(revision.version);
                                if (dirty && !window.confirm('恢复会丢弃未保存的修改，继续？')) {
                                  setConfirmVersion(null);
                                  return;
                                }
                                void restore(doc.path, revision.version, doc.version);
                              }}
                              onBlur={() => setConfirmVersion(null)}
                            />
                          </>
                        )}
                      </div>
                    </div>

                    {isConfirming && (
                      <p role="status" className="text-[11.5px] leading-relaxed text-[var(--lg-text-2)]">
                        会用 v{revision.version} 的正文和标题生成一个新版本，页面链接和所在位置保持不变。再点一次确认。
                      </p>
                    )}
                  </motion.li>
                );
              })}

              {deleted.length > 0 && (
                <li className="mt-2 border-t border-[var(--lg-hairline)] pt-3">
                  <div className="mb-2 flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--lg-text-2)]">
                    <Trash2 className="h-3.5 w-3.5 text-[var(--lg-red)]" />
                    已删除页面
                    <Link
                      href={`/spaces/${encodeURIComponent(spaceSlug)}#trash`}
                      className="ml-auto font-normal underline underline-offset-4"
                    >
                      在回收站里预览
                    </Link>
                  </div>
                  <div className="flex flex-col gap-2">
                    {deleted.map((item) => (
                      <div
                        key={item.path}
                        className="flex items-center justify-between gap-2 rounded-[10px] border border-[var(--lg-border)] px-3 py-2"
                      >
                        <span className="lg-mono truncate text-[11.5px] text-[var(--lg-text-2)]">{item.path}</span>
                        <button
                          type="button"
                          className="lg-btn lg-btn-sm !h-[26px] shrink-0"
                          disabled={busy}
                          onClick={() => void restore(item.path, item.version, item.version)}
                        >
                          <RotateCcw className="h-3 w-3" />
                          恢复
                        </button>
                      </div>
                    ))}
                  </div>
                </li>
              )}
            </ol>
          </aside>
        </div>
      )}

      {conflict && (
        <ConflictDialog
          {...conflict}
          draft={dirty ? contentForSave : undefined}
          onLoadLatest={(path) => {
            setConflict(null);
            discardDraft();
            if (path === doc.path) void Promise.all([loadList(), open(path)]).catch(fail);
            else router.replace(buildEditorDocumentPath(spaceSlug, path));
          }}
          onClose={() => {
            setConflict(null);
            // Refreshes the page list, including deleted pages, without touching the draft.
            void loadList().catch(fail);
          }}
        />
      )}
    </div>
  );
}
