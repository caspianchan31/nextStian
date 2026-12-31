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
import { findTypedLinks } from './typed-links';

export type { BlockFormat };

/** Opening parses the page twice on the main thread, in the browser and again when saving. */
export const BLOCK_EDITOR_MAX_BYTES = 128 * 1024;
export const BLOCK_EDITOR_MAX_BLOCKS = 1000;
/** Rewriting grows faster than the page does, so dense formatting needs its own limit. */
export const BLOCK_EDITOR_MAX_NODES = 6000;
/** Link and footnote definitions make Markdown parsing grow faster than the page does. */
export const BLOCK_EDITOR_MAX_DEFINITIONS = 100;
/** GFM's autolink pass is quadratic in the length of one bracketed label. */
export const BLOCK_EDITOR_MAX_LINK_TEXT = 2048;
/** Pairing `*`, `_`, `~` and `]` is quadratic in how many one paragraph holds. */
export const BLOCK_EDITOR_MAX_DELIMITERS = 1000;
/** Bounds the parse even if the split into paragraphs below is wrong about some page. */
export const BLOCK_EDITOR_MAX_TOTAL_DELIMITERS = 12_000;

const LONG_LINK = `超过 ${BLOCK_EDITOR_MAX_LINK_TEXT} 个字符的链接文字或裸网址`;
const DENSE = '页面里的格式过于密集，请用源码模式编辑。';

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

const cells = (line: string) =>
  line
    .replace(/^[ \t>]*/, '')
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/).length;

/**
 * Why a body would take the parser far too long, found by one pass before parsing it: a paragraph
 * that keeps a `[` open for very long, or very many delimiters. Fenced code is not
 * parsed that way, and list items and table rows are each their own run of text.
 */
function parseHazard(body: string): string | null {
  let fence = '';
  let previous = '';
  let depth = 0;
  let open = 0;
  let delimiters = 0;
  let total = 0;
  let code = false;
  let list = false;
  let table = false;
  const newRun = () => {
    depth = delimiters = 0;
    code = false;
  };
  for (const line of body.split('\n')) {
    /* A backtick fence cannot carry a backtick in its info string, and a closing one carries none. */
    const [, marker, info] = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)/.exec(line) ?? [];
    if (marker && (fence ? marker.startsWith(fence) && isBlank(info) : marker[0] === '~' || !info.includes('`'))) {
      fence = fence ? '' : marker;
      newRun();
      continue;
    }
    if (fence) continue;
    if (/^[ \t>\r]*$/.test(line)) {
      newRun();
      list = table = false;
    }
    /* Only a bullet or a list that starts at 1 may interrupt a paragraph. */
    const item = /^[ \t>]*(?:[-*+]|(\d{1,9})[.)])[ \t]+[^ \t\r]/.exec(line);
    if (item && (list || !item[1] || item[1] === '1')) {
      newRun();
      list = true;
    }
    if (table) newRun();
    table ||=
      /^[ \t>]*(?:\|[ \t]*)?:?-+:?[ \t]*\|[-:| \t\r]*$/.test(line) && cells(line) === cells(previous);
    previous = line;
    let escaped = false;
    let last = '';
    for (const character of line) {
      if (!escaped) {
        if (character === '[') depth += 1;
        /* A `]` inside inline code closes nothing. */
        else if (character === ']' && depth && !code) depth -= 1;
        else if (character === '`' && last !== '`') code = !code;
      }
      if (character === ']' || character === '*' || character === '_' || character === '~') {
        delimiters += 1;
        total += 1;
      }
      escaped = !escaped && character === '\\';
      last = character;
      open = depth ? open + 1 : 0;
      if (open > BLOCK_EDITOR_MAX_LINK_TEXT * 4) return `页面里有${LONG_LINK}，请用源码模式编辑。`;
      if (delimiters > BLOCK_EDITOR_MAX_DELIMITERS || total > BLOCK_EDITOR_MAX_TOTAL_DELIMITERS) return DENSE;
    }
  }
  return null;
}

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

/** The addresses the writer typed as plain text, which are written as links. */
function typedTargets(block: Block, out = new Set<string>()): Set<string> {
  for (const item of block.inline ?? []) {
    if (item.kind === 'text') for (const link of findTypedLinks(item.text)) out.add(link.href);
  }
  block.blocks?.forEach((child) => typedTargets(child, out));
  return out;
}

/**
 * Whether `written` reads as `expected`, with every link still leading where it led. A link that
 * appears on top of those may only be an address as typed, never one that took in the text after it.
 */
function readsAs(written: Block, expected: Block): boolean {
  if (!same(comparable(written), comparable(expected))) return false;
  const found = linkTargets(written);
  const targets = linkTargets(expected);
  let from = 0;
  if (!targets.every((target) => (from = found.indexOf(target, from) + 1) > 0)) return false;
  const known = new Set(targets);
  let typed: Set<string> | undefined;
  return found.every(
    (target) => known.has(target) || /^[\x21-\x7e]*$/.test(target) || (typed ??= typedTargets(expected)).has(target),
  );
}

