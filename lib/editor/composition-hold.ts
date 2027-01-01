/**
 * Keeps other people's changes away from the editor while this writer spells a word with an input
 * method, and hands them over as soon as the word is done.
 *
 * ProseMirror keeps a word being spelt only while the text around it is unchanged, so a change from
 * the room right at that spot makes the browser lose the word and its letters stay on the page.
 * Neither ProseMirror nor the Yjs binding waits for the word (see the pull request for the versions
 * checked). Holding back only the editor's redraw would let the binding, which writes the editor
 * back into the shared document, erase what it had not drawn. So the editor gets a document of its
 * own: its changes reach the room document at once, and the room's changes reach it unless a word
 * is being spelt. Both documents share one client id, so carets and the people list still tell
 * this writer apart.
 */
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import * as Y from 'yjs';

/* ProseMirror reads the finished word from the page within 20 ms of the composition ending. */
const SETTLE_MS = 50;
/* While changes wait, how often to look again, in case the browser never says the word ended. */
const RECHECK_MS = 250;

export interface CompositionHold {
  /** The document the editor binds to. */
  doc: Y.Doc;
  extension: Extension;
}

export function holdDuringComposition(room: Y.Doc): CompositionHold {
  const origin = { holdDuringComposition: true };
  const clientID = room.clientID;
  const doc = new Y.Doc({ gc: room.gc });
  doc.clientID = clientID;
  /*
   * Yjs warns and takes a new client id when an update brings in changes made under its own, as if
   * someone else took it. Changes this writer made reach the room document that way, so it steps
   * aside to a spare id meanwhile. Only the room document and the editor document before it is
   * drawn ever receive them; carets read the editor document's id while it is drawn.
   */
  const spare = crypto.getRandomValues(new Uint32Array(1))[0];
  const stepAside = (target: Y.Doc, update: Uint8Array) => {
    target.clientID = spare;
    try {
      Y.applyUpdate(target, update, origin);
    } finally {
      target.clientID = clientID;
    }
  };
  const apply = (target: Y.Doc, update: Uint8Array) => {
    Y.applyUpdate(target, update, origin);
    target.clientID = clientID;
  };
  stepAside(doc, Y.encodeStateAsUpdate(room));

  const waiting: Uint8Array[] = [];
  let view: EditorView | null = null;
  let endedAt = 0;
  let recheck: ReturnType<typeof setInterval> | undefined;
  let soon: ReturnType<typeof setTimeout> | undefined;

  const spelling = () => !!view && (view.composing || Date.now() - endedAt < SETTLE_MS);
  const release = (force: boolean) => {
    if (!waiting.length || (!force && spelling())) return;
    clearInterval(recheck);
    recheck = undefined;
    apply(doc, Y.mergeUpdates(waiting.splice(0)));
  };
  const releaseSoon = (delay: number, force = false) => {
    clearTimeout(soon);
    soon = setTimeout(() => release(force), delay);
  };

  const fromRoom = (update: Uint8Array, from: unknown) => {
    if (from === origin) return;
    if (!waiting.length && !spelling()) return apply(doc, update);
    waiting.push(update);
    if (!spelling()) return release(false);
    recheck ??= setInterval(() => release(false), RECHECK_MS);
  };
  const toRoom = (update: Uint8Array, from: unknown) => {
    if (from !== origin) stepAside(room, update);
  };
  room.on('update', fromRoom);
  doc.on('update', toRoom);
  const stop = () => {
    clearInterval(recheck);
    clearTimeout(soon);
    room.off('update', fromRoom);
    doc.off('update', toRoom);
    room.off('destroy', stop);
    doc.off('destroy', stop);
    if (!doc.isDestroyed) doc.destroy();
  };
  room.on('destroy', stop);
  doc.on('destroy', stop);

  const extension = Extension.create({
    name: 'holdDuringComposition',
    addProseMirrorPlugins: () => [
      new Plugin({
        key: new PluginKey('holdDuringComposition'),
        view: (editorView) => {
          view = editorView;
          if (waiting.length) releaseSoon(0);
          const ended = () => {
            endedAt = Date.now();
            releaseSoon(SETTLE_MS);
          };
          /* Leaving the editor or the page ends the word for the writer, whatever the browser says. */
          const left = () => releaseSoon(SETTLE_MS, true);
          const hidden = () => document.visibilityState === 'hidden' && left();
          editorView.dom.addEventListener('compositionend', ended);
          editorView.dom.addEventListener('blur', left);
          document.addEventListener('visibilitychange', hidden);
          window.addEventListener('pagehide', left);
          return {
            destroy: () => {
              editorView.dom.removeEventListener('compositionend', ended);
              editorView.dom.removeEventListener('blur', left);
              document.removeEventListener('visibilitychange', hidden);
              window.removeEventListener('pagehide', left);
              if (view === editorView) view = null;
              /* After the binding has let go of this view; an editor made again on the document gets them too. */
              releaseSoon(0, true);
            },
          };
        },
      }),
    ],
  });

  return { doc, extension };
}
