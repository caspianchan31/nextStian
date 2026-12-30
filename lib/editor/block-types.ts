import type { Editor } from '@tiptap/core';
import { createTable } from '@tiptap/extension-table';
import type { Node as ProseNode } from '@tiptap/pm/model';
import { NodeSelection, Selection, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';

export interface BlockType {
  id: string;
  label: string;
  keywords: string;
}

/* Keywords carry the full pinyin and its initials. */
export const BLOCK_TYPES: BlockType[] = [
  { id: 'paragraph', label: '正文', keywords: 'text zhengwen zw' },
  { id: 'h1', label: '标题 1', keywords: 'h1 heading biaoti bt' },
  { id: 'h2', label: '标题 2', keywords: 'h2 heading biaoti bt' },
  { id: 'h3', label: '标题 3', keywords: 'h3 heading biaoti bt' },
  { id: 'bullet', label: '无序列表', keywords: 'ul list wuxuliebiao wxlb' },
  { id: 'ordered', label: '有序列表', keywords: 'ol list youxuliebiao yxlb' },
  { id: 'task', label: '任务列表', keywords: 'todo task renwuliebiao rwlb' },
  { id: 'quote', label: '引用', keywords: 'quote yinyong yy' },
  { id: 'code', label: '代码块', keywords: 'code daimakuai dmk' },
  { id: 'callout', label: '提示框', keywords: 'callout tishikuang tsk' },
  { id: 'table', label: '表格', keywords: 'table biaoge bg' },
  { id: 'rule', label: '分割线', keywords: 'hr divider fengexian fgx' },
];

/** Depth of the closest ancestor of the selection with this name, or 0. */
function depthOf(state: EditorState, name: string): number {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if ($from.node(depth).type.name === name) return depth;
  }
  return 0;
}

/** The types this page's format can hold. */
export function offeredTypes(state: EditorState): BlockType[] {
  return BLOCK_TYPES.filter((item) => item.id !== 'callout' || state.schema.nodes.callout);
}

/** Inside a callout or a list only what Markdown can nest there is offered, and a cell holds text. */
export function insertableTypes(state: EditorState): BlockType[] {
  if (depthOf(state, 'table')) return [];
  const types = offeredTypes(state);
  if (state.selection.$from.depth <= 1) return types;
  return types.filter((item) => item.id !== 'callout' && item.id !== 'table');
}

/** Puts a new block after the selection, or in place of an empty paragraph. Nothing is replaced. */
function insertion(state: EditorState, node: ProseNode): Transaction {
  const { selection } = state;
  const { $from, $to } = selection;
  const depth = depthOf(state, 'callout') + 1;
  const tr = state.tr;
  let at: number;
  if ($to.depth < depth) at = selection.to;
  else if (selection.empty && $from.node(depth).type.name === 'paragraph' && !$from.node(depth).content.size) {
    at = $from.before(depth);
    tr.delete(at, $from.after(depth));
  } else at = $to.after(depth);
  tr.insert(at, node);
  if (node.type.name !== 'horizontalRule') return tr.setSelection(TextSelection.near(tr.doc.resolve(at + 1)));
  const after = at + node.nodeSize;
  if (!tr.doc.resolve(after).nodeAfter?.isTextblock) tr.insert(after, state.schema.nodes.paragraph.create());
  return tr.setSelection(TextSelection.create(tr.doc, after + 1));
}

function holdsWholeCallout({ doc, selection }: EditorState): boolean {
  let found = false;
  doc.nodesBetween(selection.from, selection.to, (node, position) => {
    if (node.type.name === 'callout' && !(position < selection.from && position + node.nodeSize > selection.to)) {
      found = true;
    }
  });
  return found;
}

function holdsInlineAtoms({ doc, selection }: EditorState): boolean {
  const { $from, $to } = selection;
  let found = false;
  doc.nodesBetween($from.depth ? $from.start() : selection.from, $to.depth ? $to.end() : selection.to, (node) => {
    if (node.type.name === 'opaqueInline') found = true;
  });
  return found;
}

/** Takes the selection out of lists and quotes, but leaves it inside its callout. */
function unwrapWithinCallout(editor: Editor): void {
  for (let step = 0; step < 20; step += 1) {
    const lifted = editor.isActive('listItem')
      ? editor.commands.liftListItem('listItem')
      : editor.isActive('taskItem')
        ? editor.commands.liftListItem('taskItem')
        : editor.isActive('blockquote') && editor.commands.lift('blockquote');
    if (!lifted) break;
  }
  /* On a paragraph already, `setParagraph` falls back to lifting it out of the callout. */
  if (!editor.isActive('paragraph')) editor.commands.setParagraph();
}

function breakLines(editor: Editor): void {
  const { $from } = editor.state.selection;
  const tr = editor.state.tr;
  const start = $from.start();
  const text = $from.parent.textContent;
  for (let at = text.lastIndexOf('\n'); at >= 0; at = text.lastIndexOf('\n', at - 1)) {
    tr.replaceWith(start + at, start + at + 1, editor.state.schema.nodes.hardBreak.create());
    if (at === 0) break;
  }
  editor.view.dispatch(tr);
}

