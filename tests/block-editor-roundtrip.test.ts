import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Node as ProseNode } from '@tiptap/pm/model';
import { EditorState, type Transaction } from '@tiptap/pm/state';
import { describe, expect, it } from 'vitest';
import { canonicalDocument } from '@/lib/editor/canonical';
import {
  openBlockDocument,
  removedOpaque,
  serializeBlockDocument,
  verifyBlockDocument,
  type BlockDocument,
  type BlockFormat,
} from '@/lib/editor/document';
import { formatOf, fixtures, mdOnly, page, repositoryDocuments, root } from './helpers/block-editor-fixtures';

function open(source: string, format: BlockFormat = 'mdx') {
  const result = openBlockDocument(source, format);
  if (!result.ok) throw new Error(result.reason);
  const document = result.document;
  return { document, doc: document.schema.nodeFromJSON(document.content) };
}

function edit(doc: ProseNode, change: (tr: Transaction) => Transaction) {
  return change(EditorState.create({ doc }).tr).doc;
}

/** Position at the end of the first text block whose text contains `needle`. */
function endOf(doc: ProseNode, needle: string): number {
  let found = -1;
  doc.descendants((node, position) => {
    if (found < 0 && node.isTextblock && node.textContent.includes(needle)) found = position + node.nodeSize - 1;
  });
  if (found < 0) throw new Error(`no text block with ${needle}`);
  return found;
}

const append = (doc: ProseNode, needle: string, text: string) =>
  edit(doc, (tr) => tr.insertText(text, endOf(doc, needle)));

function saved(document: BlockDocument, doc: ProseNode): string {
  const result = verifyBlockDocument(document, doc);
  if (!result.ok) throw new Error(`${result.reason}\n${serializeBlockDocument(document, doc)}`);
  return result.source;
}

describe('block editor round trip: repository documents', () => {
  it.each(repositoryDocuments)('%s opens and is unchanged byte for byte', (file) => {
    const source = readFileSync(path.join(root, file), 'utf8');
    const { document, doc } = open(source, formatOf(file));
    expect(serializeBlockDocument(document, doc)).toBe(source);
    expect(removedOpaque(document, doc)).toEqual([]);
  });

  it('keeps the text of every editable repository block when all of them are rewritten', { timeout: 180_000 }, () => {
    let blocks = 0;
    let opaque = 0;
    for (const file of repositoryDocuments) {
      const format = formatOf(file);
      const { document, doc } = open(readFileSync(path.join(root, file), 'utf8'), format);
      const rewritten = serializeBlockDocument({ ...document, originals: new Map(), markdown: new WeakMap() }, doc);
      const again = open(rewritten, format);
      expect(canonicalDocument(again.document.content), file).toEqual(canonicalDocument(document.content));
      blocks += doc.childCount;
      opaque += document.opaque.length;
    }
    expect(blocks).toBeGreaterThan(1000);
    expect(opaque / blocks).toBeLessThan(0.1);
  });
});

