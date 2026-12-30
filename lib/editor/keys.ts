import { Extension } from '@tiptap/core';
import { NodeSelection, Plugin, Selection } from '@tiptap/pm/state';

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta']);

/**
 * Keeps Tab in the editor, where leaving it would put the next key press on a button outside.
 * Indenting runs first; a Tab nothing wants does nothing. Escape, then Tab, leaves.
 */
export const HoldTab = Extension.create({
  name: 'holdTab',
  priority: 1,
  addKeyboardShortcuts: () => ({ Tab: () => true, 'Shift-Tab': () => true }),
  addProseMirrorPlugins() {
    let leaving = false;
    const stay = () => {
      leaving = false;
      return false;
    };
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            /* `true` here skips the editor's own handling and leaves the browser to move the focus. */
            keydown: (_view, event) => {
              if (event.key === 'Tab') return leaving;
              if (!MODIFIERS.has(event.key)) leaving = event.key === 'Escape' && !event.isComposing;
              return false;
            },
            mousedown: stay,
            blur: stay,
          },
        },
      }),
    ];
  },
});

/**
 * Deleting acts on the selection, so a read only block must be the selection whenever it was the
 * thing clicked, and must not be before anything was: typing would replace it.
 */
export const ReadOnlyBlocks = Extension.create({
  name: 'readOnlyBlocks',
  onCreate() {
    const { state, view } = this.editor;
    if (!(state.selection instanceof NodeSelection)) return;
    const text = Selection.findFrom(state.doc.resolve(0), 1, true);
    if (text) view.dispatch(state.tr.setSelection(text).setMeta('addToHistory', false));
  },
  addProseMirrorPlugins: () => [
    new Plugin({
      props: {
        /* Left alone, a click on the block already selected moves the cursor into the text beside it. */
        handleClickOn(view, _pos, node, nodePos) {
          if (node.type.name !== 'opaqueBlock') return false;
          /* Focus first: focusing reads the page's selection, which would undo the one set here. */
          if (!view.hasFocus()) view.focus();
          view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, nodePos)));
          return true;
        },
      },
    }),
  ],
});

/**
 * Splitting beside a soft line break would leave the break at the edge of a paragraph, as an empty
 * line. It is removed first, and the usual handling of Enter follows.
 */
export const SplitAtSoftBreak = Extension.create({
  name: 'splitAtSoftBreak',
  priority: 200,
  addKeyboardShortcuts() {
    return {
      Enter: () => {
        const { selection, tr } = this.editor.state;
        const { $from, empty } = selection;
        if (!empty || $from.parent.type.name !== 'paragraph') return false;
        const at = $from.nodeBefore?.text?.endsWith('\n') ? $from.pos - 1 : $from.nodeAfter?.text?.startsWith('\n') ? $from.pos : null;
        if (at !== null) this.editor.view.dispatch(tr.delete(at, at + 1));
        return false;
      },
    };
  },
});
