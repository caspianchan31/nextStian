import type { JSONContent } from '@tiptap/core';
import type { Node as ProseNode, Schema } from '@tiptap/pm/model';
import { parseBody, splitFrontmatter } from '../docs/validate';
import {
  canonicalBlock,
  canonicalDocument,
  comparable,
  isBlank,
  linkTargets,
  trimBlank,
  unixLines,
  type Block,
} from './canonical';
import { blockToJson, blockToMarkdown, opaqueLabel, type BlockFormat, type SourceNode } from './markdown';
import { blockSchema } from './schema';

export type { BlockFormat };

/** Opening parses the page twice on the main thread, in the browser and again when saving. */
export const BLOCK_EDITOR_MAX_BYTES = 128 * 1024;
export const BLOCK_EDITOR_MAX_BLOCKS = 1000;
/** Rewriting grows faster than the page does, so dense formatting needs its own limit. */
export const BLOCK_EDITOR_MAX_NODES = 6000;
/** Link and footnote definitions make Markdown parsing grow faster than the page does. */
export const BLOCK_EDITOR_MAX_DEFINITIONS = 100;

export interface BlockDocument {
  source: string;
  format: BlockFormat;
  /** Frontmatter and the blank lines after it, byte for byte. */
  head: string;
  tail: string;
  eol: '\n' | '\r\n';
  raws: string[];
  /** `gaps[i]` separates block `i` from block `i + 1`. */
  gaps: string[];
  content: JSONContent;
  /** Reasons shown to the writer; the blocks are read only. */
  opaque: string[];
  schema: Schema;
  originals: Map<string, number[]>;
  keys: WeakMap<ProseNode, string>;
  markdown: WeakMap<ProseNode, string>;
}

export type OpenResult = { ok: true; document: BlockDocument } | { ok: false; reason: string };

interface Segment {
  start: number;
  end: number;
  node: SourceNode;
}

let cachedSchema: Schema | undefined;
const schema = () => (cachedSchema ??= blockSchema());

const refuse = (reason: string): OpenResult => ({ ok: false, reason });