/** Select-all also takes in the empty paragraph kept at the end, which is not part of the text. */
function trimEmptyEnd(editor: Editor): void {
  const { doc, selection } = editor.state;
  const last = doc.lastChild!;
  const start = doc.content.size - last.nodeSize;
  if (selection.empty || last.type.name !== 'paragraph' || last.content.size) return;
  if (selection.to <= start || selection.from >= start) return;
  const to = Selection.findFrom(doc.resolve(start), -1, true)?.to;
  const from = Selection.findFrom(doc.resolve(selection.from), 1, true)?.from;
  if (from !== undefined && to !== undefined && from <= to) editor.commands.setTextSelection({ from, to });
}

/** Turns each run of selected lines into one code block, not one block for every line. */
function codeFromLines(editor: Editor): boolean {
  const { selection, schema } = editor.state;
  const range = selection.$from.blockRange(selection.$to);
  if (!range || range.endIndex - range.startIndex < 2) return false;
  const nodes: ProseNode[] = [];
  let lines: string[] = [];
  const flush = () => {
    const text = lines.join('\n');
    if (lines.length) nodes.push(schema.nodes.codeBlock.create(null, text ? schema.text(text) : null));
    lines = [];
  };
  for (let index = range.startIndex; index < range.endIndex; index += 1) {
    const node = range.parent.child(index);
    if (node.isTextblock) {
      lines.push(node.textBetween(0, node.content.size, '', (leaf) => (leaf.type.name === 'hardBreak' ? '\n' : '')));
    } else {
      flush();
      nodes.push(node);
    }
  }
  flush();
  const tr = editor.state.tr.replaceWith(range.start, range.end, nodes);
  editor.view.dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(range.start + 1))).scrollIntoView());
  editor.view.focus();
  return true;
}

/** Turns the selection into, or adds, a block of this type. Returns why not, when it cannot. */
export function applyBlockType(editor: Editor, id: string): string | null {
  const { state } = editor;
  if (depthOf(state, 'table')) return '表格单元格里只能放文字。';
  if (id === 'callout' && !state.schema.nodes.callout) return '.md 页面不支持提示框。';
  const chain = () => editor.chain().focus();
  const insert = (node: ProseNode) => {
    editor.view.dispatch(insertion(editor.state, node).scrollIntoView());
    editor.view.focus();
  };
  if (id === 'table') {
    insert(createTable(state.schema, 3, 3, true));
    return null;
  }
  if (id === 'rule') {
    insert(state.schema.nodes.horizontalRule.create());
    return null;
  }
  if (holdsWholeCallout(state)) return '选区里包含提示框，请分开选择后再转换。';
  const callout = depthOf(state, 'callout');
  if (id === 'callout') {
    if (!callout && !chain().wrapIn('callout').run()) {
      insert(state.schema.nodes.callout.createAndFill()!);
    }
    return null;
  }
  if (id === 'code' && holdsInlineAtoms(state)) return '代码块里放不了图片、公式等内容。';
  trimEmptyEnd(editor);
  if (callout) {
    const { $from } = state.selection;
    /* A plain paragraph of the callout turned into body text is the one way out of it. */
    if (id === 'paragraph' && $from.depth === callout + 1 && $from.parent.type.name === 'paragraph') {
      chain().lift('callout').run();
      return null;
    }
    unwrapWithinCallout(editor);
  } else {
    const fromCode = state.selection.$from.parent.type.spec.code === true;
    chain().clearNodes().run();
    /* Lines of code stay lines: in body text a bare newline would be joined to the next. */
    if (fromCode && id === 'paragraph') breakLines(editor);
  }
  if (id === 'code' && codeFromLines(editor)) return null;
  if (/^h[1-3]$/.test(id)) chain().setHeading({ level: Number(id[1]) as 1 | 2 | 3 }).run();
  else if (id === 'bullet') chain().toggleBulletList().run();
  else if (id === 'ordered') chain().toggleOrderedList().run();
  else if (id === 'task') chain().toggleTaskList().run();
  else if (id === 'quote') chain().wrapIn('blockquote').run();
  else if (id === 'code') chain().setCodeBlock().run();
  return null;
}

const ITEMS = new Set(['listItem', 'taskItem', 'tableRow']);
const CONTAINERS = new Set(['callout', 'blockquote']);

/** How deep the thing "delete" removes is: the list item, table row or nested block at the cursor. */
function deleteDepth({ selection }: EditorState): number {
  const { $from } = selection;
  let depth = $from.depth;
  while (depth > 1 && !ITEMS.has($from.node(depth).type.name) && !CONTAINERS.has($from.node(depth - 1).type.name)) {
    depth -= 1;
  }
  /* An only child takes its list, table or callout with it. */
  while (depth > 1 && $from.node(depth - 1).childCount === 1) depth -= 1;
  return depth;
}

export function deleteLabel(state: EditorState): string {
  const depth = deleteDepth(state);
  const name = depth ? state.selection.$from.node(depth).type.name : '';
  if (name === 'tableRow') return '删除表格行';
  return name === 'listItem' || name === 'taskItem' ? '删除列表项' : '删除内容块';
}

export function deleteBlockTransaction(state: EditorState): Transaction | null {
  const { selection } = state;
  if (selection instanceof NodeSelection && selection.$from.depth === 0) return state.tr.deleteSelection();
  const depth = deleteDepth(state);
  if (!depth) return null;
  return state.tr.delete(selection.$from.before(depth), selection.$from.after(depth));
}
