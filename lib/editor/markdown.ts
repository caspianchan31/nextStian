import type { JSONContent } from '@tiptap/core';
import { unified } from 'unified';
import remarkGfm from 'remark-gfm';
import remarkMdx from 'remark-mdx';
import remarkStringify from 'remark-stringify';
import { remarkStrictMath } from '../docs/math-plugin';
import type { MdNode } from '../docs/validate';
import { markKey, unixLines, type Block, type Inline, type Mark } from './canonical';
import { splitTypedLinks } from './typed-links';

export type BlockFormat = 'md' | 'mdx';

export interface SourceNode extends Omit<MdNode, 'children'> {
  children?: SourceNode[];
  ordered?: boolean | null;
  start?: number | null;
  spread?: boolean | null;
  checked?: boolean | null;
  align?: (string | null)[] | null;
  title?: string | null;
}

// ---------------------------------------------------------------------------
// Markdown syntax tree -> editor JSON
// ---------------------------------------------------------------------------

/** Thrown for syntax the editor schema has no place for; the block stays read only. */
class Unsupported extends Error {}

const unsupported = (): never => {
  throw new Unsupported();
};

const OPAQUE_INLINE: Record<string, string> = {
  image: '图片',
  imageReference: '引用式图片',
  linkReference: '引用式链接',
  footnoteReference: '脚注',
  inlineMath: '行内公式',
  mdxJsxTextElement: '行内组件',
  mdxTextExpression: '表达式',
  html: 'HTML 注释',
};

const OPAQUE_BLOCK: Record<string, string> = {
  math: '公式块',
  html: 'HTML 注释',
  definition: '引用链接定义',
  footnoteDefinition: '脚注定义',
  mdxjsEsm: 'import / export 语句',
  mdxFlowExpression: '表达式或注释',
};

export function opaqueLabel(node: SourceNode): string {
  if (node.type === 'mdxJsxFlowElement' && node.name === 'Video') return '视频';
  if (node.type === 'mdxJsxFlowElement') return `<${node.name ?? ''}> 组件`;
  return OPAQUE_BLOCK[node.type] ?? '暂不支持的写法';
}

type JsonMark = { type: string; attrs?: Record<string, unknown> };

/** Where Chinese text goes on: sentence punctuation, or a bracket the address never opened. */
function addressEnd(value: string): number {
  const open: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if ('，。；：！？、…'.includes(character)) return index;
    const closed = '）】》」』'.indexOf(character);
    if (closed >= 0) {
      if (open.pop() !== '（【《「『'[closed]) return index;
    } else if ('（【《「『'.includes(character)) open.push(character);
  }
  return value.length;
}

/**
 * GFM ends a bare address at a space only, so in Chinese text the punctuation and words after it
 * are read as part of it. Full-width punctuation is where the address really ends.
 */
function splitBareAddress(node: SourceNode, source: string): { head: string; tail: string; href: string } | null {
  const [text, ...rest] = node.children ?? [];
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (rest.length || text?.type !== 'text' || node.title || start === undefined || end === undefined) return null;
  const value = text.value ?? '';
  const url = node.url ?? '';
  const at = addressEnd(value);
  if (at <= 0 || at === value.length || source.slice(start, end) !== value || !url.endsWith(value)) return null;
  const tail = value.slice(at);
  return { head: value.slice(0, at), tail, href: url.slice(0, -tail.length) };
}

function inlineToJson(nodes: SourceNode[], source: string, marks: JsonMark[] = []): JSONContent[] {
  const withMarks = (node: JSONContent): JSONContent => (marks.length ? { ...node, marks } : node);
  return nodes.flatMap((node): JSONContent[] => {
    switch (node.type) {
      case 'text':
        return node.value ? [withMarks({ type: 'text', text: unixLines(node.value) })] : [];
      case 'inlineCode':
        return [{ type: 'text', text: unixLines(node.value ?? ''), marks: [...marks, { type: 'code' }] }];
      case 'break':
        return [withMarks({ type: 'hardBreak' })];
      case 'strong':
      case 'emphasis':
      case 'delete': {
        const type = node.type === 'strong' ? 'bold' : node.type === 'emphasis' ? 'italic' : 'strike';
        if (marks.some((mark) => mark.type === type)) unsupported();
        return inlineToJson(node.children ?? [], source, [...marks, { type }]);
      }
      case 'link': {
        if (!node.children?.length || marks.some((mark) => mark.type === 'link')) unsupported();
        const bare = splitBareAddress(node, source);
        const link = { type: 'link', attrs: { href: bare?.href ?? node.url ?? '', title: node.title ?? null } };
        if (!bare) return inlineToJson(node.children!, source, [...marks, link]);
        return [
          { type: 'text', text: bare.head, marks: [...marks, link] },
          withMarks({ type: 'text', text: bare.tail }),
        ];
      }
      default: {
        const label = OPAQUE_INLINE[node.type] ?? unsupported();
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (start === undefined || end === undefined) unsupported();
        const raw = source.slice(start, end);
        /* A multi line slice would carry the quote and list prefixes of its container. */
        if (/[\r\n]/.test(raw)) unsupported();
        return [withMarks({ type: 'opaqueInline', attrs: { raw, label } })];
      }
    }
  });
}