function segmentBody(body: string, format: BlockFormat): Segment[] | null {
  const root = parseBody(body, format) as SourceNode;
  const segments: Segment[] = [];
  let previousEnd = 0;
  for (const node of root.children ?? []) {
    let start = node.position?.start.offset;
    let end = node.position?.end.offset;
    if (start === undefined || end === undefined) return null;
    const lineStart = body.lastIndexOf('\n', start - 1) + 1;
    if (isBlank(body.slice(lineStart, start))) start = Math.max(lineStart, previousEnd);
    while (end > start && isBlank(body[end - 1])) end -= 1;
    if (start < previousEnd || !isBlank(body.slice(previousEnd, start))) return null;
    segments.push({ start, end, node });
    previousEnd = end;
  }
  return isBlank(body.slice(previousEnd)) ? segments : null;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Whether `written` reads as `expected`, with every link still leading where it led. */
function readsAs(written: Block, expected: Block): boolean {
  if (!same(comparable(written), comparable(expected))) return false;
  const found = linkTargets(written);
  let from = 0;
  return linkTargets(expected).every((target) => (from = found.indexOf(target, from) + 1) > 0);
}

/** Stand-ins for the definitions one block refers to, so its references resolve on their own. */
function definitionsFor(node: SourceNode, out = new Set<string>()): Set<string> {
  const label = (node as { label?: string; identifier?: string }).label ?? (node as { identifier?: string }).identifier;
  if (node.type === 'linkReference' || node.type === 'imageReference') out.add(`[${label}]: #`);
  if (node.type === 'footnoteReference') out.add(`[^${label}]: x`);
  node.children?.forEach((child) => definitionsFor(child, out));
  return out;
}

function measure(nodes: SourceNode[], out = { nodes: 0, definitions: 0 }) {
  for (const node of nodes) {
    out.nodes += 1;
    if (node.type === 'definition' || node.type === 'footnoteDefinition') out.definitions += 1;
    measure(node.children ?? [], out);
  }
  return out;
}

/**
 * Whether writing one block back from the editor's own data reads as the same block. Only used to
 * find the culprit when the whole page check fails.
 */
function survivesRewrite(json: JSONContent, node: SourceNode, format: BlockFormat): boolean {
  const block = canonicalBlock(json);
  if (!block) return false;
  try {
    const written = blockToMarkdown(block, format);
    const definitions = [...definitionsFor(node)].join('\n\n');
    const body = definitions ? `${written}\n\n${definitions}` : written;
    const root = parseBody(body, format) as SourceNode;
    const reread = (root.children ?? []).filter(
      (child) => !child.position || child.position.start.offset! < written.length,
    );
    if (reread.length !== 1) return false;
    const again = blockToJson(reread[0], body);
    const result = again && canonicalBlock(again);
    return !!result && readsAs(result, block);
  } catch {
    return false;
  }
}

export function openBlockDocument(source: string, format: BlockFormat): OpenResult {
  if (new TextEncoder().encode(source).length > BLOCK_EDITOR_MAX_BYTES) {
    return refuse(`页面超过 ${BLOCK_EDITOR_MAX_BYTES / 1024} KiB，请用源码模式编辑。`);
  }
  const { body: fullBody } = splitFrontmatter(source);
  const body = fullBody.replace(/^(?:[ \t]*\r?\n)+/, '');
  const head = source.slice(0, source.length - body.length);

  let segments: Segment[] | null;
  try {
    segments = segmentBody(body, format);
  } catch (error) {
    return refuse(`页面语法无法解析：${(error as Error).message}`);
  }
  if (!segments) return refuse('页面里有无法定位到任何内容块的文字，往返结果无法保证一致。');
  if (segments.length > BLOCK_EDITOR_MAX_BLOCKS) {
    return refuse(`页面超过 ${BLOCK_EDITOR_MAX_BLOCKS} 个内容块，请用源码模式编辑。`);
  }
  const size = measure(segments.map(({ node }) => node));
  if (size.nodes > BLOCK_EDITOR_MAX_NODES) {
    return refuse('页面里的格式过于密集，请用源码模式编辑。');
  }
  if (size.definitions > BLOCK_EDITOR_MAX_DEFINITIONS) {
    return refuse(`页面里的链接引用和脚注定义超过 ${BLOCK_EDITOR_MAX_DEFINITIONS} 条，请用源码模式编辑。`);
  }

  const raws = segments.map(({ start, end }) => body.slice(start, end));
  const gaps = segments.slice(1).map(({ start }, index) => body.slice(segments[index].end, start));
  const opaqueBlock = (index: number): JSONContent => ({
    type: 'opaqueBlock',
    attrs: { raw: raws[index], label: opaqueLabel(segments[index].node) },
  });
  const content = segments.map(({ node }, index) => blockToJson(node, body) ?? opaqueBlock(index));

  const build = (): BlockDocument => ({
    source,
    format,
    head,
    tail: body.slice(segments.at(-1)?.end ?? 0),
    eol: source.includes('\r\n') ? '\r\n' : '\n',
    raws,
    gaps,
    content: { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] },
    opaque: content.filter((json) => json.type === 'opaqueBlock').map((json) => String(json.attrs!.label)),
    schema: schema(),
    originals: new Map(),
    keys: new WeakMap(),
    markdown: new WeakMap(),
  });

  /** Rewrites every editable block at once and reads the result back. */
  const rewritesCleanly = (document: BlockDocument, doc: ProseNode) =>
    mismatch(serializeBlockDocument({ ...document, originals: new Map() }, doc), format, canonicalDocument(document.content)) < 0;

  try {
    let document = build();
    let doc = document.schema.nodeFromJSON(document.content);
    doc.check();
    if (!rewritesCleanly(document, doc)) {
      content.forEach((json, index) => {
        if (json.type !== 'opaqueBlock' && !survivesRewrite(json, segments[index].node, format)) {
          content[index] = opaqueBlock(index);
        }
      });
      document = build();
      doc = document.schema.nodeFromJSON(document.content);
      if (!rewritesCleanly(document, doc)) return refuse('整页重新写出后与原内容不一致。');
    }
    content.forEach((_, index) => {
      const key = JSON.stringify(doc.child(index).toJSON());
      document.originals.set(key, [...(document.originals.get(key) ?? []), index]);
    });
    if (serializeBlockDocument(document, doc) !== source) return refuse('未改动时的往返结果与原文不一致。');
    return { ok: true, document };
  } catch (error) {
    return refuse(`页面结构超出块编辑的支持范围：${(error as Error).message}`);
  }
}

