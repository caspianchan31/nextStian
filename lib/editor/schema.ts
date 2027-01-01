import { Extension, Node, getSchema, markInputRule, mergeAttributes, type Extensions } from '@tiptap/core';
import { Bold, starInputRegex } from '@tiptap/extension-bold';
import { Code } from '@tiptap/extension-code';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Paragraph } from '@tiptap/extension-paragraph';
import { TableCell, TableHeader, TableKit } from '@tiptap/extension-table';
import type { Node as ProseNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import { isSafeUrl } from '../docs/validate';
import { fitCells } from './cells';
import { HoldTab, ReadOnlyBlocks, SplitAtSoftBreak } from './keys';
import { findTypedLinks } from './typed-links';
import { videoTagAttributes } from './video';

const dataAttribute = (name: string, fallback: string | boolean | null) => ({
  default: fallback,
  parseHTML: (element: HTMLElement) => element.getAttribute(`data-${name}`) ?? fallback,
  renderHTML: (attributes: Record<string, unknown>) =>
    attributes[name] === null || attributes[name] === undefined ? {} : { [`data-${name}`]: String(attributes[name]) },
});

/** MDX that the block editor cannot express. It is kept verbatim and never edited. */
export const OpaqueBlock = Node.create({
  name: 'opaqueBlock',
  group: 'topBlock',
  atom: true,
  selectable: true,
  draggable: false,
  addAttributes: () => ({ raw: dataAttribute('raw', ''), label: dataAttribute('label', '') }),
  parseHTML: () => [{ tag: 'div[data-opaque-block]' }],
  renderHTML: ({ node, HTMLAttributes }) => {
    const raw = String(node.attrs.raw);
    const video = videoTagAttributes(raw);
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        'data-opaque-block': '',
        class: video ? 'ns-opaque-block ns-opaque-video' : 'ns-opaque-block',
        contenteditable: 'false',
        ...(video ? { title: raw } : {}),
      }),
      ['div', { class: 'ns-opaque-label' }, `${node.attrs.label} · 只读，请到源码模式修改`],
      video
        ? ['video', { src: video.src, title: video.title, controls: '', preload: 'metadata', playsinline: '', draggable: 'false' }]
        : ['pre', {}, raw],
    ];
  },
});

const MARKDOWN_IMAGE = /^!\[((?:\\.|[^\\\]])*)\]\(\s*<?([^\s<>()]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)$/;

export const OpaqueInline = Node.create({
  name: 'opaqueInline',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({ raw: dataAttribute('raw', ''), label: dataAttribute('label', '') }),
  parseHTML: () => [{ tag: 'span[data-opaque-inline]' }],
  renderHTML: ({ node, HTMLAttributes }) => {
    const raw = String(node.attrs.raw);
    const [, alt, src] = MARKDOWN_IMAGE.exec(raw) ?? [];
    const image = src !== undefined && isSafeUrl(src);
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-opaque-inline': '',
        class: image ? 'ns-opaque-inline ns-opaque-image' : 'ns-opaque-inline',
        contenteditable: 'false',
        title: image ? `${node.attrs.label}（只读）：${raw}` : `${node.attrs.label}（只读）`,
      }),
      image ? ['img', { src, alt, draggable: 'false' }] : raw,
    ];
  },
});

export const Callout = Node.create({
  name: 'callout',
  group: 'topBlock',
  content: 'block+',
  defining: true,
  addAttributes: () => ({ title: dataAttribute('title', null), type: dataAttribute('type', null) }),
  parseHTML: () => [{ tag: 'div[data-callout]' }],
  renderHTML: ({ HTMLAttributes }) => [
    'div',
    mergeAttributes(HTMLAttributes, { 'data-callout': '', class: 'ns-callout' }),
    0,
  ],
});

/** Attributes that Markdown carries and the stock Tiptap nodes would otherwise drop. */
const MarkdownAttributes = Extension.create({
  name: 'markdownAttributes',
  addGlobalAttributes: () => [
    {
      types: ['bulletList', 'orderedList', 'taskList', 'listItem', 'taskItem'],
      attributes: {
        spread: {
          default: false,
          parseHTML: (element: HTMLElement) => element.getAttribute('data-spread') === 'true',
          renderHTML: (attributes: Record<string, unknown>) => (attributes.spread ? { 'data-spread': 'true' } : {}),
        },
      },
    },
    { types: ['codeBlock'], attributes: { meta: dataAttribute('meta', null) } },
  ],
});

const SINGLE_LINE = new Set(['heading', 'tableCell', 'tableHeader']);

/**
 * Turns a line break that reaches a heading or a table cell into a space, as soon as it arrives.
 * Only where this change touched: a heading written over several lines stays as it was.
 */
