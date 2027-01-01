import { NodeSelection, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import { isVideoMarkup } from './video-markup';

/** Swaps the top-level block holding the selection with its neighbour, keeping what is selected. */
export function moveBlockTransaction(state: EditorState, step: -1 | 1): Transaction | null {
  const { selection, doc } = state;
  const index = selection.$from.index(0);
  const target = index + step;
  if (index >= doc.childCount || target < 0 || target >= doc.childCount) return null;
  let position = 0;
  for (let i = 0; i < index; i += 1) position += doc.child(i).nodeSize;
  const node = doc.child(index);
  const offset = selection.from - position;
  const next = step < 0 ? position - doc.child(target).nodeSize : position + doc.child(target).nodeSize;
  const tr = state.tr.delete(position, position + node.nodeSize).insert(next, node);
  return tr.setSelection(
    selection instanceof NodeSelection
      ? NodeSelection.create(tr.doc, next + offset)
      : TextSelection.near(tr.doc.resolve(next + offset)),
  );
}

/** A code block holds no image, and a selected node is not to be replaced, so those get it after. */
export function insertImageTransaction(state: EditorState, markdown: string): Transaction {
  const { selection } = state;
  if (isVideoMarkup(markdown)) {
    /* A video is a block of its own, after the top-level block holding the selection. */
    const video = state.schema.nodes.opaqueBlock.create({ raw: markdown.trim(), label: '视频' });
    const after = selection.$to.depth === 0 ? selection.to : selection.$to.after(1);
    const tr = state.tr.insert(after, video);
    return tr.setSelection(NodeSelection.create(tr.doc, after));
  }
  const image = state.schema.nodes.opaqueInline.create({ raw: markdown, label: '图片' });
  const selected = selection instanceof NodeSelection ? selection.node : null;
  if (selected?.isInline) return state.tr.insert(selection.to, image);
  if (!selected && !selection.$from.parent.type.spec.code) return state.tr.replaceSelectionWith(image, false);
  const after = selected ? selection.to : selection.$from.after();
  const tr = state.tr.insert(after, state.schema.nodes.paragraph.create(null, image));
  return tr.setSelection(TextSelection.create(tr.doc, after + 1 + image.nodeSize));
}
