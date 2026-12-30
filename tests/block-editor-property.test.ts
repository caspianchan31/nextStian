import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Node as ProseNode } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { describe, expect, it } from 'vitest';
import { parseBody, splitFrontmatter } from '@/lib/docs/validate';
import { openBlockDocument, verifyBlockDocument, type BlockDocument, type BlockFormat } from '@/lib/editor/document';
import { fixtures, formatOf, mdOnly, page, repositoryDocuments, root } from './helpers/block-editor-fixtures';

/* Neither occurs in the documents, so removing it from the output must give the original back. */
const SENTINELS = ['Ж', '‡'];
const EDITS_PER_PAGE = 6;

function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

interface Facts {
  hrefs: string[];
  text: string;
}

/** What a reader gets, read with the page's own parser and independently of the editor's code. */
function facts(source: string, format: BlockFormat): Facts {
  const out: Facts = { hrefs: [], text: '' };
  const { body } = splitFrontmatter(source);
  /*
   * The one intended change of target: a bare address ends before the Chinese punctuation that
   * GFM reads into it.
   */
  const target = (node: any): string => {
    const text = node.children?.length === 1 ? String(node.children[0].value ?? '') : '';
    const bare = node.type === 'link' && body.slice(node.position?.start.offset, node.position?.end.offset) === text;
    const at = bare ? text.search(/[，。；：！？、…）】》」』]/) : -1;
    return at > 0 ? node.url.slice(0, at - text.length) : node.url;
  };
  const visit = (node: any) => {
    if (node.type === 'link' || node.type === 'definition' || node.type === 'image') {
      out.hrefs.push(`${target(node)}|${node.title ?? ''}`);
    }
    if (['text', 'inlineCode', 'code', 'math', 'inlineMath', 'html'].includes(node.type)) out.text += node.value;
    if (node.type === 'code') out.text += `${node.lang ?? ''}${node.meta ?? ''}`;
    /* Attribute order carries no meaning; a rewritten Callout puts `title` first. */
    out.text += (node.attributes ?? [])
      .map((attribute: any) => `${attribute.name}=${String(attribute.value)}`)
      .sort()
      .join();
    node.children?.forEach(visit);
  };
  visit(parseBody(body, format));
  /* Only the whitespace Markdown itself trims; full-width and non-breaking spaces must survive. */
  out.text = out.text.replace(/[ \t\r\n]+/g, '');
  return out;
}

function readOnly(doc: ProseNode): string[] {
  const out: string[] = [];
  doc.descendants((node) => {
    if (node.type.name === 'opaqueBlock' || node.type.name === 'opaqueInline') out.push(String(node.attrs.raw));
  });
  return out;
}

/** Positions strictly inside a run of text, so the typed character takes that run's marks. */
function positions(doc: ProseNode): number[] {
  const out: number[] = [];
  doc.descendants((node, position) => {
    if (!node.isText) return true;
    let offset = 0;
    for (const character of node.text!) {
      offset += character.length;
      if (offset < node.text!.length) out.push(position + offset);
    }
    return false;
  });
  return out;
}

function check(name: string, source: string, format: BlockFormat, seed: number): number {
  const opened = openBlockDocument(source, format);
  if (!opened.ok) throw new Error(`: ${opened.reason}`);
  const document: BlockDocument = opened.document;
  const doc = document.schema.nodeFromJSON(document.content);
  const before = facts(source, format);
  const kept = readOnly(doc);
  const candidates = positions(doc);
  const next = random(seed);
  let edits = 0;

  for (let turn = 0; candidates.length && turn < EDITS_PER_PAGE; turn += 1) {
    const at = candidates[Math.floor(next() * candidates.length)];
    const sentinel = SENTINELS[turn % SENTINELS.length];
    const edited = EditorState.create({ doc }).tr.insertText(sentinel, at).doc;
    const near = doc.textBetween(Math.max(0, at - 12), Math.min(doc.content.size, at + 12), ' ');
    const label = `${name} @${at} ${sentinel} near ${JSON.stringify(near)}`;
    const result = verifyBlockDocument(document, edited);
    expect(result.ok ? '' : result.reason, label).toBe('');
    if (!result.ok) continue;

    const after = facts(result.source, format);
    expect(after.hrefs, label).toEqual(before.hrefs);
    expect(after.text.split(sentinel).length, label).toBe(2);
    expect(after.text.replace(sentinel, ''), label).toBe(before.text);
    for (const raw of kept) {
      expect(result.source.replace(/\r\n/g, '\n'), label).toContain(raw.replace(/\r\n/g, '\n'));
    }
    edits += 1;
  }
  return edits;
}

describe('block editor property: typing one character changes nothing else', () => {
  it('holds for every repository document', { timeout: 600_000 }, () => {
    let edits = 0;
    repositoryDocuments.forEach((file, index) => {
      edits += check(file, readFileSync(path.join(root, file), 'utf8'), formatOf(file), 1000 + index);
    });
    expect(edits).toBeGreaterThan(repositoryDocuments.length * EDITS_PER_PAGE * 0.8);
  });

  it.each([
    ...Object.entries(fixtures).map(([name, body]) => [name, page(body), 'mdx'] as const),
    ...Object.entries(mdOnly).map(([name, body]) => [name, page(body), 'md'] as const),
  ])('holds for the %s fixture', (name, source, format) => {
    check(name, source, format, name.length * 7919);
  });
});
