import { Extension, Node, getSchema, mergeAttributes, type Extensions } from '@tiptap/core';
import { Code } from '@tiptap/extension-code';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { TableCell, TableHeader, TableKit } from '@tiptap/extension-table';
import StarterKit from '@tiptap/starter-kit';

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

export const OpaqueInline = Node.create({
  name: 'opaqueInline',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes: () => ({ raw: dataAttribute('raw', ''), label: dataAttribute('label', '') }),
  parseHTML: () => [{ tag: 'span[data-opaque-inline]' }],
  renderHTML: ({ node, HTMLAttributes }) => [
    'span',
    mergeAttributes(HTMLAttributes, {
      'data-opaque-inline': '',
      class: 'ns-opaque-inline',
      contenteditable: 'false',
      title: `${node.attrs.label}（只读）`,
    }),
    String(node.attrs.raw),
  ],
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

const cellContent = { content: 'paragraph' };

export function blockExtensions(): Extensions {
  return [
    StarterKit.configure({
      document: false,
      code: false,
      underline: false,
      link: { openOnClick: false, autolink: false, linkOnPaste: true },
    }),
    Node.create({ name: 'doc', topNode: true, content: '(block | topBlock)+' }),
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
  ];
}

export const blockSchema = () => getSchema(blockExtensions());
