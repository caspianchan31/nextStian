import type { JSONContent } from '@tiptap/core';

/**
 * The comparison form of a block document. Two editor states that read the same as Markdown
 * have equal canonical forms, so this is both the input of the serializer and the round-trip test.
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

export const markKey = (mark: Mark) => JSON.stringify([mark.type, mark.href ?? '', mark.title ?? '']);

const sameMarks = (a: Mark[], b: Mark[]) =>
  a.length === b.length && a.every((mark, index) => markKey(mark) === markKey(b[index]));

export const unixLines = (value: string) => value.replace(/\r\n?/g, '\n');

/** GFM turns a bare URL into a link on its own, so such a link and plain text are the same content. */
export function isLiteralLink(text: string, mark: Mark): boolean {
  if (mark.title || !mark.href) return false;
  if (/^https?:\/\/\S+$/i.test(text)) return mark.href === text;
  if (/^www\.\S+$/i.test(text)) return mark.href === `http://${text}`;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) && mark.href === `mailto:${text}`;
}

function readMarks(node: JSONContent): Mark[] {
  const marks: Mark[] = (node.marks ?? []).map((mark) =>
    mark.type === 'link'
      ? {
          type: 'link',
          href: String(mark.attrs?.href ?? ''),
          ...(mark.attrs?.title ? { title: String(mark.attrs.title) } : {}),
        }
      : { type: mark.type as Mark['type'] },
  );
  return marks.sort((a, b) => MARK_ORDER.indexOf(a.type) - MARK_ORDER.indexOf(b.type));
}

const isSpace = (item: Inline) =>
  item.kind === 'break' || (item.kind === 'text' && !item.marks.some((m) => m.type === 'code') && /^\s+$/.test(item.text));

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
      for (const part of text.split(/(\s+)/)) {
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

  const out: Inline[] = [];
  for (let index = 0; index < trimmed.length; index += 1) {
    let item = trimmed[index];
    if (isSpace(item)) {
      const find = (step: number) => {
        let cursor = index + step;
        while (trimmed[cursor] && isSpace(trimmed[cursor])) cursor += step;
        return trimmed[cursor]?.marks ?? [];
      };
      const before = new Set(find(-1).map(markKey));
      const after = new Set(find(1).map(markKey));
      item = { ...item, marks: item.marks.filter((m) => before.has(markKey(m)) && after.has(markKey(m))) };
    }
    if (item.kind === 'text') {
      const link = item.marks.find((mark) => mark.type === 'link');
      if (link && isLiteralLink(item.text, link)) item = { ...item, marks: item.marks.filter((m) => m !== link) };
    }
    const last = out[out.length - 1];
    if (item.kind === 'text' && last?.kind === 'text' && sameMarks(last.marks, item.marks)) {
      out[out.length - 1] = { ...last, text: last.text + item.text };
    } else {
      out.push(item);
    }
  }
  return out;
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
      return { type: 'opaqueBlock', text: unixLines(String(attrs.raw ?? '')).trim() };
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
      return { type: node.type, blocks: children() };
    case 'orderedList':
      return { type: 'orderedList', attrs: { start: attrs.start ?? 1 }, blocks: children() };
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
    case 'table':
      return { type: 'table', blocks: children() };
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
