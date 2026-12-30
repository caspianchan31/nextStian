// @vitest-environment happy-dom
import { Editor } from '@tiptap/core';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BLOCK_TYPES,
  applyBlockType,
  deleteBlockTransaction,
  deleteLabel,
  insertableTypes,
} from '@/lib/editor/block-types';
import { openBlockDocument, removedOpaque, serializeBlockDocument, verifyBlockDocument } from '@/lib/editor/document';
import { cleanPastedHtml, markdownToContent, pasteMarkdown } from '@/lib/editor/paste';
import { blockExtensions } from '@/lib/editor/schema';
import { isSaveShortcut, normalizeLink } from '@/lib/editor/shortcuts';

const editors: Editor[] = [];
afterEach(() => editors.splice(0).forEach((editor) => editor.destroy()));

function mount(body: string) {
  const opened = openBlockDocument(body, 'mdx');
  if (!opened.ok) throw new Error(opened.reason);
  const element = document.body.appendChild(document.createElement('div'));
  const editor = new Editor({ element, extensions: blockExtensions(), content: opened.document.content });
  editors.push(editor);
  const save = () => {
    const result = verifyBlockDocument(opened.document, editor.state.doc);
    if (!result.ok) throw new Error(result.reason);
    return result.source;
  };
  return { editor, document: opened.document, save };
}

/** Puts the cursor after `needle`, or selects `needle`. */
function at(editor: Editor, needle: string, select = false): void {
  let found = -1;
  editor.state.doc.descendants((node, position) => {
    if (found < 0 && node.isText && node.text!.includes(needle)) found = position + node.text!.indexOf(needle);
  });
  if (found < 0) throw new Error(`no text ${needle}`);
  editor.commands.setTextSelection(select ? { from: found, to: found + needle.length } : found + needle.length);
}

const press = (editor: Editor, key: string) => editor.commands.keyboardShortcut(key);

describe('choosing a block type never removes text', () => {
  it.each(['table', 'rule', 'callout'])('keeps the selected text when adding a %s', (type) => {
    const { editor, save } = mount('前一段\n\n要保留的文字\n\n后一段');
    at(editor, '要保留', true);
    expect(applyBlockType(editor, type)).toBeNull();
    for (const text of ['前一段', '要保留的文字', '后一段']) expect(save()).toContain(text);
  });

  it.each(BLOCK_TYPES.map((item) => item.id))('keeps every block when all is selected and %s is chosen', (type) => {
    const { editor, save } = mount('## 标题\n\n第一段\n\n- 列表项\n\n末段');
    editor.commands.selectAll();
    applyBlockType(editor, type);
    for (const text of ['标题', '第一段', '列表项', '末段']) expect(save()).toContain(text);
  });

  it('uses an empty paragraph for a new table or rule instead of leaving it behind', () => {
    const { editor, save } = mount('前');
    at(editor, '前');
    editor.commands.splitBlock();
    applyBlockType(editor, 'rule');
    editor.commands.insertContent('后');
    expect(save()).toBe('前\n\n---\n\n后');
  });
});

describe('inside a callout', () => {
  const callout = '<Callout>\n  框内文字\n</Callout>';

  it.each(['bullet', 'ordered', 'task', 'quote', 'code', 'h2'])('converts to %s without leaving it', (type) => {
    const { editor, save } = mount(callout);
    at(editor, '框内');
    expect(applyBlockType(editor, type)).toBeNull();
    expect(editor.state.doc.child(0).type.name).toBe('callout');
    expect(editor.state.doc.child(0).textContent).toBe('框内文字');
    expect(save()).toMatch(/^<Callout>\n[\s\S]*框内文字[\s\S]*\n<\/Callout>$/);
  });

  it('turns a list inside it back into text there, and only plain text leaves it', () => {
    const { editor } = mount('<Callout>\n  - 框内文字\n</Callout>');
    at(editor, '框内');
    applyBlockType(editor, 'paragraph');
    expect(editor.state.doc.child(0).type.name).toBe('callout');
    applyBlockType(editor, 'paragraph');
    expect(editor.state.doc.child(0).type.name).toBe('paragraph');
  });

  it('refuses to convert a selection that would pull text out of a callout', () => {
    const { editor, save } = mount(`前一段\n\n${callout}`);
    editor.commands.selectAll();
    expect(applyBlockType(editor, 'bullet')).toContain('提示框');
    expect(save()).toBe(`前一段\n\n${callout}`);
  });
});