/** Stand-ins for the definitions one block refers to, so its references resolve on their own. */
function definitionsFor(node: SourceNode, out = new Set<string>()): Set<string> {
  const label = (node as { label?: string; identifier?: string }).label ?? (node as { identifier?: string }).identifier;
  if (node.type === 'linkReference' || node.type === 'imageReference') out.add(`[${label}]: #`);
  if (node.type === 'footnoteReference') out.add(`[^${label}]: x`);
  node.children?.forEach((child) => definitionsFor(child, out));
  return out;
}

function labelLength(node: SourceNode): number {
  if (node.type === 'image' || node.type === 'imageReference') return ((node as { alt?: string }).alt ?? '').length;
  if (node.type !== 'link' && node.type !== 'linkReference') return 0;
  const start = node.children?.[0]?.position?.start.offset;
  const end = node.children?.at(-1)?.position?.end.offset;
  return start === undefined || end === undefined ? 0 : end - start;
}

function measure(nodes: SourceNode[], out = { nodes: 0, definitions: 0, label: 0 }) {
  for (const node of nodes) {
    out.nodes += 1;
    if (node.type === 'definition' || node.type === 'footnoteDefinition') out.definitions += 1;
    out.label = Math.max(out.label, labelLength(node));
    measure(node.children ?? [], out);
  }
  return out;
}

/** Whether a link about to be written has a label too long to parse back in reasonable time. */
function hasLongLink(block: Block): boolean {
  let open: string | undefined;
  let length = 0;
  for (const item of block.inline ?? []) {
    const href = item.marks.find((mark) => mark.type === 'link')?.href;
    if (href !== undefined) {
      length = (href === open ? length : 0) + (item.kind === 'text' ? item.text.length : 1);
      if (length > BLOCK_EDITOR_MAX_LINK_TEXT) return true;
    } else if (item.kind === 'text') {
      if (findTypedLinks(item.text).some(({ start, end }) => end - start > BLOCK_EDITOR_MAX_LINK_TEXT)) return true;
    }
    open = href;
  }
  return block.blocks?.some(hasLongLink) === true;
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
  const hazard = parseHazard(body);
  if (hazard) return refuse(hazard);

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
  if (size.nodes > BLOCK_EDITOR_MAX_NODES) return refuse(DENSE);
  if (size.definitions > BLOCK_EDITOR_MAX_DEFINITIONS) {
    return refuse(`页面里的链接引用和脚注定义超过 ${BLOCK_EDITOR_MAX_DEFINITIONS} 条，请用源码模式编辑。`);
  }
  if (size.label > BLOCK_EDITOR_MAX_LINK_TEXT) return refuse(`页面里有${LONG_LINK}，请用源码模式编辑。`);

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
  const rewritesCleanly = (document: BlockDocument, doc: ProseNode) => {
    try {
      const written = serializeBlockDocument({ ...document, originals: new Map() }, doc);
      return mismatch(written, format, canonicalDocument(document.content)) < 0;
    } catch {
      /* One block that writes unparsable MDX is found by checking the blocks one by one. */
      return false;
    }
  };

  try {
    let document = build();
    if (canonicalDocument(document.content).some(hasLongLink)) return refuse(`页面里有${LONG_LINK}，请用源码模式编辑。`);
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
  /* A segment with no content of its own, such as a lone `&#x20;`, has no block to match. */
  const written = segments.flatMap((segment) => {
    const json = blockToJson(segment.node, body);
    const block = json && canonicalBlock(json);
    return json && !block ? [] : [{ segment, block }];
  });
  const index = expected.findIndex((block, position) => {
    if (!written[position]) return true;
    const { segment, block: reread } = written[position];
    if (block.type === 'opaqueBlock') return trimBlank(unixLines(body.slice(segment.start, segment.end))) !== block.text;
    return !reread || !readsAs(reread, block);
  });
  if (index >= 0) return index;
  return written.length === expected.length ? -1 : expected.length;
}

const listMarker = (raw: string) =>
  /* `- - -` and `* * *` are rules, not lists. */
  /^\s*([-*_])[ \t]*(?:\1[ \t]*){2,}(?:\r?\n|$)/.test(raw)
    ? null
    : /^\s*(?:([-*+])|\d{1,9}([.)]))(?:\s|$)/.exec(raw);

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
    const blocks = canonicalDocument(doc.toJSON() as JSONContent);
    const long = blocks.findIndex(hasLongLink);
    if (long >= 0) return { ok: false, reason: `第 ${long + 1} 个内容块里有${LONG_LINK}，请切换到源码模式。` };
    source = serializeBlockDocument(document, doc);
    const hazard = parseHazard(splitFrontmatter(source).body);
    if (hazard) return { ok: false, reason: hazard };
    index = mismatch(source, document.format, blocks);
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