export const flattenLineBreaks = () =>
  new Plugin({
    appendTransaction: (transactions, before, state) => {
      if (!transactions.some((transaction) => transaction.docChanged)) return null;
      const from = before.doc.content.findDiffStart(state.doc.content);
      if (from === null) return null;
      const end = before.doc.content.findDiffEnd(state.doc.content)!;
      /* The two ends can cross, when what was added repeats its neighbour. */
      const to = Math.min(state.doc.content.size, Math.max(end.b, from + Math.max(0, from - Math.min(end.a, end.b))));
      const breaks: { at: number; node: ProseNode }[] = [];
      state.doc.nodesBetween(from, to, (node, position) => {
        if (!SINGLE_LINE.has(node.type.name)) return true;
        node.descendants((child, offset) => {
          if (child.type.name === 'hardBreak' || child.text?.includes('\n')) {
            breaks.push({ at: position + 1 + offset, node: child });
          }
        });
        return false;
      });
      if (!breaks.length) return null;
      const tr = state.tr;
      for (const { at, node } of breaks.reverse()) {
        const text = node.text ? node.text.replace(/\n/g, ' ') : ' ';
        tr.replaceWith(at, at + node.nodeSize, state.schema.text(text, node.marks));
      }
      return tr;
    },
  });
/**
 * A heading or a table cell is one line of Markdown. Line breaks cannot be typed there, and the
 * editor shows the space that would be saved for one that arrives by paste or block conversion.
 */
const SingleLineText = Extension.create({
  name: 'singleLineText',
  priority: 1000,
  addKeyboardShortcuts() {
    const swallow = () => {
      const { $from } = this.editor.state.selection;
      for (let depth = $from.depth; depth > 0; depth -= 1) {
        if (SINGLE_LINE.has($from.node(depth).type.name)) return true;
      }
      return false;
    };
    return { 'Shift-Enter': swallow, 'Mod-Enter': swallow };
  },
  addProseMirrorPlugins: () => [flattenLineBreaks(), fitCells()],
});

const cellContent = { content: 'paragraph' };

/* A rule fires on the closing mark, before the writer is done: `*.ts` and `__init__` are not styles. */
const StarBold = Bold.extend({
  addInputRules() {
    return [markInputRule({ find: starInputRegex, type: this.type })];
  },
});

/**
 * How the editor treats what is typed and pasted: block shortcuts and the marks that read back as
 * typed stay; italic has none, and pasted text is never rewritten.
 */
export const BLOCK_EDITOR_RULES = {
  enablePasteRules: false,
  enableInputRules: [
    'heading',
    'bulletList',
    'orderedList',
    'taskItem',
    'blockquote',
    'codeBlock',
    'horizontalRule',
    'bold',
    'strike',
    'code',
  ],
};

const isWholeAddress = (value: string) => {
  const [link] = findTypedLinks(value);
  return link?.start === 0 && link.end === value.length;
};

/**
 * `.md` has no components, so a `.md` page's editor has no callout to make. A realtime room brings
 * its own undo history, which only undoes this writer's changes, so `shared` leaves the stock one out.
 */
export function blockExtensions(format: 'md' | 'mdx' = 'mdx', { shared = false }: { shared?: boolean } = {}): Extensions {
  return [
    StarterKit.configure({
      document: false,
      code: false,
      underline: false,
      bold: false,
      paragraph: false,
      ...(shared ? { undoRedo: false as const } : {}),
      codeBlock: { enableTabIndentation: true },
      /* Otherwise a file name such as README.md pasted over a selection would become a link. */
      link: { openOnClick: false, autolink: false, linkOnPaste: true, shouldAutoLink: isWholeAddress },
    }),
    Node.create({ name: 'doc', topNode: true, content: '(block | topBlock)+' }),
    /* A soft line break is a newline in the text. Without this, re-reading the DOM after a keystroke
       turns it into a hard break. */
    Paragraph.extend({ whitespace: 'pre' }),
    HoldTab,
    SplitAtSoftBreak,
    ReadOnlyBlocks,
    StarBold,
    /* Markdown allows bold or linked inline code; the stock mark excludes every other mark. */
    Code.extend({ excludes: '' }),
    TaskList,
    TaskItem.configure({ nested: true }),
    TableKit.configure({ tableCell: false, tableHeader: false, table: { resizable: false } }),
    TableCell.extend(cellContent),
    TableHeader.extend(cellContent),
    ...(format === 'mdx' ? [Callout] : []),
    OpaqueBlock,
    OpaqueInline,
    MarkdownAttributes,
    SingleLineText,
  ];
}

export const blockSchema = () => getSchema(blockExtensions());
