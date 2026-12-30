import type { JSONContent } from '@tiptap/core';

/**
 * The canonical form of a block document: what the serializer writes. `comparable` additionally
 * folds what reads the same either way, and is what the round-trip test looks at.
 */
export interface Mark {
  type: 'link' | 'bold' | 'italic' | 'strike' | 'code';
  href?: string;
  title?: string;
}

export type Inline =
  | { kind: 'text'; text: string; marks: Mark[] }
  | { kind: 'break'; marks: Mark[] }
  | { kind: 'opaque'; raw: string; marks: Mark[] };

export interface Block {
  type: string;
  attrs?: Record<string, unknown>;
  blocks?: Block[];
  inline?: Inline[];
  text?: string;
}

const MARK_ORDER: Mark['type'][] = ['link', 'bold', 'italic', 'strike', 'code'];

const markKeys = new WeakMap<Mark, string>();

export function markKey(mark: Mark): string {
  let key = markKeys.get(mark);
  if (key === undefined) markKeys.set(mark, (key = JSON.stringify([mark.type, mark.href ?? '', mark.title ?? ''])));
  return key;
}

const sameMarks = (a: Mark[], b: Mark[]) =>
  a === b || (a.length === b.length && a.every((mark, index) => markKey(mark) === markKey(b[index])));

export const unixLines = (value: string) => value.replace(/\r\n?/g, '\n');

/*
 * Whitespace as CommonMark trims it. JavaScript's `\s` and `trim` also take full-width and
 * non-breaking spaces, which are content.
 */
export const isBlank = (value: string) => /^[ \t\r\n]*$/.test(value);

/* A loop, because a regular expression anchored at the end retries at every blank of a long run. */
export function trimBlank(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isBlank(value[start])) start += 1;
  while (end > start && isBlank(value[end - 1])) end -= 1;
  return value.slice(start, end);
}

/** GFM turns a bare URL into a link on its own, so such a link and plain text are the same content. */
export function isLiteralLink(text: string, mark: Mark): boolean {
  if (mark.title || !mark.href) return false;
  if (/^https?:\/\/\S+$/i.test(text)) return mark.href === text;
  if (/^www\.\S+$/i.test(text)) return mark.href === `http://${text}`;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) && mark.href === `mailto:${text}`;
}

/* The nodes of one link share its attributes, so a long address is only serialized once. */
const linkMarks = new WeakMap<object, Mark>();

function readLink(attrs: Record<string, unknown>): Mark {
  let mark = linkMarks.get(attrs);
  if (!mark) {
    mark = { type: 'link', href: String(attrs.href ?? ''), ...(attrs.title ? { title: String(attrs.title) } : {}) };
    linkMarks.set(attrs, mark);
  }
  return mark;
}

function readMarks(node: JSONContent): Mark[] {
  const marks: Mark[] = (node.marks ?? []).map((mark) =>
    mark.type === 'link' ? readLink(mark.attrs ?? mark) : { type: mark.type as Mark['type'] },
  );
  return marks.sort((a, b) => MARK_ORDER.indexOf(a.type) - MARK_ORDER.indexOf(b.type));
}

const isSpace = (item: Inline) =>
  item.kind === 'break' || (item.kind === 'text' && !item.marks.some((m) => m.type === 'code') && isBlank(item.text));

const PUNCTUATION = /^[\p{P}\p{S}]+$/u;

const isPunctuation = (item: Inline) =>
  item.kind === 'text' && !item.marks.some((m) => m.type === 'code') && PUNCTUATION.test(item.text);

const isWord = (item: Inline) =>
  item.kind === 'text' && !item.marks.some((m) => m.type === 'code') && !isPunctuation(item) && !isSpace(item);

/**
 * `**注意：**内容` is not bold in CommonMark: a delimiter cannot close between punctuation and a
 * letter, nor open between a letter and punctuation. Writing it anyway needs a character reference
 * for the neighbouring letter, so the punctuation moves outside the emphasis, like edge spaces do.
 */