const paragraph = (content: JSONContent[] = []): JSONContent =>
  content.length ? { type: 'paragraph', content } : { type: 'paragraph' };

function calloutAttributes(node: SourceNode): { title: string | null; type: string | null } {
  const attrs: { title: string | null; type: string | null } = { title: null, type: null };
  for (const attribute of node.attributes ?? []) {
    const { name, value } = attribute;
    if (attribute.type !== 'mdxJsxAttribute' || (name !== 'title' && name !== 'type')) unsupported();
    if (typeof value !== 'string' || attrs[name as 'title' | 'type'] !== null) unsupported();
    attrs[name as 'title' | 'type'] = value as string;
  }
  return attrs;
}

/** A heading or a table cell is one line of Markdown, so a break in it cannot be written back. */
function singleLine(nodes: SourceNode[] = []): SourceNode[] {
  const visit = (node: SourceNode) => {
    if (node.type === 'break') unsupported();
    node.children?.forEach(visit);
  };
  nodes.forEach(visit);
  return nodes;
}

function toJson(node: SourceNode, source: string, top: boolean): JSONContent {
  const blocks = (): JSONContent[] => {
    const content = (node.children ?? []).map((child) => toJson(child, source, false));
    return content.length ? content : [paragraph()];
  };

  switch (node.type) {
    case 'paragraph':
      return paragraph(inlineToJson(node.children ?? [], source));
    case 'heading': {
      const content = inlineToJson(singleLine(node.children), source);
      return { type: 'heading', attrs: { level: node.depth }, ...(content.length ? { content } : {}) };
    }
    case 'thematicBreak':
      return { type: 'horizontalRule' };
    case 'code': {
      const text = unixLines(node.value ?? '');
      return {
        type: 'codeBlock',
        attrs: { language: node.lang ?? null, meta: node.meta ?? null },
        ...(text ? { content: [{ type: 'text', text }] } : {}),
      };
    }
    case 'blockquote':
      return { type: 'blockquote', content: blocks() };
    case 'list': {
      const items = node.children ?? [];
      const tasks = items.filter((item) => typeof item.checked === 'boolean').length;
      if (tasks > 0 && (tasks !== items.length || node.ordered)) unsupported();
      const content = items.map((item) => {
        const inner = (item.children ?? []).map((child) => toJson(child, source, false));
        if (inner.length === 0) inner.push(paragraph());
        if (inner[0].type !== 'paragraph') unsupported();
        return {
          type: tasks ? 'taskItem' : 'listItem',
          attrs: { spread: item.spread === true, ...(tasks ? { checked: item.checked === true } : {}) },
          content: inner,
        };
      });
      const spread = node.spread === true;
      if (node.ordered) return { type: 'orderedList', attrs: { start: node.start ?? 1, spread }, content };
      return { type: tasks ? 'taskList' : 'bulletList', attrs: { spread }, content };
    }
    case 'table': {
      const rows = node.children ?? [];
      const width = rows[0]?.children?.length ?? 0;
      if (!width || rows.some((row) => row.children?.length !== width)) unsupported();
      return {
        type: 'table',
        content: rows.map((row, rowIndex) => ({
          type: 'tableRow',
          content: row.children!.map((cell, column) => ({
            type: rowIndex === 0 ? 'tableHeader' : 'tableCell',
            attrs: { align: node.align?.[column] ?? null },
            content: [paragraph(inlineToJson(singleLine(cell.children), source))],
          })),
        })),
      };
    }
    case 'mdxJsxFlowElement': {
      if (!top || node.name !== 'Callout') unsupported();
      return { type: 'callout', attrs: calloutAttributes(node), content: blocks() };
    }
    default:
      return unsupported();
  }
}

