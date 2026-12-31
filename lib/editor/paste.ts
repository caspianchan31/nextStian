import type { Editor, JSONContent } from '@tiptap/core';
import { Fragment, type Node as ProseNode, type ResolvedPos, type Slice } from '@tiptap/pm/model';
import { Selection, type EditorState, type Transaction } from '@tiptap/pm/state';
import { CellSelection, __pastedCells as pastedCells } from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';
import { isSafeUrl, parseBody } from '../docs/validate';
import { inTable } from './cells';
import { verifyBlockDocument, type BlockDocument } from './document';
import { blockToJson, type SourceNode } from './markdown';

const BLOCKS_IN_CELL = 'p,div,ul,ol,li,h1,h2,h3,h4,h5,h6,blockquote,pre,br';
const PASTABLE_IMAGE = /^(?:https?:\/\/|\/(?!\/))[^\s<>()]*$/i;
const MAX_PASTED_MARKDOWN = 20_000;

/**
 * Makes HTML from a web page, a word processor or another editor fit: a table cell is one line, and
 * an image is either kept as Markdown or named as missing. Needs a DOM.
 */
export function cleanPastedHtml(
  html: string,
  { callouts = true }: { callouts?: boolean } = {},
): { html: string; droppedImages: number } {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const { body } = parsed;
  /* A ProseMirror copy, this editor's or another's: its newlines are soft line breaks. */
  const slice = body.querySelector('[data-pm-slice]') !== null;

  /* Everyone else's line wrapping means nothing. */
  if (!slice) {
    const walker = parsed.createTreeWalker(body, 4);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.parentElement?.closest('pre')) node.textContent = node.textContent!.replace(/[ \t\r\n\f]+/g, ' ');
    }
  }

  let droppedImages = 0;
  body.querySelectorAll('img').forEach((image) => {
    if (image.closest('[data-opaque-inline]')) return;
    const source = image.getAttribute('src') ?? '';
    const alt = (image.getAttribute('alt') ?? '').replace(/[[\]\\\r\n]/g, ' ').trim();
    if (!PASTABLE_IMAGE.test(source)) {
      droppedImages += 1;
      image.replaceWith(parsed.createTextNode(alt ? `[图片：${alt}]` : '[图片]'));
      return;
    }
    const kept = parsed.createElement('span');
    kept.setAttribute('data-opaque-inline', '');
    kept.setAttribute('data-raw', `![${alt}](${source})`);
    kept.setAttribute('data-label', '图片');
    image.replaceWith(kept);
  });

  /* A callout copied into a page that has none becomes its title and content. */
  if (!callouts) {
    body.querySelectorAll('[data-callout]').forEach((callout) => {
      const title = callout.getAttribute('data-title');
      if (title) {
        const heading = parsed.createElement('p');
        heading.textContent = title;
        callout.prepend(heading);
      }
    });
  }

  body.querySelectorAll('td,th').forEach((cell) => {
    /* The editor's own cells are already one paragraph. */
    if (slice && cell.querySelectorAll(BLOCKS_IN_CELL).length <= 1) return;
    cell.querySelectorAll(BLOCKS_IN_CELL).forEach((block) => block.replaceWith(' ', ...block.childNodes, ' '));
    cell.normalize();
    cell.childNodes.forEach((node) => {
      if (node.nodeType === 3) node.textContent = node.textContent!.replace(/[ \t\r\n]+/g, ' ');
    });
  });

  return { html: body.innerHTML, droppedImages };
}
const looksLikeMarkdown = (text: string) =>
  /^(?:#{1,6} |[-*+] |```)/.test(text) || /\n(?:#{1,6} |[-*+] |\d{1,9}\. |> |```|\|.*\|[ \t]*(?:\n|$))/.test(text);

/** An image is read only too, but pasting one adds it rather than hiding something to edit. */
const isImage = (node: JSONContent) =>
  node.type === 'opaqueInline' && node.attrs?.label === '图片' && isSafeUrl(/\]\(\s*<?([^\s<>()]+)/.exec(node.attrs.raw)?.[1] ?? '');

const readOnly = (node: JSONContent): boolean =>
  (!isImage(node) && (node.type === 'opaqueInline' || node.type === 'opaqueBlock')) || (node.content?.some(readOnly) ?? false);

/**
 * Plain text written in Markdown, as editor content. `null` pastes it as it is, which is also what
 * happens when any part of it has no editable form.
 */
export function markdownToContent(text: string): JSONContent[] | null {
  const body = text.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
  if (body.length > MAX_PASTED_MARKDOWN || !looksLikeMarkdown(body)) return null;
  try {
    const root = parseBody(body, 'md') as SourceNode;
    const content: JSONContent[] = [];
    for (const node of root.children ?? []) {
      const json = blockToJson(node, body);
      if (!json || readOnly(json)) return null;
      content.push(json);
    }
    return content.length ? content : null;
  } catch {
    return null;
  }
}

/* The languages whose source is prose, not code to keep as code. */
const PROSE = ['markdown', 'mdx', 'plaintext'];

/** What an editor that copies source, such as VS Code, says the language of the copy is. */
function copiedLanguage(data: DataTransfer): string {
  try {
    return String(JSON.parse(data.getData('vscode-editor-data')).mode ?? '');
  } catch {
    return '';
  }
}

/** The empty list item the cursor is in, when it holds nothing else: where its list starts. */
function emptyItem({ $from, empty }: Selection & { $from: ResolvedPos }): number | null {
  if (!empty || $from.depth < 3 || $from.parent.content.size) return null;
  const item = $from.node(-1);
  return /^(?:listItem|taskItem)$/.test(item.type.name) && item.childCount === 1 ? $from.depth - 2 : null;
}

/**
 * Puts blocks where an empty list item is. A list of the same kind gives it its items; anything else
 * goes between the two halves of the list. An item cannot start with a list or a heading, so put
 * inside the item it would keep an empty line, or an empty checkbox, above it.
 */
function replaceItem(tr: Transaction, depth: number, blocks: ProseNode[]): boolean {
  const { $from } = tr.selection;
  const list = $from.node(depth);
  const before = list.content.cut(0, $from.before(depth + 1) - $from.start(depth));
  const after = list.content.cut($from.after(depth + 1) - $from.start(depth));
  const out: ProseNode[] = before.childCount ? [list.copy(before)] : [];
  const add = (node: ProseNode) => {
    const last = out.at(-1);
    if (last && last.type === list.type && node.type === list.type) out[out.length - 1] = last.copy(last.content.append(node.content));
    else out.push(node);
  };
  blocks.forEach(add);
  const end = out.reduce((size, node) => size + node.nodeSize, $from.before(depth));
  /* The end of what was pasted, before the items that followed join it. */
  const tail = out.at(-1)!.type === list.type ? end - 1 : end;
  /* The items that follow keep their numbers, should they end up in a list of their own. */
  const start = list.type.name === 'orderedList' ? { start: (list.attrs.start as number) + $from.index(depth) + 1 } : null;
  if (after.childCount) add(list.type.create({ ...list.attrs, ...start }, after));
  /* Forced in where it may not go, a block would split the callout or quote around the list. */
  const index = $from.index(depth - 1);
  if (!$from.node(depth - 1).canReplace(index, index + 1, Fragment.from(out))) return false;
  tr.replaceWith($from.before(depth), $from.after(depth), out);
  tr.setSelection(Selection.near(tr.doc.resolve(tail), -1));
  return true;
}

/**
 * Whether the page can be saved once `tr` is applied. The editor repairs a table with a caption or a
 * short row as it goes in, so the page is judged as it will be, not as `tr` leaves it.
 */
function savesAfter(state: EditorState, tr: Transaction, base: BlockDocument): boolean {
  return verifyBlockDocument(base, state.applyTransaction(tr).state.doc).ok;
}

/**
 * Inserts the content only if the page can still be saved with it, and every callout or quote
 * around the cursor still holds it.
 */
export function insertInPlace(editor: Editor, base: BlockDocument, content: JSONContent[]): boolean {
  const { selection, schema } = editor.state;
  const { $from } = selection;
  const list = emptyItem(selection);
  const around: { at: number; node: ProseNode }[] = [];
  for (let depth = 1; depth < (list ?? $from.depth); depth += 1) {
    around.push({ at: $from.before(depth), node: $from.node(depth) });
  }
  let placed = true;
  const chain = editor.chain();
  if (list === null) chain.insertContent(content);
  else {
    chain.command(({ tr }) => {
      placed = replaceItem(tr, list, content.map((node) => schema.nodeFromJSON(node)));
      return true;
    });
  }
  return chain
    .command(({ tr }) => {
      const kept = placed && around.every(({ at, node }) => {
        const now = tr.doc.nodeAt(at);
        return now?.type === node.type && tr.selection.to <= at + now.nodeSize;
      });
      const fits = kept && savesAfter(editor.state, tr, base);
      if (!fits) tr.setMeta('preventDispatch', true);
      return fits;
    })
    .run();
}
/** Code copied from another editor, which goes in as a code block. */
function copiedCode(view: EditorView, data: DataTransfer | null): ProseNode | null {
  const language = data ? copiedLanguage(data) : '';
  if (!data || !language || PROSE.includes(language)) return null;
  const text = data.getData('text/plain').replace(/\r\n?/g, '\n');
  return text ? view.state.schema.nodes.codeBlock.create({ language }, view.state.schema.text(text)) : null;
}

/** A list item that opens with a list, as a selection starting in a sub item copies it. */
const hasBareItem = (node: ProseNode): boolean =>
  (/^(?:listItem|taskItem)$/.test(node.type.name) && node.firstChild?.type.name !== 'paragraph') ||
  node.content.content.some(hasBareItem);

/** Copied cells as a table of their own, which needs its first row as the header. */
function tableOfCells(view: EditorView, slice: Slice): ProseNode | null {
  const cells = pastedCells(slice);
  if (!cells) return null;
  const { table, tableRow, tableHeader, tableCell } = view.state.schema.nodes;
  return table.create(
    null,
    cells.rows.map((row, index) =>
      tableRow.create(
        null,
        row.content.map((cell) => (index ? tableCell : tableHeader).create(cell.attrs, cell.content)),
      ),
    ),
  );
}

/**
 * The blocks a paste would put down, or `null` when the editor's own handling is the better one:
 * for paragraphs, for a few words copied from inside a block, which belong in the line the cursor
 * is on, and for list items that would be run together.
 */
function pastedBlocks(view: EditorView, data: DataTransfer | null, slice: Slice): ProseNode[] | null {
  const code = copiedCode(view, data);
  if (code) return [code];
  const blocks = [...slice.content.content];
  if (blocks.every((node) => node.isInline || node.type.name === 'paragraph')) return null;
  let only: ProseNode | null = blocks.length === 1 ? blocks[0] : null;
  while (only && !only.isTextblock && only.childCount === 1) only = only.firstChild;
  const partOfOne = slice.openStart > 0 && slice.openEnd > 0 && only?.isTextblock === true;
  if (partOfOne && data?.getData('text/html').includes('data-pm-slice')) return null;
  if (/^table(?:Row|Cell|Header)$/.test(blocks[0].type.name)) {
    const table = tableOfCells(view, slice);
    return table && [table];
  }
  if (blocks.some((node) => /^(?:listItem|taskItem)$/.test(node.type.name) || hasBareItem(node))) return null;
  return blocks;
}

/** What the writer is told when a paste cannot go in as it was copied. */
export interface PasteNotices {
  refused: () => void;
  wordsOnly: () => void;
}

/* Set while the words of a refused paste are pasted, so that they are not tried for ever. */
let pastingWords = false;
let refusedWords = false;

/** Pastes the words of what could not be pasted as it was, or says that nothing was. */
function pasteWords(view: EditorView, data: DataTransfer | null, slice: Slice, notices: PasteNotices): boolean {
  if (!pastingWords) {
    const copied = data?.getData('text/plain') || slice.content.textBetween(0, slice.content.size, '\n');
    const text = copied.replace(/^[\r\n]+|[\r\n]+$/g, '');
    if (text) {
      pastingWords = true;
      try {
        const pasted = view.pasteText(text);
        /* Refused again, the words were not pasted, and that has been said. */
        if (pasted && !refusedWords) notices.wordsOnly();
        return pasted;
      } finally {
        pastingWords = false;
        refusedWords = false;
      }
    }
  }
  refusedWords = pastingWords;
  notices.refused();
  return true;
}

/**
 * Pastes blocks into an empty list item. Put inside the item, code, a table or a heading leaves an
 * item with no first line, which cannot be saved, and a list becomes its child.
 */
export function pasteIntoEmptyItem(
  editor: Editor,
  view: EditorView,
  data: DataTransfer | null,
  slice: Slice,
  base: BlockDocument,
  notices: PasteNotices,
): boolean {
  if (emptyItem(view.state.selection) === null) return false;
  const blocks = pastedBlocks(view, data, slice);
  if (!blocks) return false;
  if (insertInPlace(editor, base, blocks.map((node) => node.toJSON() as JSONContent))) return true;
  /* Words that can be saved are better than blocks that cannot, or that move what follows. */
  return pasteWords(view, data, slice, notices);
}

/**
 * The net under the paths above and the editor's own paste: what would leave a saveable page one
 * that cannot be saved goes in as words, or not at all. Tables paste cell by cell, by rules of their
 * own, and code takes any text.
 */
export function keepSaveable(
  view: EditorView,
  data: DataTransfer | null,
  slice: Slice,
  base: BlockDocument,
  notices: PasteNotices,
): boolean {
  const { state } = view;
  const { $from } = state.selection;
  if (inTable($from) || state.selection instanceof CellSelection || $from.parent.type.spec.code) return false;
  const single =
    copiedCode(view, data) ??
    (slice.openStart === 0 && slice.openEnd === 0 && slice.content.childCount === 1 ? slice.content.firstChild : null);
  const tr = single ? state.tr.replaceSelectionWith(single) : state.tr.replaceSelection(slice);
  if (savesAfter(state, tr, base) || !verifyBlockDocument(base, state.doc).ok) return false;
  return pasteWords(view, data, slice, notices);
}
/**
 * Pastes plain text written in Markdown as the blocks it describes. Returns `false` to leave the
 * paste to the editor.
 */
export function pasteMarkdown(editor: Editor, view: EditorView, data: DataTransfer | null, base: BlockDocument): boolean {
  const { $from } = view.state.selection;
  if (!data || $from.parent.type.spec.code) return false;
  const language = copiedLanguage(data);
  const prose = PROSE.includes(language);
  /* Code copied from VS Code stays a code block; anything else that brings HTML is pasted as HTML. */
  /* Safari lists `text/html`, empty, among the types of a plain text copy. */
  if (!prose && !(language && inTable($from)) && (language || data.getData('text/html'))) return false;
  const text = data.getData('text/plain');
  /*
   * Nothing to do without text. `view.pasteText` comes back here with a clipboard of its own, which
   * in Firefox exists and is empty: going on would paste it again, forever.
   */
  if (!text) return false;
  /* A cell takes one line of text. Code copied into one must not become a code block, which would cut the table. */
  if (inTable($from)) return view.pasteText(text);
  const content = markdownToContent(text);
  if (content && insertInPlace(editor, base, content)) return true;
  /* Left alone, a Markdown copy from VS Code would become a code block. */
  return prose && view.pasteText(text);
}

/** The paste handling of the block editor, for its `editorProps`. */
export function pasteProps(
  editor: () => Editor | null,
  base: () => BlockDocument,
  droppedImages: (count: number) => void,
  notices: PasteNotices,
) {
  /*
   * Images the HTML could not keep. Told once the paste or drop is known to bring no image files,
   * since those files upload in their place.
   */
  let dropped = 0;
  const tell = (data: DataTransfer | null) => {
    const count = dropped;
    dropped = 0;
    if (count && !data?.files.length) droppedImages(count);
  };
  return {
    transformPastedHTML: (html: string) => {
      const cleaned = cleanPastedHtml(html, { callouts: !!editor()?.schema.nodes.callout });
      dropped = cleaned.droppedImages;
      return cleaned.html;
    },
    handleDrop: (_view: EditorView, event: DragEvent) => {
      tell(event.dataTransfer);
      return false;
    },
    handlePaste: (view: EditorView, event: ClipboardEvent, slice: Slice) => {
      const current = editor();
      const data = event.clipboardData;
      tell(data?.getData('text/plain').trim() ? null : data);
      if (current === null) return false;
      const handled =
        pasteMarkdown(current, view, data, base()) ||
        pasteIntoEmptyItem(current, view, data, slice, base(), notices) ||
        keepSaveable(view, data, slice, base(), notices);
      if (handled || !data?.files.length || !data.getData('text/plain').trim()) return handled;
      /*
       * Office copies a picture of the selection next to its words. The words are what was copied,
       * so they are pasted here, before the image upload takes the files and drops the rest.
       */
      view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'));
      return true;
    },
  };
}
