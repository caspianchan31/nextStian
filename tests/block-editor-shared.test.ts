// @vitest-environment happy-dom
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import type { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { Hocuspocus, type WebSocketLike } from '@hocuspocus/server';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { prosemirrorToYXmlFragment } from '@tiptap/y-tiptap';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import * as Y from 'yjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BlockEditor, type BlockEditorHandle } from '@/components/block-editor';
import type { RoomSession } from '@/components/realtime-room';
import { openBlockDocument } from '@/lib/editor/document';
import { FIELD } from '@/lib/realtime/protocol';

/*
 * PR 5 of the realtime plan: the block editor bound to a room through Tiptap's collaboration
 * extension, against a bare Hocuspocus room. Rooms, saving and access are tested in realtime-*.test.ts.
 */

/* The Node build of ws; the browser build this environment would pick only throws. */
const ws = createRequire(import.meta.url)('ws') as typeof import('ws');

const SOURCE = '---\ntitle: 页面\n---\n\n第一段。\n\n<Steps>\n  <Step>只读步骤</Step>\n</Steps>\n\n第二段。\n';

let hocuspocus: Hocuspocus;
let sockets: InstanceType<typeof ws.WebSocketServer>;
let url: string;
let mounted: Array<{ root: Root; container: HTMLElement; provider: HocuspocusProvider; ydoc: Y.Doc }> = [];

beforeEach(async () => {
  hocuspocus = new Hocuspocus({
    quiet: true,
    async onLoadDocument({ document }) {
      const opened = openBlockDocument(SOURCE, 'mdx');
      if (!opened.ok) throw new Error(opened.reason);
      prosemirrorToYXmlFragment(opened.document.schema.nodeFromJSON(opened.document.content), document.getXmlFragment(FIELD));
      return document;
    },
  });
  sockets = new ws.WebSocketServer({ port: 0, host: '127.0.0.1' });
  sockets.on('connection', (socket, request) => {
    const connection = hocuspocus.handleConnection(
      socket as unknown as WebSocketLike,
      new Request(`http://127.0.0.1${request.url ?? '/'}`),
      {},
    );
    socket.on('message', (data: Buffer) => connection.handleMessage(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
    socket.on('close', (code, reason) => connection.handleClose({ code, reason: reason.toString() } as CloseEvent));
  });
  await new Promise((resolve) => sockets.once('listening', resolve));
  url = `ws://127.0.0.1:${(sockets.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const { root, container, provider, ydoc } of mounted.splice(0)) {
    root.unmount();
    container.remove();
    provider.destroy();
    ydoc.destroy();
  }
  await new Promise((resolve) => sockets.close(resolve));
});

async function join(name: string) {
  const ydoc = new Y.Doc();
  const provider = new HocuspocusProvider({ url, name: 'page', document: ydoc, WebSocketPolyfill: ws.WebSocket as never });
  await vi.waitFor(() => {
    if (!provider.isSynced) throw new Error('not synced');
  });
  const session: RoomSession = { documentId: 'page', room: 'page', provider, ydoc, self: { id: name, name } };
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  mounted.push({ root, container, provider, ydoc });
  const handleRef: { current: BlockEditorHandle | null } = { current: null };
  const changes: string[] = [];
  root.render(
    createElement(BlockEditor, {
      value: SOURCE,
      saved: SOURCE,
      format: 'mdx',
      readOnly: false,
      onChange: (source: string) => changes.push(source),
      onExit: () => {},
      handleRef,
      shared: session,
    }),
  );
  const editor = await vi.waitFor(() => {
    const found = (container.querySelector('.ns-prose') as unknown as { editor?: Editor } | null)?.editor;
    if (!found || !handleRef.current) throw new Error('not mounted');
    return found;
  });
  const source = () => {
    const result = handleRef.current!.check();
    if (!result.ok) throw new Error(result.reason);
    return result.source;
  };
  return { editor, source, changes, container, provider };
}

function typeAfter(editor: Editor, needle: string, text: string) {
  let found = -1;
  editor.state.doc.descendants((node, position) => {
    if (found < 0 && node.isText && node.text!.includes(needle)) found = position + node.text!.indexOf(needle) + needle.length;
  });
  if (found < 0) throw new Error(`no text ${needle}`);
  editor.commands.setTextSelection(found);
  const { view } = editor;
  for (const character of text) {
    const { from, to } = view.state.selection;
    view.dispatch(view.state.tr.insertText(character, from, to).setMeta('uiEvent', 'input'));
  }
}

const text = (editor: Editor) => editor.state.doc.textBetween(0, editor.state.doc.content.size, '\n', '\n');

describe('the block editor in a room', () => {
  it('opens with the room content once, keeps read only blocks, and writes the page back byte for byte', async () => {
    const alice = await join('alice');
    const bob = await join('bob');
    expect(text(alice.editor)).toBe(text(bob.editor));
    expect(text(alice.editor).match(/第一段。/g)).toHaveLength(1);
    expect(alice.source()).toBe(SOURCE);
    expect(bob.source()).toBe(SOURCE);
  });

  it('shows each writer the other one’s typing, and both write the same MDX', async () => {
    const alice = await join('alice');
    const bob = await join('bob');
    typeAfter(alice.editor, '第一段。', '甲写的');
    typeAfter(bob.editor, '第二段。', '乙写的');
    await vi.waitFor(() => {
      expect(text(alice.editor)).toContain('乙写的');
      expect(text(bob.editor)).toContain('甲写的');
    });
    const expected = SOURCE.replace('第一段。', '第一段。甲写的').replace('第二段。', '第二段。乙写的');
    expect(alice.source()).toBe(expected);
    expect(bob.source()).toBe(expected);
    await vi.waitFor(() => expect(alice.changes.at(-1)).toBe(expected));
  });

  it('undoes only this writer’s own changes, and redoes them', async () => {
    const alice = await join('alice');
    const bob = await join('bob');
    typeAfter(alice.editor, '第一段。', '甲');
    await vi.waitFor(() => expect(text(bob.editor)).toContain('第一段。甲'));
    typeAfter(bob.editor, '第二段。', '乙');
    await vi.waitFor(() => expect(text(alice.editor)).toContain('第二段。乙'));

    expect(alice.editor.can().undo()).toBe(true);
    alice.editor.commands.undo();
    expect(text(alice.editor)).not.toContain('第一段。甲');
    expect(text(alice.editor)).toContain('第二段。乙');
    await vi.waitFor(() => expect(text(bob.editor)).not.toContain('第一段。甲'));

    alice.editor.commands.redo();
    await vi.waitFor(() => expect(text(bob.editor)).toContain('第一段。甲'));
    expect(text(bob.editor)).toContain('第二段。乙');
  });

  it('takes a change from the room even where a local one would be refused', async () => {
    const alice = await join('alice');
    const bob = await join('bob');
    /* A new paragraph after the end, the way a remote writer adds one. */
    bob.editor.commands.setTextSelection(TextSelection.atEnd(bob.editor.state.doc).from);
    bob.editor.commands.splitBlock();
    bob.editor.commands.insertContent('第三段');
    await vi.waitFor(() => expect(text(alice.editor)).toContain('第三段'));
    expect(alice.source()).toBe(`${SOURCE}\n第三段\n`);
  });

  it('shows where the other writer is, under their name', async () => {
    const alice = await join('alice');
    const bob = await join('bob');
    bob.provider.setAwarenessField('user', { id: 'bob', name: '乙' });
    /* A caret is shared only while the editor has focus. */
    bob.editor.view.focus();
    typeAfter(bob.editor, '第二段。', '乙');
    await vi.waitFor(() => {
      const label = alice.container.querySelector('.ns-caret .ns-caret-label');
      expect(label?.textContent).toBe('乙');
    });
    expect(alice.container.querySelector('.ns-caret')?.getAttribute('data-color')).toMatch(/^[0-7]$/);
  });
});
