import { Extension, Node, getSchema, mergeAttributes, type Extensions } from '@tiptap/core';
import { Code } from '@tiptap/extension-code';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Paragraph } from '@tiptap/extension-paragraph';
import { TableCell, TableHeader, TableKit } from '@tiptap/extension-table';
import { Plugin } from '@tiptap/pm/state';
import StarterKit from '@tiptap/starter-kit';
import { isSafeUrl } from '../docs/validate';
import { HoldTab, ReadOnlyBlocks, SplitAtSoftBreak } from './keys';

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
  renderHTML: ({ node, HTMLAttributes }) => [
    'div',
    mergeAttributes(HTMLAttributes, {
      'data-opaque-block': '',
      class: 'ns-opaque-block',
      contenteditable: 'false',
    }),
    ['div', { class: 'ns-opaque-label' }, `${node.attrs.label} · 只读，请到源码模式修改`],
    ['pre', {}, String(node.attrs.raw)],
  ],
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

/** Turns a line break that reaches a heading or a table cell into a space, as soon as it arrives. */
export const flattenLineBreaks = () =>
  new Plugin({
    appendTransaction: (transactions, _before, state) => {
      if (!transactions.some((transaction) => transaction.docChanged)) return null;
      const breaks: number[] = [];
      state.doc.descendants((node, position) => {
        if (!SINGLE_LINE.has(node.type.name)) return true;
        node.descendants((child, offset) => {
          if (child.type.name === 'hardBreak') breaks.push(position + 1 + offset);
        });
        return false;
      });
      if (!breaks.length) return null;
      const tr = state.tr;
      for (const position of breaks.reverse()) tr.replaceWith(position, position + 1, state.schema.text(' '));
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
  addProseMirrorPlugins: () => [flattenLineBreaks()],
});

const cellContent = { content: 'paragraph' };

export function blockExtensions(): Extensions {
  return [
    StarterKit.configure({
      document: false,
      code: false,
      underline: false,
      paragraph: false,
      codeBlock: { enableTabIndentation: true },
      link: { openOnClick: false, autolink: false, linkOnPaste: true },
    }),
    Node.create({ name: 'doc', topNode: true, content: '(block | topBlock)+' }),
    /* A soft line break is a newline in the text. Without this, re-reading the DOM after a keystroke
       turns it into a hard break. */
    Paragraph.extend({ whitespace: 'pre' }),
    HoldTab,
    SplitAtSoftBreak,
    ReadOnlyBlocks,
    /* Markdown allows bold or linked inline code; the stock mark excludes every other mark. */
    Code.extend({ excludes: '' }),
    TaskList,
    TaskItem.configure({ nested: true }),
    TableKit.configure({ tableCell: false, tableHeader: false, table: { resizable: false } }),
    TableCell.extend(cellContent),
    TableHeader.extend(cellContent),
    Callout,
    OpaqueBlock,
    OpaqueInline,
    MarkdownAttributes,
    SingleLineText,
  ];
}

export const blockSchema = () => getSchema(blockExtensions());