describe('block editor round trip: syntax fixtures', () => {
  const cases = [
    ...Object.entries(fixtures).map(([name, body]) => [name, page(body), 'mdx'] as const),
    ...Object.entries(mdOnly).map(([name, body]) => [name, page(body), 'md'] as const),
    ['crlf', page('## 标题\n\n第一行\n第二行\n\n- 甲\n- 乙').replace(/\n/g, '\r\n'), 'mdx'] as const,
    ['no trailing newline', '---\ntitle: a\n---\n正文', 'mdx'] as const,
    ['extra spacing', '---\ntitle: a\n---\n\n\n\n甲\n\n\n\n\n乙\n\n\n', 'mdx'] as const,
    ['empty body', '---\ntitle: a\n---\n', 'mdx'] as const,
  ];

  /* Every fixture must open. These are the ones with blocks kept read only, and how many. */
  const readOnlyBlocks: Record<string, number> = {
    cjk: 1,
    mixedTasks: 1,
    unevenTable: 1,
    blockMath: 1,
    footnote: 1,
    reference: 1,
    nestedComponents: 1,
    cards: 1,
    steps: 1,
    tabs: 1,
    accordions: 1,
    openapiComponent: 1,
    componentInList: 1,
    unknownJsx: 1,
    expression: 1,
    esm: 2,
    htmlBlock: 1,
    comment: 1,
  };

  it.each(cases)('%s: opens, and unchanged output equals the source', (name, source, format) => {
    const { document, doc } = open(source, format);
    expect(document.opaque.length).toBe(readOnlyBlocks[name] ?? 0);
    expect(serializeBlockDocument(document, doc)).toBe(source);
  });

  it.each(cases)('%s: adding a paragraph leaves the existing bytes alone', (_name, source, format) => {
    const { document, doc } = open(source, format);
    const added = edit(doc, (tr) =>
      tr.insert(tr.doc.content.size, document.schema.node('paragraph', null, document.schema.text('新增段落'))),
    );
    const output = saved(document, added);
    expect(output).toContain('新增段落');
    expect(output.startsWith(source.trimEnd())).toBe(true);
  });

  it('refuses pages that do not parse', () => {
    for (const body of ['<Callout>\n没有闭合', '正文里的裸 < 符号与 { 花括号']) {
      const result = openBlockDocument(page(body), 'mdx');
      expect(result.ok).toBe(false);
    }
  });

  it('keeps unknown syntax as read only blocks with the original text', () => {
    for (const name of ['cards', 'steps', 'tabs', 'accordions', 'openapiComponent', 'unknownJsx']) {
      const { document } = open(page(fixtures[name]));
      expect(document.opaque.length, name).toBeGreaterThan(0);
      const kept = (document.content.content ?? []).map((node) => node.attrs?.raw).join('\n\n');
      expect(kept, name).toBe(fixtures[name]);
    }
    const math = open(page(fixtures.blockMath));
    expect(math.document.content.content?.[0].attrs?.raw).toBe('$$\n\\sum_{i=0}^{n} i\n$$');
  });
});

