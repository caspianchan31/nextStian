import { readFileSync, readdirSync } from 'node:fs';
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

const root = path.resolve(import.meta.dirname, '..');

const markdownFiles = (dir: string) =>
  readdirSync(path.join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.mdx?$/.test(file))
    .map((file) => path.posix.join(dir, file.replaceAll('\\', '/')));

const repositoryDocuments = [
  ...markdownFiles('content/docs'),
  ...markdownFiles('docs'),
  'README.md',
  'README.zh-CN.md',
  'ROADMAP.md',
  'CONTRIBUTING.md',
  'CLA.md',
];

const formatOf = (file: string): BlockFormat => (file.endsWith('.md') ? 'md' : 'mdx');

const page = (body: string) => `---\ntitle: 往返用例\ndescription: 块编辑\n---\n\n${body}\n`;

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

const fixtures: Record<string, string> = {
  headings: '# 一级\n\n## 二级 [#custom-id]\n\nSetext 标题\n---------\n\n###### 六级 `code`',
  marks: '普通 **粗体** *斜体* ~~删除~~ `行内代码` **`加粗代码`** [链接](https://example.com "标题") 和 __另一种粗体__。',
  cjk: '**注意：**这是中文，*斜体。*后面紧跟汉字；中*间*强调。',
  softBreaks: '第一行\n第二行\n第三行',
  hardBreaks: '第一行  \n第二行\\\n第三行',
  literals: '转义 \\* \\_ \\# \\< \\{ \\[ 与实体 &amp; &lt; 以及 NEXTSTIAN_SETUP_TOKEN、$100、a | b。',
  urls: '裸链接 https://example.com/a_b_c?x=1&y=2 和 www.example.com，邮箱 someone@example.com。',
  bulletList: '- 甲\n- 乙\n  - 嵌套 **粗**\n  - 嵌套二\n\n    嵌套里的第二段\n- 丙',
  starList: '* 星号列表\n* 第二项',
  orderedList: '3. 从三开始\n4. 第四项\n\n5. 松散项',
  taskList: '- [ ] 未完成\n- [x] 已完成\n  - [ ] 子任务',
  mixedTasks: '- [ ] 任务\n- 普通项',
  adjacentLists: '- 甲\n\n* 乙',
  quote: '> 引用一\n> 续行\n>\n> - 引用里的列表\n>\n> ```js\n> const a = 1;\n> ```',
  code: '```ts title="a.ts"\nconst a = `b`;\n\n\nexport {};\n```\n\n````md\n```js\n嵌套围栏\n```\n````\n\n    缩进代码\n\n~~~\n波浪围栏\n~~~',
  mermaid: '```mermaid\nflowchart TD\n  A[开始] --> B{判断}\n```',
  openapiFence:
    '```openapi\nopenapi: 3.1.0\ninfo:\n  title: 接口\n  version: "1"\npaths:\n  /a/{id}:\n    get:\n      responses:\n        "200": { description: ok }\n```',
  table: '| 左 | 中 | 右 |\n| :--- | :---: | ---: |\n| `a\\|b` | **粗** | [链](/docs) |\n|  | 空单元格 |  |',
  unevenTable: '| a | b |\n| - | - |\n| 只有一格 |\n| 1 | 2 | 3 |',
  rule: '上\n\n***\n\n下',
  image: '图片 ![说明](/api/spaces/main/assets/a_1 "标题") 在行内。\n\n![独立图片](https://example.com/a.png)',
  inlineMath: '复杂度 $O(\\log n)$，边界 $i<n$。',
  blockMath: '$$\n\\sum_{i=0}^{n} i\n$$\n\n$$ E = mc^2 $$',
  unclosedMath: '旧文档里单独的\n\n$$\n\n后面还有正文。',
  footnote: '带脚注[^1]的段落。\n\n[^1]: 脚注内容。',
  reference: '引用式[链接][ref]和![图][ref]。\n\n[ref]: https://example.com/x "ref"',
  callout: '<Callout title="注意 &quot;引号&quot;" type="warn">\n  第一段，含 **粗体**。\n\n  - 列表\n</Callout>',
  compactCallout: '<Callout>一行内容</Callout>',
  emptyCallout: '<Callout type="info">\n</Callout>',
  nestedComponents: '<Callout>\n  <Cards>\n    <Card title="内层" />\n  </Cards>\n</Callout>',
  cards: '<Cards>\n  <Card title="甲" href="/docs/a" description="说明" />\n  <Card title="乙" />\n</Cards>',
  steps: '<Steps>\n  <Step>\n\n  ### 第一步\n\n  </Step>\n  <Step>\n\n  内容\n\n  </Step>\n</Steps>',
  tabs: '<Tabs items="npm,pnpm">\n  <Tab>\n\n  ```bash\n  npm i\n  ```\n\n  </Tab>\n  <Tab value="pnpm">pnpm i</Tab>\n</Tabs>',
  accordions: '<Accordions type="single">\n  <Accordion title="问" id="q">\n    答\n  </Accordion>\n</Accordions>',
  openapiComponent:
    '<OpenAPI title="接口" defaultExpanded="true">\n\n```openapi\nopenapi: 3.1.0\ninfo: { title: a, version: "1" }\npaths: {}\n```\n\n</OpenAPI>',
  inlineComponent: '一段里有 <Callout title="行内">提示</Callout> 组件。',
  componentInList: '- 列表项\n\n  <Callout>\n    项内组件\n  </Callout>',
  unknownJsx: '<Unknown prop={1 + 1}>\n  白名单外组件\n</Unknown>',
  expression: '{/* MDX 注释 */}\n\n正文 {1 + 1}',
  esm: "import X from './x';\n\nexport const a = 1;",
  importWord: '\\import 不是语句的说明。',
  ordering: '## 段落与列表\n段落紧跟列表\n- 甲\n- 乙\n> 紧跟引用',
};

const mdOnly: Record<string, string> = {
  htmlBlock: '<div align="center">\n  <img src="a.png">\n</div>\n\n正文 <kbd>Ctrl</kbd> 与 <!-- 注释 --> 结束。',
  comment: '<!-- 只在源码里 -->\n\n正文',
  autolinks: '<https://example.com> 与 <a@b.com>',
};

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

  it.each(cases)('%s: unchanged output equals the source, or the page is refused', (name, source, format) => {
    const result = openBlockDocument(source, format);
    if (!result.ok) {
      expect(result.reason).toMatch(/无法|不一致|超出/);
      return;
    }
    const document = result.document;
    expect(serializeBlockDocument(document, document.schema.nodeFromJSON(document.content))).toBe(source);
  });

  it.each(cases)('%s: adding a paragraph leaves the existing bytes alone', (_name, source, format) => {
    if (!openBlockDocument(source, format).ok) return;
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
