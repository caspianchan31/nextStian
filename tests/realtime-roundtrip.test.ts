import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Node as ProseNode } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { prosemirrorToYXmlFragment, updateYFragment, yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { openBlockDocument, serializeBlockDocument, verifyBlockDocument, type BlockFormat } from '@/lib/editor/document';
import { fixtures, formatOf, mdOnly, page, repositoryDocuments, root } from './helpers/block-editor-fixtures';

/* Gate 3 of the realtime plan: every existing round trip case goes through Yjs and back unchanged. */

const FIELD = 'default';

function open(source: string, format: BlockFormat) {
  const result = openBlockDocument(source, format);
  if (!result.ok) throw new Error(result.reason);
  return { document: result.document, doc: result.document.schema.nodeFromJSON(result.document.content) };
}

/** What a second client sees: the room state encoded, sent and applied to a fresh document. */
function throughYjs(doc: ProseNode): ProseNode {
  const room = new Y.Doc();
  prosemirrorToYXmlFragment(doc, room.getXmlFragment(FIELD));
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(room));
  return yXmlFragmentToProseMirrorRootNode(other.getXmlFragment(FIELD), doc.type.schema);
}

const cases = [
  ...Object.entries(fixtures).map(([name, body]) => [name, page(body), 'mdx'] as const),
  ...Object.entries(mdOnly).map(([name, body]) => [name, page(body), 'md'] as const),
  ['crlf', page('## 标题\n\n第一行\n第二行\n\n- 甲\n- 乙').replace(/\n/g, '\r\n'), 'mdx'] as const,
  ['no trailing newline', '---\ntitle: a\n---\n正文', 'mdx'] as const,
  ['extra spacing', '---\ntitle: a\n---\n\n\n\n甲\n\n\n\n\n乙\n\n\n', 'mdx'] as const,
  ['empty body', '---\ntitle: a\n---\n', 'mdx'] as const,
];

describe('block documents through Yjs', () => {
  it.each(repositoryDocuments)('%s is unchanged byte for byte', (file) => {
    const source = readFileSync(path.join(root, file), 'utf8');
    const { document, doc } = open(source, formatOf(file));
    const back = throughYjs(doc);
    expect(back.toJSON()).toEqual(doc.toJSON());
    expect(serializeBlockDocument(document, back)).toBe(source);
  });

  it.each(cases)('%s: unchanged output equals the source', (_name, source, format) => {
    const { document, doc } = open(source, format);
    const back = throughYjs(doc);
    expect(back.toJSON()).toEqual(doc.toJSON());
    expect(serializeBlockDocument(document, back)).toBe(source);
  });

  it.each(cases)('%s: an edit made through Yjs saves the same bytes as one made locally', (_name, source, format) => {
    const { document, doc } = open(source, format);
    const paragraph = document.schema.node('paragraph', null, document.schema.text('新增段落'));
    const local = EditorState.create({ doc }).tr.insert(doc.content.size, paragraph).doc;

    /* The editor binding writes a changed document into the room with the same minimal diff. */
    const room = new Y.Doc();
    const fragment = room.getXmlFragment(FIELD);
    prosemirrorToYXmlFragment(doc, fragment);
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(room));
    const before = Y.encodeStateVector(room);
    room.transact(() => updateYFragment(room, fragment, local, { mapping: new Map(), isOMark: new Map() }));
    Y.applyUpdate(other, Y.encodeStateAsUpdate(room, before));
    const remote = yXmlFragmentToProseMirrorRootNode(other.getXmlFragment(FIELD), document.schema);

    const expected = verifyBlockDocument(document, local);
    const actual = verifyBlockDocument(document, remote);
    expect(actual).toEqual(expected);
    expect(actual.ok).toBe(true);
  });
});
