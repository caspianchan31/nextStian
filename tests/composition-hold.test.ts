// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import { Collaboration } from '@tiptap/extension-collaboration';
import StarterKit from '@tiptap/starter-kit';
import * as Y from 'yjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdDuringComposition } from '@/lib/editor/composition-hold';
import { FIELD } from '@/lib/realtime/protocol';

/*
 * Other people's changes wait while this writer spells a word with an input method. The room here
 * is a Yjs document joined to another writer's document directly, without a server.
 */

let room: Y.Doc;
let other: Y.Doc;
let editors: Editor[] = [];

function join(a: Y.Doc, b: Y.Doc) {
  a.on('update', (update: Uint8Array, origin: unknown) => origin !== b && Y.applyUpdate(b, update, a));
  b.on('update', (update: Uint8Array, origin: unknown) => origin !== a && Y.applyUpdate(a, update, b));
}

function open() {
  const hold = holdDuringComposition(room);
  let composing = false;
  const editor = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    extensions: [StarterKit.configure({ undoRedo: false }), Collaboration.configure({ document: hold.doc, field: FIELD }), hold.extension],
  });
  editors.push(editor);
  Object.defineProperty(editor.view, 'composing', { get: () => composing });
  return {
    hold,
    editor,
    startSpelling: () => (composing = true),
    /* The browser stops composing without a compositionend event. */
    loseTrack: () => (composing = false),
    endSpelling: () => {
      composing = false;
      editor.view.dom.dispatchEvent(new Event('compositionend'));
    },
  };
}

const text = (doc: Y.Doc) => doc.getXmlFragment(FIELD).toString();
const otherTypes = (words: string) =>
  other.transact(() => {
    const paragraph = other.getXmlFragment(FIELD).get(0) as Y.XmlElement;
    (paragraph.get(0) as Y.XmlText).insert(0, words);
  });

beforeEach(() => {
  vi.useFakeTimers();
  room = new Y.Doc();
  other = new Y.Doc();
  join(room, other);
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText('甲段。')]);
  other.getXmlFragment(FIELD).insert(0, [paragraph]);
});

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  room.destroy();
  other.destroy();
  vi.useRealTimers();
});

describe('holding other people’s changes during composition', () => {
  it('starts from the room and passes changes both ways while nobody spells', () => {
    const log = vi.spyOn(console, 'log');
    const { editor, hold } = open();
    expect(hold.doc.clientID).toBe(room.clientID);
    expect(editor.getText()).toBe('甲段。');

    otherTypes('乙');
    expect(editor.getText()).toBe('乙甲段。');

    editor.commands.insertContentAt(editor.state.doc.content.size - 1, '丙');
    expect(text(other)).toContain('乙甲段。丙');
    expect(hold.doc.clientID).toBe(room.clientID);
    expect(log.mock.calls.flat().join(' ')).not.toContain('client-id');
    log.mockRestore();
  });

  it('an editor made again in the same room keeps this writer’s client id', () => {
    const first = open();
    first.editor.commands.insertContentAt(first.editor.state.doc.content.size - 1, '一');
    first.editor.destroy();
    const again = open();
    again.editor.commands.insertContentAt(again.editor.state.doc.content.size - 1, '二');
    expect(again.hold.doc.clientID).toBe(room.clientID);
    expect(again.editor.getText()).toBe('甲段。一二');
    expect(text(other)).toContain('甲段。一二');
  });

  it('holds the room’s changes while a word is spelt and hands them over once it is done', () => {
    const { editor, startSpelling, endSpelling } = open();
    startSpelling();
    otherTypes('乙');
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, '同时');
    expect(editor.getText()).toBe('甲段。同时');
    expect(text(other)).toContain('乙甲段。同时');

    endSpelling();
    vi.advanceTimersByTime(20);
    expect(editor.getText()).toBe('甲段。同时');
    vi.advanceTimersByTime(100);
    expect(editor.getText()).toBe('乙甲段。同时');
    expect(text(room)).toBe(text(other));
  });

  it('hands changes over even when the browser never says the word ended', () => {
    const { editor, startSpelling, loseTrack } = open();
    startSpelling();
    otherTypes('乙');
    vi.advanceTimersByTime(1000);
    expect(editor.getText()).toBe('甲段。');

    loseTrack();
    vi.advanceTimersByTime(1000);
    expect(editor.getText()).toBe('乙甲段。');
  });

  it('hands changes over when the writer leaves the editor or the page mid-word', () => {
    const { editor, startSpelling } = open();
    startSpelling();
    otherTypes('乙');
    editor.view.dom.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(100);
    expect(editor.getText()).toBe('乙甲段。');

    otherTypes('丁');
    expect(editor.getText()).toBe('乙甲段。');
    window.dispatchEvent(new Event('pagehide'));
    vi.advanceTimersByTime(100);
    expect(editor.getText()).toBe('丁乙甲段。');
  });

  it('gives the held changes to the document when the editor closes mid-word', () => {
    const { editor, hold, startSpelling } = open();
    startSpelling();
    otherTypes('乙');
    editor.destroy();
    vi.advanceTimersByTime(10);
    expect(text(hold.doc)).toBe(text(room));
  });

  it('lets go of the room when the room ends', () => {
    const { hold } = open();
    const destroyed = vi.fn();
    hold.doc.on('destroy', destroyed);
    room.destroy();
    expect(destroyed).toHaveBeenCalledOnce();
  });
});
