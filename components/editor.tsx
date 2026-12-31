'use client';

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import dynamic from 'next/dynamic';
import { useRouter } from 'next/navigation';
import { motion } from 'motion/react';
import {
  AlertTriangle,
  Check,
  Copy,
  Eye,
  EyeOff,
  Info,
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
} from '@/lib/client/assets';
import {
  editorDraftKey,
  readEditorDraft,
  removeEditorDraft,
  writeEditorDraft,
  type EditorDraft,
} from '@/lib/client/editor-drafts';
import { describeSaveFailure } from '@/lib/client/editor-save-error';
import { pageLink } from '@/lib/client/page-tree';
import { DEFAULT_SPACE_SLUG, extractSpaceFromPathname, fetchSpace } from '@/lib/client/spaces';
import { refreshStats, useStats } from '@/lib/client/stats';
import { useUnsavedGuard } from '@/lib/client/unsaved-guard';
import type { BlockEditorHandle } from './block-editor';
import { mayLeaveBlocks, removedQuestion } from '@/lib/editor/leave';
import { isSaveShortcut } from '@/lib/editor/shortcuts';
import { ConflictDialog } from './collab/conflict-dialog';
import { DiffViewer } from './diff-viewer';
import {
  APPLE_SPRING,
  GlassTooltip,
  PrimaryActionButton,
  SegmentedControl,
} from './ui/liquid-primitives';
import { LoadError } from './load-error';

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

type PreviewBlock =
  | { type: 'h1' | 'h2' | 'h3'; text: string }
  | { type: 'code'; text: string; lang?: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'quote'; text: string }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'callout'; title?: string; body: string }
  | { type: 'cards'; cards: { title: string; description?: string }[] }
  | { type: 'p'; text: string };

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

function readAttr(tag: string, name: string): string | undefined {
  const match = new RegExp(`${name}=(?:"([^"]*)"|'([^']*)')`).exec(tag);
  return match?.[1] ?? match?.[2];
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function renderInline(text: string): ReactNode[] {
  /* The pattern below retries from every opening mark, so a very long run is shown as it is. */
  if (text.length > 10_000) return [text];
  const tokens: ReactNode[] = [];
  const pattern = /(!\[([^\]]*)\]\(([^)]+)\)|`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\(([^)]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(<Fragment key={idx++}>{text.slice(lastIndex, match.index)}</Fragment>);
    }
    const raw = match[0];
    if (raw.startsWith('![')) {
      const alt = match[2] ?? '';
      const src = match[3] ?? '';
      const safe = /^(?:https?:\/\/|\/)/.test(src);
      if (safe) {
        tokens.push(
          <img
            key={idx++}
            src={src}
            alt={alt}
            loading="lazy"
            decoding="async"
            className="my-2 max-h-[320px] max-w-full rounded-[10px] border border-[var(--lg-border)] object-contain"
          />,
        );
      } else {
        tokens.push(<span key={idx++}>{alt || src}</span>);
      }
    } else if (raw.startsWith('`')) {
      tokens.push(
        <code
          key={idx++}
          className="lg-mono rounded-md border border-[var(--lg-hairline)] bg-[var(--lg-surface-subtle)] px-1.5 py-0.5 text-[12px] text-[var(--lg-text)]"
        >
          {raw.slice(1, -1)}
        </code>,
      );
    } else if (raw.startsWith('**')) {
      tokens.push(
        <strong key={idx++} className="font-semibold text-[var(--lg-text)]">
          {raw.slice(2, -2)}
        </strong>,
      );
    } else if (raw.startsWith('*')) {
      tokens.push(<em key={idx++}>{raw.slice(1, -1)}</em>);
    } else if (match[4] && match[5]) {
      const href = match[5];
      const safe = /^(?:https?:\/\/|\/|#)/.test(href);
      tokens.push(
        safe ? (
          <a key={idx++} href={href} className="underline decoration-[var(--lg-border-strong)] underline-offset-2 text-[var(--lg-text)]">
            {match[4]}
          </a>
        ) : (
          <span key={idx++}>{match[4]}</span>
        ),
      );
    }
    lastIndex = pattern.lastIndex;
  }
  if (lastIndex < text.length) {
    tokens.push(<Fragment key={idx++}>{text.slice(lastIndex)}</Fragment>);
  }
  return tokens;
}

function PreviewCodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative overflow-hidden rounded-[12px] border border-[var(--lg-border)] bg-[var(--lg-code-bg)]">
      <div className="flex items-center justify-between border-b border-[var(--lg-hairline)] px-3.5 py-1.5">
        <span className="lg-mono text-[10.5px] uppercase tracking-wider text-[var(--lg-text-3)]">
          {lang || 'text'}
        </span>
        <button
          type="button"
          aria-label="复制代码"
          className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-[var(--lg-text-3)] hover:bg-[var(--lg-accent-soft)] hover:text-[var(--lg-text)]"
          onClick={() =>
            copyText(code).then(
              () => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              },
              () => undefined,
            )
          }
        >
          {copied ? <Check className="h-3.5 w-3.5 text-[var(--lg-green-dot)]" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
      </div>
      <pre className="lg-mono overflow-x-auto p-3.5 text-[12px] leading-relaxed text-[var(--lg-text)]">{code}</pre>
    </div>
  );
}

/** Shown when the page moved on under a draft: the writer compares, then picks what to keep. */
function DraftCompare({
  latest,
  mine,
  onResume,
  onCopy,
  onDiscard,
}: {
  latest: Doc;
  mine: EditorDraft;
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
          页面现在是 v{latest.version}，你的草稿基于 v{mine.baseVersion}，还没有保存。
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

/** Lightweight safe preview renderer (pure React elements, zero HTML injection). */
function SafeMarkdownPreview({ source }: { source: string }) {
  const { title, description, blocks } = useMemo(() => {
    const { title: fmTitle, description: fmDesc, body } = parseEditorFrontmatter(source);
    const lines = body.split(/\r?\n/);
    const out: PreviewBlock[] = [];
    let i = 0;

    while (i < lines.length) {
      const startI = i;
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        i++;
        continue;
      }

      if (trimmed.startsWith('```')) {
        const lang = trimmed.slice(3).trim();
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        out.push({ type: 'code', text: codeLines.join('\n'), lang });
        continue;
      }

      if (/^<Callout\b/.test(trimmed)) {
        const titleAttr = readAttr(trimmed, 'title');
        const bodyLines: string[] = [];
        if (!trimmed.includes('</Callout>')) {
          const rest = trimmed.replace(/^<Callout\b[^>]*>/, '').trim();
          if (rest) bodyLines.push(rest);
          i++;
          while (i < lines.length && !lines[i].includes('</Callout>')) {
            bodyLines.push(lines[i]);
            i++;
          }
          if (i < lines.length) {
            const beforeClose = lines[i].replace(/<\/Callout>.*$/, '').trim();
            if (beforeClose) bodyLines.push(beforeClose);
            i++;
          }
        } else {
          const inner = trimmed.replace(/^<Callout\b[^>]*>/, '').replace(/<\/Callout>.*$/, '').trim();
          if (inner) bodyLines.push(inner);
          i++;
        }
        out.push({ type: 'callout', title: titleAttr, body: bodyLines.join(' ').trim() });
        continue;
      }

      if (/^<Cards\b/.test(trimmed)) {
        const cards: { title: string; description?: string }[] = [];
        i++;
        while (i < lines.length && !lines[i].includes('</Cards>')) {
          const cardLine = lines[i].trim();
          if (/^<Card\b/.test(cardLine)) {
            const cTitle = readAttr(cardLine, 'title');
            const cDesc = readAttr(cardLine, 'description');
            if (cTitle) cards.push({ title: cTitle, description: cDesc });
          }
          i++;
        }
        if (i < lines.length) i++;
        if (cards.length > 0) out.push({ type: 'cards', cards });
        continue;
      }

      if (
        trimmed.includes('|') &&
        i + 1 < lines.length &&
        /^\|?\s*[-:]+\s*(\|\s*[-:]+\s*)+\|?$/.test(lines[i + 1].trim())
      ) {
        const headers = splitTableRow(trimmed);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i].trim().includes('|')) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        out.push({ type: 'table', headers, rows });
        continue;
      }

      if (line.startsWith('### ')) {
        out.push({ type: 'h3', text: line.slice(4) });
        i++;
        continue;
      }
      if (line.startsWith('## ')) {
        out.push({ type: 'h2', text: line.slice(3) });
        i++;
        continue;
      }
      if (line.startsWith('# ')) {
        out.push({ type: 'h1', text: line.slice(2) });
        i++;
        continue;
      }

      if (trimmed.startsWith('> ')) {
        const qLines: string[] = [];
        while (i < lines.length && lines[i].trim().startsWith('> ')) {
          qLines.push(lines[i].trim().slice(2));
          i++;
        }
        out.push({ type: 'quote', text: qLines.join(' ') });
        continue;
      }

      if (/^\s*[-*]\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*]\s+/, ''));
          i++;
        }
        out.push({ type: 'list', ordered: false, items });
        continue;
      }

      if (/^\s*\d+\.\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
          i++;
        }
        out.push({ type: 'list', ordered: true, items });
        continue;
      }

      const para: string[] = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !lines[i].startsWith('#') &&
        !lines[i].trimStart().startsWith('```') &&
        !lines[i].trim().startsWith('> ') &&
        !/^\s*(?:[-*]|\d+\.)\s+/.test(lines[i]) &&
        !/^<(?:Callout|Cards)\b/.test(lines[i].trim())
      ) {
        para.push(lines[i]);
        i++;
      }
      if (para.length > 0) {
        out.push({ type: 'p', text: para.join(' ') });
      }
      if (i === startI) i++;
    }

    return { title: fmTitle, description: fmDesc, blocks: out };
  }, [source]);

  if (!title && blocks.length === 0) {
    return <p className="text-[13px] text-[var(--lg-text-3)]">暂无正文内容可预览。</p>;
  }

  return (
    <div className="flex flex-col gap-3.5 break-words text-[13.5px] leading-[1.75] text-[var(--lg-text-2)]">
      {title && (
        <div className="border-b border-[var(--lg-hairline)] pb-3">
          <h1 className="text-[1.45rem] font-bold tracking-[-0.025em] text-[var(--lg-text)]">{title}</h1>
          {description && <p className="mt-1 text-[13px] text-[var(--lg-text-2)]">{description}</p>}
        </div>
      )}

      {blocks.map((block, index) => {
        if (block.type === 'h1') {
          return (
            <h1 key={index} className="text-[1.3rem] font-bold tracking-tight text-[var(--lg-text)]">
              {renderInline(block.text)}
            </h1>
          );
        }
        if (block.type === 'h2') {
          return (
            <h2 key={index} className="mt-2 text-[1.1rem] font-semibold tracking-tight text-[var(--lg-text)]">
              {renderInline(block.text)}
            </h2>
          );
        }
        if (block.type === 'h3') {
          return (
            <h3 key={index} className="mt-1 text-[0.95rem] font-semibold text-[var(--lg-text)]">
              {renderInline(block.text)}
            </h3>
          );
        }
        if (block.type === 'code') {
          return <PreviewCodeBlock key={index} code={block.text} lang={block.lang} />;
        }
        if (block.type === 'callout') {
          return (
            <div
              key={index}
              className="flex flex-col gap-1 rounded-[12px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] px-4 py-3"
            >
              <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--lg-text)]">
                <Info className="h-3.5 w-3.5 shrink-0 text-[var(--lg-text-2)]" strokeWidth={2} />
                <span>{block.title ?? '提示'}</span>
              </div>
              {block.body && <p className="text-[13px] text-[var(--lg-text-2)]">{renderInline(block.body)}</p>}
            </div>
          );
        }
        if (block.type === 'cards') {
          return (
            <div key={index} className="grid gap-2.5 sm:grid-cols-2">
              {block.cards.map((card, cIdx) => (
                <div
                  key={cIdx}
                  className="rounded-[12px] border border-[var(--lg-border)] bg-[var(--lg-surface-subtle)] p-3.5"
                >
                  <div className="text-[13px] font-semibold text-[var(--lg-text)]">{card.title}</div>
                  {card.description && (
                    <div className="mt-1 text-[12px] leading-snug text-[var(--lg-text-2)]">{card.description}</div>
                  )}
                </div>
              ))}
            </div>
          );
        }
        if (block.type === 'table') {
          return (
            <div key={index} className="overflow-x-auto rounded-[12px] border border-[var(--lg-border)]">
              <table className="w-full border-collapse text-[12.5px]">
                <thead>
                  <tr className="border-b border-[var(--lg-border)] bg-[var(--lg-surface-subtle)]">
                    {block.headers.map((h, hIdx) => (
                      <th key={hIdx} className="px-3 py-2 text-start font-semibold text-[var(--lg-text-2)]">
                        {renderInline(h)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--lg-hairline)]">
                  {block.rows.map((row, rIdx) => (
                    <tr key={rIdx}>
                      {row.map((cell, cIdx) => (
                        <td key={cIdx} className="px-3 py-2 text-[var(--lg-text-2)]">
                          {renderInline(cell)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        if (block.type === 'quote') {
          return (
            <blockquote
              key={index}
              className="border-l-2 border-[var(--lg-border-strong)] ps-3.5 text-[13px] italic text-[var(--lg-text-2)]"
            >
              {renderInline(block.text)}
            </blockquote>
          );
        }
        if (block.type === 'list') {
          const Tag = block.ordered ? 'ol' : 'ul';
          return (
            <Tag key={index} className={`${block.ordered ? 'list-decimal' : 'list-disc'} space-y-1 ps-5`}>
              {block.items.map((item, idx) => (
                <li key={idx}>{renderInline(item)}</li>
              ))}
            </Tag>
          );
        }
        return (
          <p key={index} className="break-words">
            {renderInline(block.text)}
          </p>
        );
      })}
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

const ROLLBACK_DENIED = '回滚到旧版本需要空间的 admin 或 owner 角色';

/** Mirrors `restoreRevision`: rolling back needs the space `admin` scope, whatever the page grant says. */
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
      {confirming ? '确认回滚' : '回滚'}
    </button>
  );
}

export function Editor({
  initialUrl,
  startCreate = false,
  parentId,
  canRollback,
}: {
  initialUrl: string;
  startCreate?: boolean;
  parentId?: string;
  canRollback: boolean;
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
  /* The server's page next to the writer's draft. `stored`: the draft is only in storage so far. */
  const [compare, setCompare] = useState<{ latest: Doc; mine: EditorDraft; stored: boolean } | null>(null);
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
  const gutterRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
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
    if (blockSpace === false && mode === 'blocks') setMode('edit');
  }, [blockSpace, mode]);

  /** A draft written in the block editor goes back there, so removals are still asked about. */
  const reopenDraft = useCallback((mine: EditorDraft) => {
    if (mine.blocks) setMode('blocks');
    handEdited.current = !mine.blocks;
  }, []);
  const [pageAccess, setPageAccess] = useState<{ documentId: string; level: string } | null>(null);

  const createParentOptions = useMemo(() => {
    const byParent = new Map<string, DocInfo[]>();
    for (const item of docs) {
      const key = item.parentId ?? '';
      const bucket = byParent.get(key) ?? [];
      bucket.push(item);
      byParent.set(key, bucket);
    }
    for (const bucket of byParent.values()) bucket.sort((a, b) => a.path.localeCompare(b.path));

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
  }, [docs]);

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

  /* Untouched paths are chosen by the server; this mirrors its parent-directory rule for the preview. */
  const previewCreatePath = useMemo(() => {
    if (createPathTouched || !createParentId) return createPath;
    const parentPath = docs.find((item) => item.docId === createParentId)?.path;
    if (!parentPath) return createPath;
    const segments = parentPath.replace(/\.mdx?$/i, '').split('/');
    if (segments.at(-1)?.toLowerCase() === 'index') segments.pop();
    return suggestCreateDocPath(
      docs.map((item) => item.path),
      [...segments, `${slugifyDocumentName(createTitle)}.mdx`].join('/'),
    );
  }, [createParentId, createPath, createPathTouched, createTitle, docs]);

  const insertAtCursor = useCallback((markdown: string) => {
    if (blockHandle.current) {
      blockHandle.current.insertImage(markdown);
      toast.success('已插入图片', { description: markdown });
      return;
    }
    const textarea = textareaRef.current;
    if (!textarea) {
      setDraft((prev) => (prev.endsWith('\n') || prev === '' ? `${prev}${markdown}\n` : `${prev}\n${markdown}\n`));
      toast.success('已插入图片 Markdown');
      return;
    }

    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? start;

    const { value, caret } = insertEditorMarkdown(textarea.value, markdown, start, end);
    setDraft(value);

    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(caret, caret);
    });
    toast.success('已插入光标处', { description: markdown });
  }, []);

  useEffect(() => {
    if (!doc || createOpen || compare) return;
    return registerAssetInsertHandler(insertAtCursor);
  }, [compare, createOpen, doc, insertAtCursor]);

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

  /* Auto-fallback from split to edit on viewports < 1024px where split tab is hidden */
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 1023px)');
    const sync = () => {
      if (mq.matches) setMode((current) => (current === 'split' ? 'edit' : current));
    };
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);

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
      setCreateOpen(true);
    },
    [parentId],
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
        const target =
          list.find((item) => comparableDocumentUrl(item.url) === comparableDocumentUrl(initialUrl)) ??
          list.find((item) => item.url === `/docs/${spaceSlug}`) ??
          list[0];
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
  }, [beginCreate, initialUrl, loadAttempt, loadList, open, spaceSlug, startCreate]);

  useEffect(() => {
    /* An undecided draft must not be overwritten by whatever is typed meanwhile. */
    if (!doc || compare?.stored) return;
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
  }, [compare, dirty, doc, draft, mode, pageDescription, pageTitle, spaceSlug]);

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

  useUnsavedGuard(
    dirty || (createOpen && createContent.trim() !== ''),
    dirty
      ? '有未保存的修改。离开后草稿只暂存在当前标签页，确定离开？'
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
    if (createBusy) return;
    const relPath = normalizeEditorDocPath(createPath);
    const title = createTitle.trim();
    const selectedParentId = createParentId.trim();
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
        ...(createPathTouched ? { path: relPath } : {}),
        ...(selectedParentId ? { parentId: selectedParentId } : {}),
        ...(!createPathTouched && createContent.startsWith('---') ? {} : { title }),
        ...(createDescription.trim() ? { description: createDescription.trim() } : {}),
        content: createContent,
      });
      setCreateOpen(false);
      await afterWrite(result.path);
      router.replace(buildEditorDocumentPath(spaceSlug, result.path));
      toast.success('文档创建成功', { description: `${spaceSlug}/${result.path}` });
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
    const query = new URLSearchParams({ space: spaceSlug, documentId });
    try {
      const data = await api<{ effective: { viewer: { level: string } } }>(`/api/admin/doc/permissions?${query}`);
      setPageAccess({ documentId, level: data.effective.viewer.level });
    } catch (failed) {
      if (failed instanceof ApiError && [403, 404].includes(failed.status)) {
        setPageAccess({ documentId, level: 'none' });
      }
    }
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

  async function save() {
    if (!doc || busy || !dirty || compare || viewOnly) return;
    let content = contentForSave;
    if (blockHandle.current) {
      const source = checkedBlocks(blockHandle.current);
      if (source === null) return;
      content = metadataDirty ? updateEditorFrontmatter(source, pageTitle, pageDescription) : source;
    }
    const fromBlocks = blockHandle.current !== null || draft === blockOutput.current;
    setBusy(true);
    try {
      const relPath = normalizeEditorDocPath(doc.path);
      const result = await api<{ version: number }>('/api/admin/doc', 'PUT', {
        space: spaceSlug,
        path: relPath,
        content,
        expectedVersion: doc.version,
        ...(fromBlocks ? { editor: 'blocks' } : {}),
      });
      toast.dismiss(SAVE_REFUSED_TOAST);
      discardDraft();
      await afterWrite(relPath);
      toast.success('保存成功', { description: `${spaceSlug}/${relPath} 已写入 v${result.version}` });
    } catch (error) {
      void recheckAccess(error);
      // A moved or deleted page answers `not_found` to a save by path.
      if (error instanceof ApiError && error.body.error === 'invalid_content') blockOutput.current = null;
      if (doc.docId && error instanceof ApiError && ['version_conflict', 'not_found'].includes(error.body.error ?? '')) {
        setConflict({
          operation: 'save',
          documentId: doc.docId,
          baseVersion: doc.version,
          refusedAsMissing: error.body.error === 'not_found',
        });
      } else if (describeSaveFailure(error).kind === 'blocks_disabled') {
        blockOutput.current = null;
        setBlockSpace(false);
        setMode('edit');
        toast.error('该空间已关闭块编辑', {
          description: '草稿仍在源码编辑框中，再次保存会按源码写入。',
          duration: 10000,
        });
      } else reportRefusal(error);
    } finally {
      setBusy(false);
    }
  }

  const saveRef = useRef(save);
  saveRef.current = save;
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
      toast.success('版本回滚成功', {
        description: `${spaceSlug}/${relPath} 恢复自 v${version}，记录为 v${result.version}`,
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

  function cancelCreate() {
    setCreateOpen(false);
    if (startCreate && doc) router.replace(buildEditorDocumentPath(spaceSlug, doc.path));
  }

  function renderCreatePanel(showCancel: boolean) {
    return (
      <section className="border-b border-[var(--lg-hairline)] bg-[var(--lg-surface-subtle)] px-5 py-5">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-4">
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--lg-text)]">
              {createParentId ? '新建子页面' : docs.length === 0 ? '创建空间的第一篇文档' : '新建文档'}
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
              onChange={(event) => setCreateParentId(event.target.value)}
            >
              <option value="">空间根目录</option>
              {createParentOptions.map(({ item, depth }) => (
                <option key={item.docId ?? item.path} value={item.docId ?? ''}>
                  {'　'.repeat(depth)}{item.title || item.path}
                </option>
              ))}
            </select>
            <span className="text-[11px] font-normal text-[var(--lg-text-3)]">
              {createParentTrail.length > 0
                ? `当前位置：${createParentTrail.join(' / ')} / 新页面`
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
              placeholder="这篇文档会解决什么问题？"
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
              <span className="text-[var(--lg-text-3)]">{createAdvanced ? '收起' : '路径、格式和初始正文'}</span>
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
            <PrimaryActionButton loading={createBusy} onClick={() => void createDocument()}>
              <Plus className="h-3.5 w-3.5" strokeWidth={2} />
              创建并编辑
            </PrimaryActionButton>
          </div>
        </div>
      </section>
    );
  }

  if (!doc) {
    if (!loaded) {
      return (
        <div className="flex flex-1 items-center justify-center gap-2.5 p-10 text-[13px] text-[var(--lg-text-2)]">
          <RefreshCw className="h-4 w-4 animate-spin text-[var(--lg-text-3)]" />
          正在载入空间 <code className="lg-mono">{spaceSlug}</code> 的文档与修订历史…
        </div>
      );
    }
    /* A list or page that did not arrive says nothing about whether the space is empty. */
    if (loadError) {
      return (
        <LoadError
          title={`没能载入空间 ${spaceSlug} 的文档`}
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
              空间 <code className="lg-mono">{spaceSlug}</code> 暂无可编辑文档
            </div>
            <p className="max-w-md text-[12.5px] text-[var(--lg-text-2)]">
              现在可以直接在这里创建首篇文档，也可以通过 MCP <code className="lg-mono">create_doc</code> 或 ZIP 导入。
            </p>
            <button type="button" className="lg-btn lg-btn-primary" onClick={() => leaveBlocks() && beginCreate([])}>
              <Plus className="h-3.5 w-3.5" />
              新建第一篇文档
            </button>
          </div>
        )}
      </div>
    );
  }

  if (createOpen) {
    return <div className="flex min-w-0 flex-1 flex-col">{renderCreatePanel(true)}</div>;
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="border-b border-[var(--lg-hairline)] px-4 py-2 sm:px-7 sm:py-5">
        <input
          aria-label="页面标题"
          className="w-full bg-transparent text-[18px] font-semibold tracking-[-0.035em] text-[var(--lg-text)] outline-none placeholder:text-[var(--lg-text-3)] sm:text-[26px]"
          value={pageTitle}
          readOnly={busy || viewOnly || compare !== null}
          onChange={(event) => setPageTitle(event.target.value)}
          placeholder="未命名页面"
        />
        <input
          aria-label="页面描述"
          className="w-full bg-transparent text-[13px] text-[var(--lg-text-2)] outline-none placeholder:text-[var(--lg-text-3)] sm:mt-2"
          value={pageDescription}
          readOnly={busy || viewOnly || compare !== null}
          onChange={(event) => setPageDescription(event.target.value)}
          placeholder="添加页面描述…"
        />
      </div>
      {/* Compact 1-row Editor Toolbar directly under integrated topbar (Design Master 03) */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--lg-hairline)] px-4 py-3 max-sm:flex-col max-sm:items-stretch max-sm:gap-2 max-sm:px-3 max-sm:py-2 sm:px-5">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5 max-sm:w-full max-sm:flex-nowrap">
          <span className="lg-chip lg-mono !rounded-full !px-2.5 !py-0.5">{spaceSlug}</span>
          <select
            aria-label="选择文档"
            className="lg-input !w-auto max-w-[260px] !rounded-[9px] !py-1.5 font-medium max-sm:min-w-0 max-sm:flex-1"
            value={doc.path}
            onChange={(event) => {
              const next = docs.find((item) => item.path === event.target.value);
              if (!next) return;
              if (dirty && !window.confirm('放弃未保存的修改？')) return;
              /* A draft still waiting for a decision stays for the next visit. */
              if (!compare?.stored) discardDraft();
              if (comparableDocumentUrl(next.url) === comparableDocumentUrl(initialUrl)) {
                open(next.path).catch(fail);
              } else {
                router.replace(next.url.replace(/^\/docs/, '/edit'));
              }
            }}
          >
            {docs.map((item) => (
              <option key={item.path} value={item.path}>
                {item.title} ({item.path})
              </option>
            ))}
          </select>

          <GlassTooltip label={`乐观锁校验：expectedVersion = ${doc.version}`}>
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
              <span>{stale ? '远端已更新' : dirty ? '未保存' : '已同步'}</span>
            </span>
          </GlassTooltip>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 max-sm:flex-nowrap max-sm:gap-2">
          <button
            type="button"
            className="lg-btn lg-btn-sm !h-[32px]"
            onClick={() => leaveBlocks() && beginCreate(docs.map((item) => item.path))}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.9} />
            <span>
              新建<span className="max-sm:hidden">文档</span>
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
            loading={busy}
            disabled={!dirty || viewOnly || compare !== null}
            onClick={save}
            className="!h-[32px] max-sm:flex-1"
          >
            <span>保存快照</span>
          </PrimaryActionButton>
        </div>
      </div>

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

      {stale && !compare && (
        <div className="flex flex-wrap items-center gap-3 border-b border-[var(--lg-hairline)] bg-[var(--lg-amber-soft)] px-5 py-2.5 text-[12.5px] text-[var(--lg-amber)]">
          <AlertTriangle className="h-4 w-4 shrink-0" strokeWidth={2} />
          <span className="min-w-0 flex-1">
            远端文档已更新至 <strong className="lg-mono">v{remoteVersion}</strong>，当前草稿基于{' '}
            <code className="lg-mono">v{doc.version}</code>，直接保存将被乐观锁拒绝。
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
          onResume={() => {
            if (
              window.confirm(
                `之后保存会用草稿整篇替换 v${compare.latest.version}，对方的改动需要你手动合并进草稿。继续？`,
              )
            ) {
              resumeDraft();
            }
          }}
          onCopy={() => void copyText(compare.mine.content).then(() => toast.success('草稿已复制'), fail)}
          onDiscard={takeLatest}
        />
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
                  {blocks ? '块编辑' : 'Markdown / MDX 源码'} · ⌘S 保存
                </label>
                <span className="lg-mono text-[11px] text-[var(--lg-text-3)]">
                  {lines.length} 行 · {draft.length} 字
                </span>
              </div>

              {/* On a narrow screen the block editor grows with its page, so the window is the only scroller. */}
              <div
                className={`relative flex min-h-[480px] flex-1 max-lg:flex-none lg:min-h-[240px] ${
                  blocks ? '' : 'max-lg:h-[calc(100dvh-270px)] max-lg:min-h-[320px]'
                }`}
              >
                {blocks ? (
                  <BlockEditor
                    key={doc.docId ?? doc.path}
                    value={draft}
                    saved={handEdited.current ? undefined : doc.content}
                    format={doc.path.endsWith('.md') ? 'md' : 'mdx'}
                    readOnly={busy || viewOnly}
                    onChange={(source) => {
                      blockOutput.current = source;
                      setDraft(source);
                    }}
                    onExit={() => setMode('edit')}
                    handleRef={blockHandle}
                  />
                ) : (
                  <>
                    <div
                      ref={gutterRef}
                      aria-hidden
                      className="lg-mono hidden w-11 shrink-0 select-none overflow-hidden pb-8 pe-3 pt-4 text-end text-[11.5px] leading-[21.5px] text-[var(--lg-text-3)] sm:block"
                    >
                      {lines.map((_, idx) => (
                        <div key={idx}>{idx + 1}</div>
                      ))}
                    </div>
                    <textarea
                      ref={textareaRef}
                      id="doc-source"
                      className="lg-mono w-full flex-1 resize-none overflow-x-auto whitespace-pre-wrap break-words bg-transparent py-4 pe-5 ps-4 text-[12.5px] leading-[21.5px] text-[var(--lg-text)] outline-none sm:whitespace-pre sm:break-normal sm:ps-1"
                      spellCheck={false}
                      value={draft}
                      readOnly={busy || viewOnly}
                      onScroll={(event) => {
                        if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop;
                      }}
                      onChange={(event) => {
                        const nextDraft = event.target.value;
                        handEdited.current = true;
                        const before = parseEditorFrontmatter(draft);
                        const after = parseEditorFrontmatter(nextDraft);
                        setDraft(nextDraft);
                        if (after.title !== null && after.title !== before.title) setPageTitle(after.title ?? '');
                        if (after.description !== null && after.description !== before.description) {
                          setPageDescription(after.description ?? '');
                        }
                      }}
                    />
                  </>
                )}
              </div>

              {preview && (
                <motion.div
                  ref={previewRef}
                  className="border-t border-[var(--lg-hairline)] bg-[var(--lg-surface-subtle)] p-4"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={APPLE_SPRING}
                >
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-[12px] font-semibold text-[var(--lg-text)]">
                      历史快照 <span className="lg-mono">v{preview.version}</span>（只读）
                    </span>
                    <button type="button" className="lg-btn lg-btn-sm" onClick={() => setPreview(null)}>
                      收起
                    </button>
                  </div>
                  <pre className="lg-code max-h-60">{preview.content}</pre>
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
                <SafeMarkdownPreview source={draft} />
              </div>
            </div>
          )}

          {/* Column 3: Revision Timeline (Design Master 03) */}
          <aside className="flex min-w-0 flex-col lg:min-h-0">
            <div className="border-b border-[var(--lg-hairline)] px-5 py-2.5 text-[12px] font-medium text-[var(--lg-text)]">
              修订时间轴 · {revisions.length} 个快照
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
                        {index === 0 && <span className="text-[var(--lg-text-2)]">· 当前生效</span>}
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
                        <button
                          type="button"
                          className="lg-btn lg-btn-sm !h-[26px] !px-2.5 !text-[11.5px]"
                          onClick={() => show(revision.version)}
                        >
                          {isViewing ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                          {isViewing ? '收起' : '查看'}
                        </button>

                        {index === 0 ? (
                          <span className="whitespace-nowrap rounded-md bg-[var(--lg-tile)] px-2 py-1 text-[11px] font-medium text-[var(--lg-text-3)]">
                            当前版本
                          </span>
                        ) : (
                          <RollbackButton
                            allowed={canRollback}
                            busy={busy}
                            confirming={isConfirming}
                            onClick={() => {
                              if (!isConfirming) return setConfirmVersion(revision.version);
                              if (dirty && !window.confirm('回滚会丢弃未保存的草稿，继续？')) {
                                setConfirmVersion(null);
                                return;
                              }
                              void restore(doc.path, revision.version, doc.version);
                            }}
                            onBlur={() => setConfirmVersion(null)}
                          />
                        )}
                      </div>
                    </div>
                  </motion.li>
                );
              })}

              {deleted.length > 0 && (
                <li className="mt-2 border-t border-[var(--lg-hairline)] pt-3">
                  <div className="mb-2 flex items-center gap-1.5 text-[11.5px] font-semibold text-[var(--lg-text-2)]">
                    <Trash2 className="h-3.5 w-3.5 text-[var(--lg-red)]" />
                    已删除页面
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