describe('table cells', () => {
  const table = '| a | b |\n| - | - |\n| 单元格 | 2 |';

  it('offer no block types, and say why the toolbar cannot change them', () => {
    const { editor, save } = mount(table);
    at(editor, '单元格');
    expect(insertableTypes(editor.state)).toEqual([]);
    for (const { id } of BLOCK_TYPES) expect(applyBlockType(editor, id)).toContain('单元格');
    expect(save()).toBe(table);
  });
});

describe('deleting at the cursor', () => {
  const remove = (editor: Editor) => editor.view.dispatch(deleteBlockTransaction(editor.state)!);

  it.each([
    ['- 甲\n- 乙\n- 丙', '乙', '删除列表项', '- 甲\n- 丙'],
    ['- [ ] 甲\n- [x] 乙', '甲', '删除列表项', '- [x] 乙'],
    ['| a |\n| - |\n| 甲 |\n| 乙 |', '甲', '删除表格行', '| a |\n| - |\n| 乙 |'],
    ['<Callout>\n  甲\n\n  乙\n</Callout>', '甲', '删除内容块', '<Callout>\n  乙\n</Callout>'],
    ['- 甲\n  - 子一\n  - 子二\n- 乙', '子一', '删除列表项', '- 甲\n  - 子二\n- 乙'],
    ['前\n\n- 独项\n\n后', '独项', '删除内容块', '前\n\n后'],
    ['前\n\n中\n\n后', '中', '删除内容块', '前\n\n后'],
  ])('removes only that part of %j', (body, needle, label, expected) => {
    const { editor, save } = mount(body);
    at(editor, needle);
    expect(deleteLabel(editor.state)).toBe(label);
    remove(editor);
    expect(save()).toBe(expected);
  });
});

describe('soft line breaks', () => {
  it('stay soft when the browser edits the text of the paragraph', async () => {
    const { editor, save } = mount('第一行\n第二行');
    const text = editor.view.dom.querySelector('p')!.firstChild!;
    text.textContent = '第一行\n第二行改';
    await new Promise((resolve) => setTimeout(resolve, 50));
    (editor.view as unknown as { domObserver: { flush(): void } }).domObserver.flush();
    expect(editor.state.doc.textContent).toBe('第一行\n第二行改');
    expect(save()).toBe('第一行\n第二行改');
  });

  it('become line breaks when code is turned into body text', () => {
    const { editor, save } = mount('```\nx\ny\n```');
    at(editor, 'x');
    applyBlockType(editor, 'paragraph');
    expect(save()).toBe('x\\\ny');
  });
});

describe('keys', () => {
  it('indents with Tab inside a code block and keeps the focus there', () => {
    const { editor } = mount('```js\nconst a = 1;\n```');
    editor.commands.setTextSelection(1);
    expect(press(editor, 'Tab')).toBe(true);
    expect(editor.state.doc.child(0).textContent).toMatch(/^ +const a = 1;$/);
    press(editor, 'Shift-Tab');
    expect(editor.state.doc.child(0).textContent).toBe('const a = 1;');
  });

  it.each([
    [{ key: 's', ctrlKey: true }, true],
    [{ key: 's', metaKey: true }, true],
    [{ key: 'S', ctrlKey: true, shiftKey: true }, false],
    [{ key: 's', ctrlKey: true, altKey: true }, false],
    [{ key: 's' }, false],
  ])('treats %j as save: %s', (event, saves) => {
    expect(isSaveShortcut({ ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...event })).toBe(saves);
  });
});

describe('links', () => {
  it.each([
    ['www.example.com', 'https://www.example.com'],
    ['example.com/a?b=1', 'https://example.com/a?b=1'],
    [' a@b.com ', 'mailto:a@b.com'],
    ['https://a.com', 'https://a.com'],
    ['/docs/a', '/docs/a'],
    ['#part', '#part'],
    ['./b.md', './b.md'],
    ['guide/setup', 'guide/setup'],
    ['README.md', 'README.md'],
  ])('reads the typed address %j as %j', (typed, expected) => {
    expect(normalizeLink(typed)).toBe(expected);
  });

  it.each([
    ['见 https://a.com/x，后面是中文。改', '见X [https://a.com/x](https://a.com/x)，后面是中文。改'],
    ['（见 https://a.com/x）改', '（见X [https://a.com/x](https://a.com/x)）改'],
    [
      '见 https://a.com/苹果（公司） 改',
      '见X [https://a.com/苹果（公司）](https://a.com/苹果（公司）) 改',
    ],
  ])('does not fix following Chinese into the bare address of %j', (body, expected) => {
    const { editor, save } = mount(body);
    at(editor, '见');
    editor.commands.insertContent('X');
    expect(save()).toBe(expected);
  });
});