function movePunctuationOut(pieces: Inline[]): void {
  for (const type of ['bold', 'italic', 'strike'] as const) {
    const has = (item: Inline | undefined) => item?.marks.some((mark) => mark.type === type) === true;
    /* `[**a.**](url)b` closes inside the link's brackets, which already keep it apart from `b`. */
    const enclosedByLink = (index: number, outside: Inline) => {
      const link = pieces[index].marks.find((mark) => mark.type === 'link');
      if (!link || outside.marks.some((mark) => markKey(mark) === markKey(link))) return false;
      let from = index;
      let to = index;
      while (has(pieces[from - 1])) from -= 1;
      while (has(pieces[to + 1])) to += 1;
      return pieces.slice(from, to + 1).every((item) => item.marks.some((mark) => markKey(mark) === markKey(link)));
    };
    for (const step of [1, -1]) {
      for (let index = step > 0 ? 0 : pieces.length - 1; index >= 0 && index < pieces.length; index += step) {
        const item = pieces[index];
        const outside = pieces[index - step];
        if (!has(item) || !outside || has(outside) || !isWord(outside) || !isPunctuation(item)) continue;
        /* A delimiter in between would already separate the two. */
        const own = new Set(item.marks.map(markKey));
        if (!outside.marks.every((mark) => own.has(markKey(mark)))) continue;
        if (enclosedByLink(index, outside)) continue;
        pieces[index] = { ...item, marks: item.marks.filter((mark) => mark.type !== type) };
      }
    }
  }
}

function mergeText(items: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (item.kind === 'text' && last?.kind === 'text' && sameMarks(last.marks, item.marks)) {
      out[out.length - 1] = { ...last, text: last.text + item.text };
    } else {
      out.push(item);
    }
  }
  return out;
}

/**
 * Markdown cannot open or close emphasis next to whitespace, so whitespace keeps a mark only when
 * the text on both sides has it. Edge whitespace of a line is not content at all.
 */
export function canonicalInline(content: JSONContent[] | undefined, singleLine: boolean): Inline[] {
  const pieces: Inline[] = [];
  for (const node of content ?? []) {
    const marks = readMarks(node);
    if (node.type === 'hardBreak') {
      pieces.push(singleLine ? { kind: 'text', text: ' ', marks } : { kind: 'break', marks });
    } else if (node.type === 'opaqueInline') {
      pieces.push({ kind: 'opaque', raw: String(node.attrs?.raw ?? ''), marks });
    } else {
      let text = unixLines(node.text ?? '');
      if (singleLine) text = text.replace(/\n/g, ' ');
      if (marks.some((mark) => mark.type === 'code')) {
        if (text) pieces.push({ kind: 'text', text, marks });
        continue;
      }
      for (const part of text.split(/([ \t\r\n]+|[\p{P}\p{S}]+)/u)) {
        if (part) pieces.push({ kind: 'text', text: part, marks });
      }
    }
  }

  while (pieces.length && isSpace(pieces[0])) pieces.shift();
  while (pieces.length && isSpace(pieces[pieces.length - 1])) pieces.pop();

  const trimmed = pieces.filter((item, index) => {
    if (item.kind !== 'text' || !isSpace(item)) return true;
    return pieces[index - 1]?.kind !== 'break' && pieces[index + 1]?.kind !== 'break';
  });

  const spaced = trimmed.map((item, index) => {
    if (!isSpace(item)) return item;
    const find = (step: number) => {
      let cursor = index + step;
      while (trimmed[cursor] && isSpace(trimmed[cursor])) cursor += step;
      return trimmed[cursor]?.marks ?? [];
    };
    const before = new Set(find(-1).map(markKey));
    const after = new Set(find(1).map(markKey));
    return { ...item, marks: item.marks.filter((m) => before.has(markKey(m)) && after.has(markKey(m))) };
  });
  movePunctuationOut(spaced);
  return mergeText(spaced);
}

/**
 * GFM links a bare URL by itself, so a link whose text already is its address compares equal to
 * plain text. Targets are checked separately with `linkTargets`.
 */
export function comparable(block: Block): Block {
  return {
    ...block,
    ...(block.blocks ? { blocks: block.blocks.map(comparable) } : {}),
    ...(block.inline
      ? {
          inline: mergeText(
            block.inline.map((item) => {
              const link = item.marks.find((mark) => mark.type === 'link');
              return item.kind === 'text' && link && isLiteralLink(item.text, link)
                ? { ...item, marks: item.marks.filter((mark) => mark !== link) }
                : item;
            }),
          ),
        }
      : {}),
  };
}

/** Where the links of a block lead, in reading order. */
export function linkTargets(block: Block, out: string[] = []): string[] {
  let open: string | undefined;
  for (const item of block.inline ?? []) {
    const link = item.marks.find((mark) => mark.type === 'link');
    const key = link ? markKey(link) : undefined;
    if (link && key !== open) out.push(link.href ?? '');
    open = key;
  }
  for (const child of block.blocks ?? []) linkTargets(child, out);
  return out;
}