/** Index of the first block that `source` does not read back as, or -1. */
function mismatch(source: string, format: BlockFormat, expected: Block[]): number {
  const body = splitFrontmatter(source).body.replace(/^(?:[ \t]*\r?\n)+/, '');
  const segments = segmentBody(body, format);
  if (!segments) return 0;
  const index = expected.findIndex((block, position) => {
    const segment = segments[position];
    if (!segment) return true;
    if (block.type === 'opaqueBlock') return trimBlank(unixLines(body.slice(segment.start, segment.end))) !== block.text;
    const json = blockToJson(segment.node, body);
    const reread = json && canonicalBlock(json);
    return !reread || !readsAs(reread, block);
  });
  if (index >= 0) return index;
  return segments.length === expected.length ? -1 : expected.length;
}

const listMarker = (raw: string) => /^\s*(?:([-*+])|\d{1,9}([.)]))(?:\s|$)/.exec(raw);

/**
 * The MDX for an editor state. Untouched blocks, and the spacing between untouched neighbours,
 * are copied from the source; only changed blocks are written anew.
 */
export function serializeBlockDocument(document: BlockDocument, doc: ProseNode): string {
  const { raws, gaps, eol, format, originals, keys, markdown } = document;
  const parts: { raw: string; index: number | undefined }[] = [];
  let previousIndex = -1;

  doc.forEach((node) => {
    let key = keys.get(node);
    if (key === undefined) keys.set(node, (key = JSON.stringify(node.toJSON())));
    const candidates = originals.get(key);
    const index = candidates?.find((candidate) => candidate > previousIndex) ?? candidates?.[0];
    let raw = index === undefined ? markdown.get(node) : raws[index];
    if (raw === undefined) {
      const block = canonicalBlock(node.toJSON() as JSONContent);
      raw =
        node.type.name === 'opaqueBlock'
          ? String(node.attrs.raw)
          : block
            ? blockToMarkdown(block, format).replace(/\r?\n/g, eol)
            : '';
      markdown.set(node, raw);
    }
    if (raw === '') return;

    /* Two lists with the same marker would be read as one. */
    const marker = listMarker(raw);
    const previous = parts.length ? listMarker(parts[parts.length - 1].raw) : null;
    if (marker && previous && marker[1] === previous[1] && marker[2] === previous[2]) {
      const block = canonicalBlock(node.toJSON() as JSONContent);
      if (block && /List$/.test(block.type)) {
        raw = blockToMarkdown(block, format, {
          bullet: previous[1] === '-' ? '*' : '-',
          delimiter: previous[2] === '.' ? ')' : '.',
        }).replace(/\r?\n/g, eol);
      }
    }

    parts.push({ raw, index });
    if (index !== undefined) previousIndex = index;
  });

  let out = document.head;
  if (parts.length && out && !out.endsWith('\n')) out += eol;
  parts.forEach((part, position) => {
    if (position > 0) {
      const before = parts[position - 1].index;
      out += before !== undefined && part.index === before + 1 ? gaps[before] : `${eol}${eol}`;
    }
    out += part.raw;
  });
  if (!parts.length) return raws.length ? out : `${out}${document.tail}`;
  return `${out}${raws.length ? document.tail : eol}`;
}

export type VerifyResult = { ok: true; source: string } | { ok: false; reason: string };

/** Run before saving: the MDX must read back as exactly what the editor shows. */
export function verifyBlockDocument(document: BlockDocument, doc: ProseNode): VerifyResult {
  let source: string;
  let index: number;
  try {
    source = serializeBlockDocument(document, doc);
    index = mismatch(source, document.format, canonicalDocument(doc.toJSON() as JSONContent));
  } catch (error) {
    return { ok: false, reason: `写出的 MDX 无法解析：${(error as Error).message}` };
  }
  if (index < 0) return { ok: true, source };
  return {
    ok: false,
    reason: `第 ${index + 1} 个内容块无法原样写成 MDX，请调整格式或切换到源码模式。`,
  };
}

function collectOpaque(node: JSONContent, out: string[] = []): string[] {
  if (node.type === 'opaqueBlock' || node.type === 'opaqueInline') {
    out.push(unixLines(String(node.attrs?.raw ?? '')));
  }
  for (const child of node.content ?? []) collectOpaque(child, out);
  return out;
}

/** Read only content the writer has removed since opening, so a save can ask first. */
export function removedOpaque(document: BlockDocument, doc: ProseNode): string[] {
  const kept = collectOpaque(doc.toJSON() as JSONContent);
  return collectOpaque(document.content).filter((raw) => {
    const index = kept.indexOf(raw);
    if (index < 0) return true;
    kept.splice(index, 1);
    return false;
  });
}