describe('pasting', () => {
  const paste = (body: string, html: string) => {
    const mounted = mount(body);
    at(mounted.editor, body.slice(-1));
    mounted.editor.commands.splitBlock();
    mounted.editor.view.pasteHTML(cleanPastedHtml(html).html);
    return mounted;
  };

  it('keeps two paragraphs of a cell in one cell', () => {
    const { save } = paste('前', '<table><tr><th>a</th><th>b</th></tr><tr><td><p>一</p><p>二</p></td><td>三</td></tr></table>');
    expect(save()).toContain('| 一 二 | 三 |');
  });

  it('keeps a linked image and names one it cannot keep', () => {
    const cleaned = cleanPastedHtml('<p>图<img src="https://a.com/x.png" alt="甲"><img src="data:image/png;base64,AA" alt="乙"></p>');
    expect(cleaned.droppedImages).toBe(1);
    const { save } = paste('前', cleaned.html);
    expect(save()).toContain('图![甲](https://a.com/x.png)\\[图片：乙]');
  });

  it('does not turn the line wrapping of a web page into line breaks', () => {
    const { save } = paste('前', '<p>这一段在网页源码里\n换了行</p>');
    expect(save()).toContain('这一段在网页源码里 换了行');
  });

  it('reads Markdown pasted as plain text', () => {
    const content = markdownToContent('## 标题\n\n- 甲\n- 乙\n\n```js\nx\n```');
    expect(content?.map((node) => node.type)).toEqual(['heading', 'bulletList', 'codeBlock']);
    for (const plain of ['普通一句话', 'a - b', '## 标题\n\n<Cards />']) expect(markdownToContent(plain)).toBeNull();
  });
});

describe('images and removed content', () => {
  it('shows an image as a picture and keeps its source', () => {
    const { editor, save } = mount('文字 ![说明](/api/a.png "标题")');
    const image = editor.view.dom.querySelector('.ns-opaque-image img')!;
    expect(image.getAttribute('src')).toBe('/api/a.png');
    expect(image.getAttribute('alt')).toBe('说明');
    at(editor, '文字');
    editor.commands.insertContent('改');
    expect(save()).toBe('文字改 ![说明](/api/a.png "标题")');
  });

  it('counts removals from the saved page when the editor was opened on a draft without them', () => {
    const saved = mount('<Cards>\n  <Card title="甲" />\n</Cards>\n\n正文');
    const draft = mount('正文');
    expect(removedOpaque(draft.document, draft.editor.state.doc)).toEqual([]);
    expect(removedOpaque(saved.document, draft.editor.state.doc)).toHaveLength(1);
    expect(serializeBlockDocument(draft.document, draft.editor.state.doc)).toBe('正文');
  });
});

describe('Tab stays in the editor', () => {
  const key = (editor: Editor, name: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });
    editor.view.dom.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it.each([
    ['a paragraph', '正文', '正文'],
    ['a heading', '## 标题', '标题'],
    ['the first list item', '- 首项\n- 次项', '首项'],
    ['a quote', '> 引文', '引文'],
  ])('swallows Tab and Shift+Tab in %s', (_name, body, needle) => {
    const { editor, save } = mount(body);
    at(editor, needle);
    expect(key(editor, 'Tab')).toBe(true);
    if (needle !== '首项') expect(key(editor, 'Tab', { shiftKey: true })).toBe(true);
    expect(save()).toBe(body);
  });

  it('still indents a list item that has one above it', () => {
    const { editor, save } = mount('- 首项\n- 次项');
    at(editor, '次项');
    expect(key(editor, 'Tab')).toBe(true);
    expect(save()).toBe('- 首项\n  - 次项');
  });

  it('lets Tab leave right after Escape, and only then', () => {
    const { editor } = mount('正文');
    at(editor, '正文');
    key(editor, 'Escape');
    key(editor, 'Shift', { shiftKey: true });
    expect(key(editor, 'Tab', { shiftKey: true })).toBe(false);
    key(editor, 'Escape');
    key(editor, 'ArrowLeft');
    expect(key(editor, 'Tab')).toBe(true);
  });
});

describe('Enter beside a soft line break', () => {
  it.each([
    ['at the start of the second line', '乙'],
    ['at the end of the first line', '甲'],
  ])('leaves no empty line %s', (_name, side) => {
    const { editor, save } = mount('前甲\n乙后');
    if (side === '甲') at(editor, '前甲');
    else {
      at(editor, '乙后', true);
      editor.commands.setTextSelection(editor.state.selection.from);
    }
    press(editor, 'Enter');
    expect(save()).toBe('前甲\n\n乙后');
  });
});