/**
 * Whether a block of a list item would be read as part of the one above without a blank line: a
 * paragraph continues a paragraph, quote, list or table, and so does the header of a table after a
 * quote or a list.
 */
function needsBlankLine(block: Block, index: number, blocks: Block[]): boolean {
  if (index === 0) return false;
  const previous = blocks[index - 1].type;
  if (block.type === 'table') return !['paragraph', 'codeBlock', 'heading', 'horizontalRule'].includes(previous);
  /* An ordered list may only interrupt a paragraph when it starts at 1. */
  if (block.type === 'orderedList' && block.attrs?.start !== 1) return previous === 'paragraph';
  return block.type === 'paragraph' && !['codeBlock', 'heading', 'horizontalRule'].includes(previous);
}

/** `null` for a node that carries no content, such as the empty line a writer leaves behind. */
export function canonicalBlock(node: JSONContent, keepEmpty = false): Block | null {
  const attrs = node.attrs ?? {};
  const children = (keep = false) =>
    (node.content ?? []).flatMap((child) => {
      const block = canonicalBlock(child, keep);
      return block ? [block] : [];
    });

  switch (node.type) {
    case 'paragraph': {
      const inline = canonicalInline(node.content, false);
      return inline.length || keepEmpty ? { type: 'paragraph', inline } : null;
    }
    case 'heading':
      return { type: 'heading', attrs: { level: attrs.level }, inline: canonicalInline(node.content, true) };
    case 'codeBlock':
      return {
        type: 'codeBlock',
        attrs: { language: attrs.language || null, meta: (attrs.language && attrs.meta) || null },
        text: unixLines((node.content ?? []).map((child) => child.text ?? '').join('')),
      };
    case 'horizontalRule':
      return { type: 'horizontalRule' };
    case 'opaqueBlock':
      return { type: 'opaqueBlock', text: trimBlank(unixLines(String(attrs.raw ?? ''))) };
    case 'callout':
      return {
        type: 'callout',
        attrs: { title: attrs.title ?? null, type: attrs.type ?? null },
        blocks: children(),
      };
    case 'blockquote':
      return { type: 'blockquote', blocks: children() };
    case 'bulletList':
    case 'taskList':
    case 'orderedList': {
      const items = children();
      const flagged = attrs.spread === true || (node.content ?? []).some((item) => item.attrs?.spread === true);
      const forced = items.some((item) => item.blocks?.some(needsBlankLine));
      /* A single item holding a single block has nowhere to put the blank line. */
      const spread = (flagged || forced) && (items.length > 1 || items.some((item) => (item.blocks?.length ?? 0) > 1));
      return {
        type: node.type,
        attrs: { spread, ...(node.type === 'orderedList' ? { start: attrs.start ?? 1 } : {}) },
        blocks: items,
      };
    }
    case 'listItem':
    case 'taskItem': {
      const blocks = (node.content ?? []).flatMap((child, index) => {
        const block = canonicalBlock(child, index === 0);
        return block ? [block] : [];
      });
      return {
        type: node.type,
        ...(node.type === 'taskItem' ? { attrs: { checked: attrs.checked === true } } : {}),
        blocks,
      };
    }
    case 'table': {
      /* Alignment belongs to the column; a row added in the editor has none of its own. */
      const rows = children();
      const align = rows[0]?.blocks?.map((cell) => cell.attrs?.align ?? null) ?? [];
      return {
        type: 'table',
        blocks: rows.map((row) => ({
          ...row,
          blocks: row.blocks?.map((cell, column) => ({
            ...cell,
            attrs: { ...cell.attrs, align: align[column] ?? null },
          })),
        })),
      };
    }
    case 'tableRow':
      return { type: 'tableRow', blocks: children() };
    case 'tableHeader':
    case 'tableCell': {
      const spans = [attrs.colspan ?? 1, attrs.rowspan ?? 1];
      return {
        type: 'tableCell',
        attrs: { align: attrs.align ?? null, ...(spans.some((n) => n !== 1) ? { spans } : {}) },
        inline: canonicalInline(node.content?.[0]?.content, true),
      };
    }
    default:
      return { type: `unknown:${node.type}` };
  }
}

export function canonicalDocument(doc: JSONContent): Block[] {
  return (doc.content ?? []).flatMap((node) => {
    const block = canonicalBlock(node);
    return block ? [block] : [];
  });
}