describe('block editor edits', () => {
  it('rewrites only the edited block', () => {
    const body = fixtures.cards + '\n\n* 星号\n* 列表\n\n原段落 __保持__\n\n| a  |  b |\n|----|----|\n| 1  |  2 |';
    const source = page(body);
    const { document, doc } = open(source);
    const output = saved(document, append(doc, '原段落', '，追加'));
    expect(output).toBe(source.replace('原段落 __保持__', '原段落 **保持，追加**'));
  });

  it.each([
    '<Tabs> 不是组件',
    '{value} 不是表达式',
    '价格 $5 和 $x$ 不是公式',
    '**不是粗体** _不是斜体_ `不是代码`',
    '[不是链接](x)',
    'a | b ~~ c',
    '结尾反斜杠 \\',
    'http://example.com/a_b?c=*d* 之后',
    'user_name@example.com 与 a_b_c',
    '&copy; 保持字面',
  ])('typed text %j stays literal', (typed) => {
    const { document, doc } = open(page('开头'));
    const next = append(doc, '开头', ` ${typed}`);
    const again = open(saved(document, next));
    expect(again.doc.textContent).toBe(`开头 ${typed}`);
    expect(again.document.opaque).toEqual([]);
  });

  it.each(['# 不是标题', '- 不是列表', '1. 不是列表', '> 不是引用', 'import x from "y"', 'export default 1', '---', '    四个空格'])(
    'a paragraph starting with %j stays a paragraph',
    (typed) => {
      const { document, doc } = open(page('开头'));
      const next = edit(doc, (tr) =>
        tr.insert(tr.doc.content.size, document.schema.node('paragraph', null, document.schema.text(typed))),
      );
      const again = open(saved(document, next));
      expect(again.doc.childCount).toBe(2);
      expect(again.doc.child(1).type.name).toBe('paragraph');
      expect(again.doc.child(1).textContent).toBe(typed.trim());
    },
  );

  it('moves edge whitespace out of emphasis', () => {
    const { document, doc } = open(page('开头'));
    const schema = document.schema;
    const next = edit(doc, (tr) =>
      tr.insert(
        tr.doc.content.size,
        schema.node('paragraph', null, [schema.text('粗体 ', [schema.mark('bold')]), schema.text('之后 ')]),
      ),
    );
    expect(saved(document, next)).toContain('**粗体** 之后');
  });

  it('edits lists, tables, code and callouts', () => {
    const source = page(
      ['- 甲\n- 乙', '| a | b |\n| :- | -: |\n| 1 | 2 |', '```ts title="x"\nold\n```', '<Callout type="warn">\n  提示内容\n</Callout>'].join(
        '\n\n',
      ),
    );
    const { document, doc } = open(source);
    let next = append(doc, '乙', '二');
    next = append(next, '2', '0');
    next = append(next, 'old', '\nnew');
    next = append(next, '提示内容', '更新');
    const output = saved(document, next);
    expect(output).toContain('- 乙二');
    expect(output).toContain('| 1 | 20 |');
    expect(output).toContain('| :- | -: |');
    expect(output).toContain('```ts title="x"\nold\nnew\n```');
    expect(output).toMatch(/<Callout type="warn">\n\s+提示内容更新\n<\/Callout>/);
  });

  it('keeps two lists apart when the block between them is removed', () => {
    const { document, doc } = open(page('- 甲\n\n中间\n\n- 乙'));
    const start = doc.child(0).nodeSize;
    const next = edit(doc, (tr) => tr.delete(start, start + doc.child(1).nodeSize));
    const again = open(saved(document, next));
    expect(again.doc.childCount).toBe(2);
  });

  it('keeps CRLF line endings in rewritten blocks', () => {
    const source = page('第一行\n第二行\n\n不动').replace(/\n/g, '\r\n');
    const { document, doc } = open(source);
    const output = saved(document, append(doc, '第二行', '改'));
    expect(output).toContain('第二行改\r\n');
    expect(output.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('reports removed read only content', () => {
    const { document, doc } = open(page(`${fixtures.cards}\n\n正文 ![图](/a.png)`));
    const next = edit(doc, (tr) => tr.delete(0, doc.child(0).nodeSize));
    expect(removedOpaque(document, next)).toEqual([fixtures.cards]);
    expect(saved(document, next)).not.toContain('<Cards>');
  });

  it('keeps inline syntax it cannot edit while the text around it changes', () => {
    const { document, doc } = open(page('见 ![图](/a.png) 与 $x_1$、脚注[^n]。\n\n[^n]: 注'));
    const output = saved(document, append(doc, '见', '补充'));
    expect(output).toContain('见 ![图](/a.png) 与 $x_1$、脚注[^n]。补充');
    expect(output).toContain('[^n]: 注');
  });

  it('refuses to write content that MDX cannot hold', () => {
    const { document, doc } = open(page('| a |\n| - |\n| 1 |'));
    const spanned = edit(doc, (tr) => {
      let position = -1;
      doc.descendants((node, at) => {
        if (node.type.name === 'tableCell') position = at;
      });
      return tr.setNodeAttribute(position, 'colspan', 2);
    });
    expect(verifyBlockDocument(document, spanned).ok).toBe(false);
  });

  const sections = (count: number) =>
    Array.from({ length: count }, (_, index) => `## 小节 ${index}\n\n这是第 ${index} 段正文，含 **粗体** 与 \`code\`。`).join('\n\n');

  it('refuses pages that are too large to check on every save', () => {
    for (const body of [sections(501), '长'.repeat(50_000)]) {
      const result = openBlockDocument(page(body), 'mdx');
      expect(result.ok ? '' : result.reason).toContain('请用源码模式编辑');
    }
  });

  it('opens and saves a page at the block limit', () => {
    const source = page(sections(500));
    const started = performance.now();
    const { document, doc } = open(source);
    expect(saved(document, append(doc, '小节 7', '改'))).toContain('## 小节 7改');
    expect(performance.now() - started).toBeLessThan(30_000);
    console.log(`open + save of ${Buffer.byteLength(source)} bytes: ${Math.round(performance.now() - started)} ms`);
  });
});