describe('converting everything selected', () => {
  it('makes one code block of the lines, without an empty one', () => {
    const { editor, save } = mount('开头一段\n\n结尾一段');
    editor.commands.selectAll();
    expect(applyBlockType(editor, 'code')).toBeNull();
    expect(save()).toBe('```\n开头一段\n结尾一段\n```');
  });

  it.each(['code', 'bullet'])('leaves out the empty paragraph kept at the end for %s', (type) => {
    const { editor, save } = mount('- 甲\n- 乙');
    editor.commands.insertContentAt(editor.state.doc.content.size, { type: 'paragraph' });
    editor.commands.selectAll();
    expect(applyBlockType(editor, type)).toBeNull();
    expect(save()).not.toMatch(/- *(\n|$)|```\n```/);
  });
});

describe('pasting Markdown into a nested block', () => {
  const clipboard = (values: Record<string, string>) =>
    ({ types: Object.keys(values), getData: (type: string) => values[type] ?? '' }) as unknown as DataTransfer;
  const pasteAfter = (body: string, needle: string, values: Record<string, string>) => {
    const mounted = mount(body);
    at(mounted.editor, needle);
    mounted.editor.commands.splitBlock();
    const taken = pasteMarkdown(mounted.editor, mounted.editor.view, clipboard(values), mounted.document);
    return { ...mounted, taken };
  };

  it.each([
    ['a callout', '<Callout>\n  框内\n</Callout>', '框内', /<Callout>[\s\S]*## 小标题[\s\S]*- 项一[\s\S]*<\/Callout>/],
    ['a quote', '> 引文', '引文', /> ## 小标题[\s\S]*> - 项一/],
    ['a list item', '- 首项', '首项', /## 小标题[\s\S]*- 项一/],
  ])('keeps it as blocks inside %s', (_name, body, needle, expected) => {
    const { save, taken } = pasteAfter(body, needle, { 'text/plain': '## 小标题\n\n- 项一\n- 项二' });
    expect(taken).toBe(true);
    expect(save()).toMatch(expected);
    expect(save()).not.toContain('\\#');
  });

  it('keeps an image among the pasted text', () => {
    const { save, taken } = pasteAfter('前', '前', { 'text/plain': '## 图\n\n![示例](/a.png)' });
    expect(taken).toBe(true);
    expect(save()).toContain('## 图\n\n![示例](/a.png)');
  });

  it('reads a Markdown copy from VS Code as Markdown, not as a code block', () => {
    const { save, taken } = pasteAfter('前', '前', {
      'text/plain': '## 小标题\n\n- 项一',
      'text/html': '<div>## 小标题</div>',
      'vscode-editor-data': '{"mode":"markdown"}',
    });
    expect(taken).toBe(true);
    expect(save()).toBe('前\n\n## 小标题\n\n- 项一');
  });

  it('leaves code from VS Code and other HTML to the editor', () => {
    expect(pasteAfter('前', '前', { 'text/plain': '# a', 'vscode-editor-data': '{"mode":"python"}' }).taken).toBe(false);
    expect(pasteAfter('前', '前', { 'text/plain': '# a', 'text/html': '<h1>a</h1>' }).taken).toBe(false);
  });
});

describe('clicking a read only block', () => {
  it('selects it each time, so that delete removes that block', () => {
    const { editor } = mount('开头\n\n<Cards>\n  <Card title="甲" />\n</Cards>\n\n正文');
    const position = editor.state.doc.firstChild!.nodeSize;
    const node = editor.state.doc.nodeAt(position)!;
    /* happy-dom reads the page's selection back wrongly, so the transaction is checked unapplied. */
    const dispatch = vi.spyOn(editor.view, 'dispatch').mockImplementation(() => {});
    vi.spyOn(editor.view, 'hasFocus').mockReturnValue(true);
    for (let click = 0; click < 2; click += 1) {
      const handled = editor.view.someProp('handleClickOn', (handle) =>
        handle(editor.view, position, node, position, new MouseEvent('click'), true),
      );
      expect(handled).toBe(true);
    }
    expect(dispatch).toHaveBeenCalledTimes(2);
    const selected = editor.state.apply(dispatch.mock.calls[1][0]);
    expect(selected.selection).toBeInstanceOf(NodeSelection);
    expect(deleteLabel(selected)).toBe('删除内容块');
    expect(selected.apply(deleteBlockTransaction(selected)!).doc.textContent).toBe('开头正文');
  });
});

describe('opening a page that starts with a read only block', () => {
  it('puts the cursor in the text, so deleting does not start from that block', async () => {
    const { editor, save } = mount('<Cards>\n  <Card title="甲" />\n</Cards>\n\n- 正文');
    await vi.waitFor(() => expect(editor.state.selection).toBeInstanceOf(TextSelection));
    expect(save()).toBe('<Cards>\n  <Card title="甲" />\n</Cards>\n\n- 正文');
  });
});
