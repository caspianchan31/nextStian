import { Extension } from '@tiptap/core';
import { Plugin, type Transaction } from '@tiptap/pm/state';
import { ReplaceStep } from '@tiptap/pm/transform';
import { serializeBlockDocument, type BlockDocument } from './document';

/**
 * Refuses a change that cannot be written as Markdown. Applied, it would leave the editor showing
 * something the page's draft, and so the next save, does not hold.
 * `trusted` lets through changes that must apply as they are, such as edits from a realtime room:
 * refusing one would leave the editor out of step with the room.
 */
export const keepSerializable = (
  base: () => BlockDocument,
  refused: () => void,
  trusted: (transaction: Transaction) => boolean = () => false,
) =>
  Extension.create({
    name: 'keepSerializable',
    addProseMirrorPlugins: () => [
      new Plugin({
        filterTransaction: (transaction) => {
          if (!transaction.docChanged || trusted(transaction)) return true;
          try {
            serializeBlockDocument(base(), transaction.doc);
            return true;
          } catch {
            refused();
            return false;
          }
        },
      }),
    ],
  });

/**
 * Whether this change typed a slash, or the `、` a Chinese input method types on the same key.
 * Only that opens the command menu: moving to text which already reads `/list` must not, as Enter
 * would then replace it.
 */
export function typedSlash(changed: Transaction): boolean {
  /* Another plugin's addition to the typing asks again; the typing is what counts. */
  const transaction: Transaction = changed.getMeta('appendedTransaction') ?? changed;
  /* Typing carries `uiEvent: 'input'` in a browser. */
  if (['paste', 'cut', 'drop'].includes(transaction.getMeta('uiEvent'))) return false;
  return transaction.steps.some(
    (step) => step instanceof ReplaceStep && /^[/、]$/.test(step.slice.content.textBetween(0, step.slice.content.size)),
  );
}