/** `null` when the editor cannot hold this block. */
export function blockToJson(node: SourceNode, source: string): JSONContent | null {
  try {
    return toJson(node, source, true);
  } catch (error) {
    if (error instanceof Unsupported) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Canonical blocks -> Markdown
// ---------------------------------------------------------------------------

/** The character the output so far ends with; a mark closes on a delimiter. */
function lastWritten(node: SourceNode | undefined): string {
  if (!node) return '';
  if (node.type === 'text' || node.type === 'html') return (node.value ?? '').slice(-1);
  if (node.type === 'break') return '\n';
  if (node.type === 'inlineCode') return '`';
  return node.type === 'link' ? ')' : '*';
}

function inlineToMdast(items: Inline[], applied: ReadonlySet<string> = new Set()): SourceNode[] {
  const out: SourceNode[] = [];
  const pending = (item: Inline) => item.marks.filter((m) => m.type !== 'code' && !applied.has(markKey(m)));
  for (let index = 0; index < items.length; ) {
    const item = items[index];
    const marks = pending(item);
    if (marks.length === 0) {
      if (item.kind === 'break') out.push({ type: 'break' });
      else if (item.kind === 'opaque') out.push({ type: 'html', value: item.raw });
      else if (item.marks.some((m) => m.type === 'code')) out.push({ type: 'inlineCode', value: item.text });
      else if (item.marks.some((m) => m.type === 'link')) out.push({ type: 'text', value: item.text });
      else out.push(...splitTypedLinks(item.text, lastWritten(out[out.length - 1])));
      index += 1;
      continue;
    }
    let best: { mark: Mark; end: number } | undefined;
    for (const mark of marks) {
      let end = index;
      while (end < items.length && pending(items[end]).some((m) => markKey(m) === markKey(mark))) end += 1;
      if (!best || end > best.end) best = { mark, end };
    }
    const { mark, end } = best!;
    const children = inlineToMdast(items.slice(index, end), new Set([...applied, markKey(mark)]));
    if (mark.type === 'link') {
      /* Always `[text](url)`: a bare URL would take in the punctuation and text that follow it. */
      out.push({ type: 'link', url: mark.href, title: mark.title ?? null, children });
    } else {
      const type = mark.type === 'bold' ? 'strong' : mark.type === 'italic' ? 'emphasis' : 'delete';
      out.push({ type, children });
    }
    index = end;
  }
  return out;
}

function toMdast(block: Block): SourceNode {
  const attrs = block.attrs ?? {};
  const blocks = () => (block.blocks ?? []).map((child) => toMdast(child));
  switch (block.type) {
    case 'paragraph':
      return { type: 'paragraph', children: inlineToMdast(block.inline ?? []) };
    case 'heading':
      return { type: 'heading', depth: attrs.level as number, children: inlineToMdast(block.inline ?? []) };
    case 'codeBlock':
      return {
        type: 'code',
        lang: attrs.language as string | null,
        meta: attrs.meta as string | null,
        value: block.text ?? '',
      };
    case 'horizontalRule':
      return { type: 'thematicBreak' };
    case 'blockquote':
      return { type: 'blockquote', children: blocks() };
    case 'bulletList':
    case 'orderedList':
    case 'taskList': {
      const loose = attrs.spread === true;
      const items = (block.blocks ?? []).map((item) => {
        const children = (item.blocks ?? []).map((child) => toMdast(child));
        const checked = item.type === 'taskItem' ? item.attrs?.checked === true : null;
        return { type: 'listItem', spread: loose, checked, children };
      });
      return {
        type: 'list',
        ordered: block.type === 'orderedList',
        start: block.type === 'orderedList' ? ((attrs.start as number) ?? 1) : null,
        spread: loose,
        children: items,
      };
    }
    case 'table':
      return {
        type: 'table',
        align: (block.blocks?.[0]?.blocks ?? []).map((cell) => (cell.attrs?.align as string | null) ?? null),
        children: (block.blocks ?? []).map((row) => ({
          type: 'tableRow',
          children: (row.blocks ?? []).map((cell) => ({
            type: 'tableCell',
            children: inlineToMdast(cell.inline ?? []),
          })),
        })),
      };
    case 'callout':
      return {
        type: 'mdxJsxFlowElement',
        name: 'Callout',
        attributes: (['title', 'type'] as const)
          .filter((name) => typeof attrs[name] === 'string')
          .map((name) => ({ type: 'mdxJsxAttribute', name, value: attrs[name] as string })),
        children: blocks(),
      };
    default:
      return { type: 'html', value: block.text ?? '' };
  }
}

/** Bare URLs and `[#id]` heading anchors read the same unescaped, and stay readable that way. */
const VERBATIM = /((?:https?:\/\/|www\.)[A-Za-z0-9\-._~:/?#@!$&'*+,;=%]+|\[#[\p{L}\p{N}_-]+\](?=\s*$))/u;

interface TextState {
  stack: string[];
  safe: (value: string, info: Record<string, unknown>) => string;
}

const unescapeIntraword = (value: string) =>
  value.replace(/(\p{L}|\p{N})\\_(?=\p{L}|\p{N})/gu, '$1_').replace(/([+\-.\w])\\@(?=[\-.\w])/g, '$1@');

/* A literal non-breaking space would be invisible in the source editor. */
const showNonBreaking = (value: string) => value.replace(/\u00a0/g, '&nbsp;');

function textHandler(node: SourceNode, _parent: unknown, state: TextState, info: Record<string, unknown>): string {
  /* Nothing links itself inside `[...]`, so a label is escaped like any other text. */
  if (state.stack.includes('label')) return showNonBreaking(unescapeIntraword(state.safe(node.value ?? '', info)));
  const parts = (node.value ?? '').split(VERBATIM);
  return parts
    .map((part, index) => {
      if (!part) return '';
      if (index % 2) return part;
      /* Matches are never empty, so the neighbour is at most two parts away. */
      const before = (parts[index - 1] || parts[index - 2] || '').slice(-1) || (info.before as string);
      const after = (parts[index + 1] || parts[index + 2] || '').slice(0, 1) || (info.after as string);
      return showNonBreaking(unescapeIntraword(state.safe(part, { ...info, before, after })));
    })
    .join('');
}

/* Inside a list `---` could be read as a setext underline or, after a bullet, as the whole line. */
const thematicBreakHandler = (_node: unknown, _parent: unknown, state: TextState) =>
  state.stack.includes('list') ? '___' : '---';

function createStringifier(format: BlockFormat) {
  let processor: any = unified()
    .use(remarkStringify, {
      bullet: '-',
      bulletOther: '*',
      emphasis: '*',
      strong: '*',
      fence: '`',
      fences: true,
      listItemIndent: 'one',
      resourceLink: true,
      unsafe: [{ character: '$', inConstruct: 'phrasing' }],
      handlers: { text: textHandler as never, thematicBreak: thematicBreakHandler as never },
    })
    .use(remarkGfm, { tablePipeAlign: false })
    .use(remarkStrictMath);
  if (format === 'mdx') processor = processor.use(remarkMdx);
  return processor.freeze();
}

const stringifiers: Partial<Record<BlockFormat, ReturnType<typeof createStringifier>>> = {};

export function blockToMarkdown(
  block: Block,
  format: BlockFormat,
  options: { bullet?: '-' | '*'; delimiter?: '.' | ')' } = {},
): string {
  if (block.type === 'opaqueBlock') return block.text ?? '';
  if (block.type === 'paragraph' && !block.inline?.length) return '';
  const processor = (stringifiers[format] ??= createStringifier(format));
  let output = String(processor.stringify({ type: 'root', children: [toMdast(block)] } as never));
  let end = output.length;
  while (output[end - 1] === '\n') end -= 1;
  output = output.slice(0, end);
  if (options.bullet === '*' && /List$/.test(block.type)) output = output.replace(/^- /gm, '* ');
  if (options.delimiter === ')' && block.type === 'orderedList') output = output.replace(/^(\d+)\. /gm, '$1) ');
  /* At the start of an MDX line these words would begin an ESM statement. */
  if (format === 'mdx' && block.type === 'paragraph') {
    output = output.replace(/^(import|export)(?=\s)/gm, (word) => `&#x${word.charCodeAt(0).toString(16)};${word.slice(1)}`);
  }
  return output;
}
