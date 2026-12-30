import type { Node as ProseNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { describe, expect, it } from 'vitest';
import { insertImageTransaction, moveBlockTransaction } from '@/lib/editor/commands';
import { openBlockDocument, removedOpaque, verifyBlockDocument, type BlockDocument } from '@/lib/editor/document';
import { mayLeaveBlocks, type BlockCheck } from '@/lib/editor/leave';
import { blockExtensions, flattenLineBreaks } from '@/lib/editor/schema';
import { page } from './helpers/block-editor-fixtures';

function open(body: string) {
  const result = openBlockDocument(page(body), 'mdx');
  if (!result.ok) throw new Error(result.reason);
  const { document } = result;
  return { document, doc: document.schema.nodeFromJSON(document.content) };
}

const edit = (doc: ProseNode, change: (tr: Transaction) => Transaction) => change(EditorState.create({ doc }).tr).doc;

/** The position `offset` characters into the first text that contains `needle`. */
function inside(doc: ProseNode, needle: string, offset = 1): number {
  let found = -1;
  doc.descendants((node, position) => {
    if (found < 0 && node.isText && node.text!.includes(needle)) found = position + node.text!.indexOf(needle) + offset;
  });
  if (found < 0) throw new Error(`no text ${needle}`);
  return found;
}

const type = (doc: ProseNode, needle: string, text = 'X') => edit(doc, (tr) => tr.insertText(text, inside(doc, needle)));

function savedBody(document: BlockDocument, doc: ProseNode): string {
  const result = verifyBlockDocument(document, doc);
  if (!result.ok) throw new Error(result.reason);
  return result.source.slice(page('').length - 1, -1);
}

const editing = (body: string, needle: string) => {
  const { document, doc } = open(body);
  return savedBody(document, type(doc, needle));
};

describe('links survive an edit of their block', () => {
  it.each([
    ['接口 [https://a.com/v2](https://a.com/v2)，需要登录', '接', '接X口 [https://a.com/v2](https://a.com/v2)，需要登录'],
    ['请访问[www.example.com](http://www.example.com) 了解', '请', '请X访问[www.example.com](http://www.example.com) 了解'],
    ['见 [https://a.com/v1.](https://a.com/v1.)', '见', '见X [https://a.com/v1.](https://a.com/v1.)'],
    [
      '| a | b |\n| - | - |\n| [https://a.com/x](https://a.com/x)后 | 改 |',
      '改',
      '| a | b |\n| - | - |\n| [https://a.com/x](https://a.com/x)后 | 改X |',
    ],
    ['[a@b.com](mailto:a@b.com)的邮箱', '的', '[a@b.com](mailto:a@b.com)的X邮箱'],
  ])('%j', (body, needle, expected) => {
    expect(editing(body, needle)).toBe(expected);
  });

  it('writes a bare URL of an edited block with an explicit target, and leaves other blocks alone', () => {
    expect(editing('见 https://a.com/v2 的说明', '见')).toBe('见X [https://a.com/v2](https://a.com/v2) 的说明');
    expect(editing('见 https://a.com/v2\n\n改这里', '改')).toBe('见 https://a.com/v2\n\n改X这里');
  });
});

describe('only Markdown whitespace is trimmed', () => {
  it.each([
    ['　　段首缩进', '段', '　　段X首缩进'],
    ['价格：&nbsp;', '价', '价X格：&nbsp;'],
    ['第一行\\\n　　第二行', '第一', '第X一行\\\n　　第二行'],
    ['&nbsp;\n\n别的段', '别', '&nbsp;\n\n别X的段'],
    ['尾部全角　\n\n别的段', '别', '尾部全角　\n\n别X的段'],
  ])('%j', (body, needle, expected) => {
    expect(editing(body, needle)).toBe(expected);
  });

  it('keeps a full-width indent when the indented paragraph follows others', () => {
    expect(editing('前\n\n　　缩进段', '缩')).toBe('前\n\n　　缩X进段');
  });
});

describe('tables', () => {
  it('accepts a row added to an aligned table', () => {
    const { document, doc } = open('| a | b |\n| :- | -: |\n| 1 | 2 |');
    const row = document.schema.node(
      'tableRow',
      null,
      ['3', '4'].map((value) =>
        document.schema.node('tableCell', null, document.schema.node('paragraph', null, document.schema.text(value))),
      ),
    );
    const next = edit(doc, (tr) => tr.insert(doc.content.size - 1, row));
    expect(savedBody(document, next)).toBe('| a | b |\n| :- | -: |\n| 1 | 2 |\n| 3 | 4 |');
  });

  it('shows a line break that reaches a cell or heading as the space that will be saved', () => {
    const { document, doc } = open('## 标题\n\n| a | b |\n| - | - |\n| 甲乙 | 2 |');
    let state = EditorState.create({ doc, plugins: [flattenLineBreaks()] });
    for (const needle of ['标题', '甲乙']) {
      state = state.apply(state.tr.insert(inside(state.doc, needle), document.schema.node('hardBreak')));
    }
    expect(savedBody(document, state.doc)).toBe('## 标 题\n\n| a | b |\n| - | - |\n| 甲 乙 | 2 |');
  });

  it('swallows Shift+Enter in a cell or heading, and leaves it alone in a paragraph', () => {
    const { doc } = open('## 标题\n\n| a | b |\n| - | - |\n| 甲乙 | 2 |\n\n段落');
    const keys = blockExtensions().find((extension) => extension.name === 'singleLineText')!;
    const swallows = (needle: string) => {
      const state = EditorState.create({ doc });
      const selection = TextSelection.create(doc, inside(doc, needle));
      const editor = { state: state.apply(state.tr.setSelection(selection)) };
      return (keys.config as any).addKeyboardShortcuts.call({ editor })['Shift-Enter']();
    };
    expect([swallows('标题'), swallows('甲乙'), swallows('段落')]).toEqual([true, true, false]);
  });

  it('keeps a heading or cell with a line break in the source read only', () => {
    expect(open('第一行\\\n第二行\n===').document.opaque).toHaveLength(1);
  });
});

describe('lists', () => {
  it.each([
    ['- 甲\n\n  - 子一\n\n  - 子二\n\n- 乙', '乙', '- 甲\n\n  - 子一\n\n  - 子二\n\n- 乙X'],
    ['- 甲\n  - 子一\n\n  - 子二\n- 乙', '乙', '- 甲\n  - 子一\n\n  - 子二\n- 乙X'],
    ['- 甲\n\n  续段\n\n- 乙', '乙', '- 甲\n\n  续段\n\n- 乙X'],
    ['- 甲\n- 乙\n  - 子', '甲', '- 甲X\n- 乙\n  - 子'],
  ])('keeps tight and loose lists as they were: %j', (body, needle, expected) => {
    const { document, doc } = open(body);
    const end = inside(doc, needle, needle.length);
    expect(savedBody(document, edit(doc, (tr) => tr.insertText('X', end)))).toBe(expected);
  });
});

describe('emphasis next to Chinese punctuation', () => {
  it.each([
    ['注意：', '内容', '**注意**：内容'],
    ['（重要）', '事项', '**（重要**）事项'],
  ])('writes bold %j before %j without character references', (bold, rest, expected) => {
    const { document, doc } = open('开头');
    const schema = document.schema;
    const paragraph = schema.node('paragraph', null, [schema.text(bold, [schema.mark('bold')]), schema.text(rest)]);
    const next = edit(doc, (tr) => tr.replaceWith(0, doc.content.size, paragraph));
    expect(savedBody(document, next)).toBe(expected);
  });

  it('keeps punctuation bold where a link already separates it from the next word', () => {
    expect(editing('[**粗链。**](/x)后面', '后')).toBe('[**粗链。**](/x)后X面');
  });
});

describe('saving stays bounded', () => {
  const definitions = (count: number) =>
    Array.from({ length: count }, (_, index) => `[r${index}]: https://example.com/${index}`).join('\n\n');

  /* Each of these took from 7 to 80 seconds. The limit leaves room for a slow CI machine. */
  const bytes = 128 * 1024 - 64;
  const fill = (unit: string, size = bytes) => unit.repeat(Math.floor(size / unit.length));
  it.each([
    ['one very long bare URL', '^www.a'.repeat(21800)],
    ['many words that look like addresses', fill('xwww.a ')],
    ['a long link full of dots', `see https://a.com/${fill('a.', bytes - 32)} ok`],
    ['a long link full of punctuation', `see https://a.com/x?${fill('!?&;*', bytes - 32)} ok`],
    ['spaces inside a read-only component', `<Cards>\n${' '.repeat(64 * 1024)}x\n</Cards>`],
    ['blank lines inside a read-only component', `<Cards>\n\n${'\n'.repeat(64 * 1024)}x\n\n</Cards>`],
    ['brackets after one left open', `[ [] ${fill('xwww.a ')}`],
    ['one paragraph of reference brackets', fill('[a] xwww.a ')],
    ['one paragraph of emphasis delimiters', fill('a*b_c~ ')],
    ['one paragraph of escaped brackets', fill('\\[ \\] a ')],
    ['a paragraph continued by lines that look like list items', fill(`a\n2. ${'[] '.repeat(900)}\n`)],
    ['a paragraph with a line that looks like a table rule', `a\n-|-|-\n${fill(`${'[] '.repeat(900)}\n`)}`],
    ['a bracket left open past a code span', `[ \`]\` ${fill('xwww.a ')}`],
    ['paragraphs just under the delimiter limits', `${'\\[] '.repeat(990)}\n\n`.repeat(12)],
  ])('opens or refuses %s quickly', (_name, body) => {
    const started = performance.now();
    const result = openBlockDocument(page(body), 'mdx');
    if (result.ok) verifyBlockDocument(result.document, result.document.schema.nodeFromJSON(result.document.content));
    expect(performance.now() - started).toBeLessThan(8_000);
  });

  it('refuses a save that would write an over-long link or too many delimiters', () => {
    const { document, doc } = open('开头');
    for (const text of [`https://a.com/${'a.'.repeat(1100)}`, '* '.repeat(1100)]) {
      const next = edit(doc, (tr) => tr.insertText(text, inside(doc, '开头')));
      expect(verifyBlockDocument(document, next).ok).toBe(false);
    }
  });

  it('refuses pages with more definitions or formatting than it will parse', () => {
    for (const body of [`正文\n\n${definitions(101)}`, '**a** *b* `c` [d](/e) '.repeat(600)]) {
      const result = openBlockDocument(page(body), 'mdx');
      expect(result.ok ? '' : result.reason).toContain('请用源码模式编辑');
    }
  });

  it('opens a page whose blocks have to be checked one by one, with its references resolved', () => {
    const body = [
      'see https://a.com\\{x\\} now',
      ...Array.from({ length: 100 }, (_, index) => `段落 ${index} [链接][r${index}] ${'文'.repeat(100)}`),
      definitions(100),
    ].join('\n\n');
    const started = performance.now();
    const { document, doc } = open(body);
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(savedBody(document, type(doc, '段落 7'))).toContain('段X落 7 [链接][r7]');
  });
});

describe('addresses typed as plain text', () => {
  const typed = (text: string) => {
    const { document, doc } = open('占位');
    const next = edit(doc, (tr) => tr.insertText(text, 1, doc.content.size - 1));
    return savedBody(document, next);
  };

  it.each([
    ['详见https://a.com/x，然后登录', '详见[https://a.com/x](https://a.com/x)，然后登录'],
    ['详见 https://a.com/x。然后', '详见 [https://a.com/x](https://a.com/x)。然后'],
    ['（见https://a.com/x）即可', '（见[https://a.com/x](https://a.com/x)）即可'],
    ['打开 www.a.com，登录', '打开 [www.a.com](http://www.a.com)，登录'],
    [
      '词条 https://zh.wikipedia.org/wiki/中文，备用',
      '词条 [https://zh.wikipedia.org/wiki/中文](https://zh.wikipedia.org/wiki/中文)，备用',
    ],
  ])('keeps the link on the address: %j', (text, expected) => {
    expect(typed(text)).toBe(expected);
  });

  it('keeps a backslash that follows URL-like text', () => {
    const body = '文档站是www.example.com\\<version\\>';
    expect(editing(body, '文')).toBe('文X档站是www.example.com\\<version>');
  });
});

describe('pages that used to be refused', () => {
  it.each([
    ['- - -\n\n- 甲\n\n乙', '乙', '- - -\n\n- 甲\n\n乙X'],
    ['* * *\n\n* 甲\n\n乙', '乙', '* * *\n\n* 甲\n\n乙X'],
    ['&#x20;\n\n别的段', '别', '&#x20;\n\n别X的段'],
  ])('%j', (body, needle, expected) => {
    const { document, doc } = open(body);
    expect(savedBody(document, edit(doc, (tr) => tr.insertText('X', inside(doc, needle, 1))))).toBe(expected);
  });

  it.each([
    '- 甲\n  | a |\n  | - |\n  | 1 |\n- 乙',
    '- 甲\n  ***\n- 乙',
    '- 甲\n  ___\n  续\n- 乙',
  ])('keeps the spacing of a list item holding a table or a rule: %j', (body) => {
    expect(editing(body, '乙')).not.toContain('\n\n');
  });
});

describe('toolbar commands', () => {
  const state = (doc: ProseNode, selection: (doc: ProseNode) => NodeSelection | TextSelection) => {
    const initial = EditorState.create({ doc });
    return initial.apply(initial.tr.setSelection(selection(doc)));
  };
  const imageAt = (doc: ProseNode) => {
    let found = -1;
    doc.descendants((node, position) => {
      if (node.type.name === 'opaqueInline') found = position;
    });
    return found;
  };

  it('keeps an inline image selected after moving its block', () => {
    const { doc } = open('前一段\n\n文字 ![图](/a.png) 之后');
    const moved = moveBlockTransaction(state(doc, (node) => NodeSelection.create(node, imageAt(node))), -1)!;
    expect(moved.selection).toBeInstanceOf(NodeSelection);
    expect((moved.selection as NodeSelection).node.type.name).toBe('opaqueInline');
    expect(moved.doc.child(0).textContent).toContain('文字');
  });

  it('inserts an image after a code block instead of splitting it', () => {
    const { document, doc } = open('```js\nconst a = 1;\n```');
    const tr = insertImageTransaction(state(doc, (node) => TextSelection.create(node, inside(node, 'const', 3))), '![x](/x.png)');
    expect(savedBody(document, tr.doc)).toBe('```js\nconst a = 1;\n```\n\n![x](/x.png)');
  });
});

describe('leaving block editing', () => {
  const afterRemoving = (index: number): BlockCheck => {
    const { document, doc } = open('<Cards>\n  <Card title="甲" />\n</Cards>\n\n正文。');
    let position = 0;
    for (let i = 0; i < index; i += 1) position += doc.child(i).nodeSize;
    const next = edit(doc, (tr) => tr.delete(position, position + doc.child(index).nodeSize));
    return { ...verifyBlockDocument(document, next), removed: removedOpaque(document, next) };
  };

  it('asks before taking away a removal of read only content, and stays when declined', () => {
    const questions: string[] = [];
    const answer = (reply: boolean) => (question: string) => {
      questions.push(question);
      return reply;
    };

    expect(mayLeaveBlocks(afterRemoving(0), answer(false))).toBe(false);
    expect(mayLeaveBlocks(afterRemoving(0), answer(true))).toBe(true);
    expect(questions).toHaveLength(2);
    expect(questions[0]).toContain('有 1 处只读内容已删除或改动（如：<Cards>）');
  });

  it('asks nothing when no read only content is gone', () => {
    const ask = () => {
      throw new Error('asked');
    };
    expect(mayLeaveBlocks(afterRemoving(1), ask)).toBe(true);
  });

  it('asks about both a block that cannot be written and a removal', () => {
    const questions: string[] = [];
    const check: BlockCheck = { ok: false, reason: '第 1 个内容块无法原样写成 MDX', removed: ['<Cards />'] };
    expect(
      mayLeaveBlocks(check, (question) => {
        questions.push(question);
        return true;
      }),
    ).toBe(true);
    expect(questions).toHaveLength(2);
  });
});
