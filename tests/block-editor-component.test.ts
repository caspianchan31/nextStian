// @vitest-environment happy-dom
import type { Editor } from '@tiptap/core';
import type { Node as ProseNode } from '@tiptap/pm/model';
import { NodeSelection, Plugin, TextSelection } from '@tiptap/pm/state';
import { CellSelection } from '@tiptap/pm/tables';
import { createElement, useLayoutEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlockEditor, type BlockEditorHandle } from '@/components/block-editor';
import type { BlockFormat } from '@/lib/editor/document';
import { cleanPastedHtml } from '@/lib/editor/paste';

const broken = vi.hoisted(() => ({ on: false, refuse: null as null | ((doc: ProseNode) => boolean) }));
vi.mock('@/lib/editor/document', async (original) => {
  const real = await original<typeof import('@/lib/editor/document')>();
  return {
    ...real,
    serializeBlockDocument: (...args: Parameters<typeof real.serializeBlockDocument>) => {
      if (broken.on) throw new Error('写不出');
      return real.serializeBlockDocument(...args);
    },
    verifyBlockDocument: (...args: Parameters<typeof real.verifyBlockDocument>) =>
      broken.refuse?.(args[1]) ? { ok: false as const, reason: '存不了' } : real.verifyBlockDocument(...args),
  };
});

/* The block editor as the page mounts it, so that its own editor settings are what is tested. */
const roots: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  broken.on = false;
  broken.refuse = null;
  for (const { root, container } of roots.splice(0)) {
    root.unmount();
    container.remove();
  }
});

async function mount(value: string, format: BlockFormat = 'mdx') {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  roots.push({ root, container });
  const handleRef: { current: BlockEditorHandle | null } = { current: null };
  const changes: string[] = [];
  root.render(
    createElement(BlockEditor, {
      value,
      format,
      readOnly: false,
      onChange: (source: string) => changes.push(source),
      onExit: () => {},
      handleRef,
    }),
  );
  const editor = await vi.waitFor(() => {
    const found = (container.querySelector('.ns-prose') as unknown as { editor?: Editor } | null)?.editor;
    if (!found || !handleRef.current) throw new Error('not mounted');
    return found;
  });
  const save = () => {
    const result = handleRef.current!.check();
    if (!result.ok) throw new Error(result.reason);
    return result.source;
  };
  return { editor, save, changes, container, handleRef };
}

/** Puts the cursor after `needle`. */
function after(editor: Editor, needle: string): void {
  let found = -1;
  editor.state.doc.descendants((node, position) => {
    if (found < 0 && node.isText && node.text!.includes(needle)) found = position + node.text!.indexOf(needle);
  });
  if (found < 0) throw new Error(`no text ${needle}`);
  editor.commands.setTextSelection(found + needle.length);
}

/** Types one character at a time, the way input rules see it. */
function type(editor: Editor, text: string): void {
  const { view } = editor;
  for (const character of text) {
    const { from, to } = view.state.selection;
    /* As the browser dispatches typed text. */
    const insert = () => view.state.tr.insertText(character, from, to).setMeta('uiEvent', 'input');
    const handled = view.someProp('handleTextInput', (handle) => handle(view, from, to, character, insert));
    if (!handled) view.dispatch(insert());
  }
}

const newParagraph = (editor: Editor) => {
  editor.commands.setTextSelection(TextSelection.atEnd(editor.state.doc).from);
  editor.commands.splitBlock();
};

describe('pasting into a table cell', () => {
  const table = '| 参数 | 说明 | 默认 |\n| - | - | - |\n| timeout | 超时秒数 | 30 |';

  it.each([
    ['text ending in a line break', (editor: Editor) => editor.view.pasteText('_ms\n'), '| timeout_ms |'],
    ['two lines of text', (editor: Editor) => editor.view.pasteText('甲\n乙'), '| timeout甲 乙 |'],
    ['two paragraphs of a web page', (editor: Editor) => editor.view.pasteHTML('<p>甲</p><p>乙</p>'), '| timeout甲 乙 |'],
    ['a list', (editor: Editor) => editor.view.pasteHTML('<ul><li>一</li><li>二</li><li>三</li></ul>'), '| timeout一 二 三 |'],
    ['a heading and code', (editor: Editor) => editor.view.pasteHTML('<h2>题</h2><pre><code>a\nb</code></pre>'), '| timeout题 a b |'],
  ])('keeps %s in the one cell', async (_name, paste, expected) => {
    const { editor, save } = await mount(table);
    after(editor, 'timeout');
    paste(editor);
    const row = save().split('\n')[2];
    expect(row.replace(/&#x20;/g, ' ')).toContain(expected.slice(0, -2));
    expect(row).toMatch(/\| 超时秒数 \| 30 \|$/);
    expect(editor.state.doc.firstChild!.child(1).childCount).toBe(3);
  });

  it('keeps code copied from an editor in the one cell', async () => {
    const { editor, save } = await mount(table);
    after(editor, 'timeout');
    const data: Record<string, string> = { 'text/plain': 'a\nb', 'vscode-editor-data': '{"mode":"python"}' };
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { types: Object.keys(data), getData: (kind: string) => data[kind] ?? '', files: [], items: [] },
    });
    editor.view.dom.dispatchEvent(event);
    expect(save().split('\n')[2]).toBe('| timeouta b | 超时秒数 | 30 |');
  });

  it('keeps bold and links when it joins paragraphs', async () => {
    const { editor, save } = await mount(table);
    after(editor, 'timeout');
    editor.view.pasteHTML('<p><strong>甲</strong></p>\n<p><a href="https://a.com">乙</a></p>');
    expect(save().split('\n')[2]).toBe('| timeout**甲** [乙](https://a.com) | 超时秒数 | 30 |');
  });

  it('still pastes copied cells as cells', async () => {
    const { editor, save } = await mount(table);
    after(editor, 'timeout');
    editor.view.pasteHTML('<table><tr><td>甲</td><td>乙</td></tr></table>');
    expect(save().split('\n')[2]).toBe('| 甲 | 乙 | 30 |');
  });

  it('does not let a typed rule cut the table apart', async () => {
    const { editor, save } = await mount(table);
    after(editor, '超时秒数');
    type(editor, '---');
    expect(save().split('\n')[2]).toBe('| timeout | 超时秒数--- | 30 |');
  });
});

describe('a .md page', () => {
  it('offers no callout, in the list or by pasting one', async () => {
    const { editor, save, container } = await mount('正文', 'md');
    const options = [...container.querySelectorAll('select[aria-label="内容块类型"] option')].map((item) => item.textContent);
    expect(options).toContain('表格');
    expect(options).not.toContain('提示框');
    newParagraph(editor);
    editor.view.pasteHTML('<div data-callout data-title="注意"><p>框内</p></div>');
    expect(save()).toContain('框内');
    expect(save()).toContain('注意');
    expect(save()).not.toContain('<Callout');
  });
});

describe('pasting and typing leave the text as it is', () => {
  it.each([
    '调用 __init__ 方法',
    '匹配 *.ts 和 *.tsx 文件',
    '说明见 README.md 和 install.sh',
    '这是 _下划线_ 与 **星号** 与 ~~波浪~~ 与 `反引号`',
  ])('pastes %j as written', async (text) => {
    const { editor } = await mount('起点');
    newParagraph(editor);
    editor.view.pasteText(text);
    const pasted = editor.state.doc.lastChild!;
    expect(pasted.textContent).toBe(text);
    pasted.descendants((node) => expect(node.marks).toEqual([]));
  });

  it('does not take following Chinese into a pasted address', async () => {
    const { editor, save } = await mount('起点');
    newParagraph(editor);
    editor.view.pasteText('详见 https://a.com/x，然后登录');
    expect(save()).toContain('详见 [https://a.com/x](https://a.com/x)，然后登录');
  });

  it.each(['README.md', 'install.sh'])('does not turn selected text into a link when %s is pasted over it', async (name) => {
    const { editor, save } = await mount('看这里');
    editor.commands.selectAll();
    editor.view.pasteText(name);
    expect(save()).toBe(name);
  });

  it('still links selected text when an address is pasted over it', async () => {
    const { editor, save } = await mount('官网');
    editor.commands.selectAll();
    editor.view.pasteText('https://a.com/x');
    expect(save()).toBe('[官网](https://a.com/x)');
  });

  it.each(['调用 __init__ 方法', '匹配 *.ts 和 *.tsx 文件', '变量 _a_ 不变'])('types %j as written', async (text) => {
    const { editor } = await mount('起点');
    newParagraph(editor);
    type(editor, text);
    expect(editor.state.doc.lastChild!.textContent).toBe(text);
  });
});

describe('images in HTML copied from another editor', () => {
  it('are kept or named, never dropped', () => {
    const cleaned = cleanPastedHtml(
      '<p data-pm-slice="1 1 []">图<img src="https://a.com/x.png" alt="甲"><img src="blob:x" alt="乙"></p>',
    );
    expect(cleaned.droppedImages).toBe(1);
    expect(cleaned.html).toContain('data-opaque-inline');
    expect(cleaned.html).toContain('[图片：乙]');
  });
});

describe('the slash menu', () => {
  const menu = () => document.querySelector('.ns-slash');

  it('does not open when the cursor only moves to text that looks like a command', async () => {
    const { editor } = await mount('/list\n\n正文');
    after(editor, '正文');
    after(editor, '/list');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(menu()).toBeNull();
  });

  it('does not open when deleting leaves the cursor there', async () => {
    const { editor } = await mount('/listx\n\n正文');
    after(editor, '/listx');
    editor.view.dispatch(editor.state.tr.delete(editor.state.selection.from - 1, editor.state.selection.from));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(menu()).toBeNull();
  });

  it('opens when another plugin adds its own transaction to the typing', async () => {
    const { editor } = await mount('正文');
    newParagraph(editor);
    editor.registerPlugin(
      new Plugin({
        appendTransaction: (transactions, _before, state) =>
          transactions.some((transaction) => transaction.docChanged) ? state.tr.setMeta('appended', true) : null,
      }),
    );
    type(editor, '/');
    await vi.waitFor(() => expect(menu()).not.toBeNull());
  });

  it('does not come back after the cursor has left the typed command', async () => {
    const { editor } = await mount('正文');
    newParagraph(editor);
    type(editor, '/bg');
    await vi.waitFor(() => expect(menu()).not.toBeNull());
    after(editor, '正文');
    await vi.waitFor(() => expect(menu()).toBeNull());
    after(editor, '/bg');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(menu()).toBeNull();
  });

  it('opens when the command is typed, and stays while it is', async () => {
    const { editor } = await mount('正文');
    newParagraph(editor);
    type(editor, '/');
    await vi.waitFor(() => expect(menu()).not.toBeNull());
    type(editor, 'bg');
    await vi.waitFor(() => expect(menu()?.textContent).toBe('表格'));
  });
});

describe('a change that cannot be written as Markdown', () => {
  it('is refused with a message, so the editor never holds what the draft lacks', async () => {
    const { editor, save, changes } = await mount('正文');
    const error = vi.spyOn(toast, 'error');
    broken.on = true;
    after(editor, '正文');
    editor.commands.insertContent('改');
    expect(editor.state.doc.firstChild!.textContent).toBe('正文');
    expect(changes).toEqual([]);
    expect(error).toHaveBeenCalledWith('这一步改动无法写成 Markdown，已取消', expect.anything());
    broken.on = false;
  broken.refuse = null;
    editor.commands.insertContent('改');
    expect(save()).toBe('正文改');
    error.mockRestore();
  });
});

describe('what still converts while typing', () => {
  it.each([
    ['- 项', '- 项'],
    ['1. 项', '1. 项'],
    ['## 题', '## 题'],
    ['> 引', '> 引'],
    ['[ ] 办', '- [ ] 办'],
    ['**重点** 后', '**重点** 后'],
    ['~~删~~ 后', '~~删~~ 后'],
    ['`码` 后', '`码` 后'],
  ])('reads %j as the Markdown it is', async (typed, source) => {
    const { editor, save } = await mount('起点');
    newParagraph(editor);
    type(editor, typed);
    expect(save()).toBe(`起点\n\n${source}`);
  });
});

describe('other ways content reaches a single line', () => {
  it('turns a newline that reaches a heading into a space', async () => {
    const { editor, save } = await mount('## 题');
    after(editor, '题');
    editor.commands.insertContent({ type: 'text', text: '甲\n乙' });
    expect(save()).toBe('## 题甲 乙');
  });

  it('refuses to drop blocks into a cell', async () => {
    const { editor } = await mount('| a |\n| - |\n| 格 |\n\n甲\n\n乙');
    const slice = editor.state.doc.slice(editor.state.doc.firstChild!.nodeSize, editor.state.doc.content.size);
    after(editor, '格');
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos: editor.state.selection.from, inside: -1, affinity: 0 });
    const refused = editor.view.someProp('handleDrop', (handle) =>
      handle(editor.view, new MouseEvent('drop') as DragEvent, slice, true),
    );
    expect(refused).toBe(true);
  });
});

describe('pasting text that looks like a command', () => {
  it('opens no menu', async () => {
    const { editor } = await mount('正文');
    newParagraph(editor);
    editor.view.pasteText('/');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(document.querySelector('.ns-slash')).toBeNull();
  });
});

describe('pasting Markdown into an empty list item', () => {
  const paste = (editor: Editor, text: string, extra: Record<string, string> = {}) => {
    const data: Record<string, string> = { 'text/plain': text, ...extra };
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { types: Object.keys(data), getData: (kind: string) => data[kind] ?? '', files: [], items: [] },
    });
    editor.view.dom.dispatchEvent(event);
  };
  /** A new item at the end of the list holding `needle`, as Enter makes it. */
  const newItem = (editor: Editor, needle: string, type = 'listItem') => {
    after(editor, needle);
    editor.commands.splitListItem(type);
  };
  const vscode = { 'vscode-editor-data': '{"mode":"markdown"}', 'text/html': '<div>x</div>' };

  it.each([
    ['a list', '- 首项', '- 甲项\n- 乙项', '- 首项\n- 甲项\n- 乙项'],
    ['a list after a heading', '- 首项', '## 标题\n\n- 甲项', '- 首项\n\n## 标题\n\n- 甲项'],
    ['an ordered list', '1. 首项', '1. 甲项\n2. 乙项', '1. 首项\n2. 甲项\n3. 乙项'],
    ['another kind of list', '- 首项', '1. 甲项\n2. 乙项', '- 首项\n\n1. 甲项\n2. 乙项'],
    ['a list in a callout', '<Callout>\n  - 首项\n</Callout>', '- 甲项\n- 乙项', '<Callout>\n  - 首项\n  - 甲项\n  - 乙项\n</Callout>'],
  ])('reads %s', async (_name, body, text, expected) => {
    const { editor, save } = await mount(body);
    newItem(editor, '首项');
    paste(editor, text);
    expect(save()).toBe(expected);
  });

  it('reads a copy from VS Code', async () => {
    const { editor, save } = await mount('- 首项');
    newItem(editor, '首项');
    paste(editor, '- 甲项\n- 乙项', vscode);
    expect(save()).toBe('- 首项\n- 甲项\n- 乙项');
  });

  it.each([
    ['- [ ] 甲项\n- [x] 乙项', '- [ ] 首项\n- [ ] 甲项\n- [x] 乙项'],
    ['- 甲项\n- 乙项', '- [ ] 首项\n\n* 甲项\n* 乙项'],
  ])('leaves no empty checkbox behind for %j', async (text, expected) => {
    const { editor, save } = await mount('- [ ] 首项');
    newItem(editor, '首项', 'taskItem');
    paste(editor, text);
    expect(save()).toBe(expected);
  });

  it('keeps the items that follow', async () => {
    const { editor, save } = await mount('- 首项\n- 末项');
    newItem(editor, '首项');
    paste(editor, '- 甲项\n- 乙项');
    expect(save()).toBe('- 首项\n- 甲项\n- 乙项\n- 末项');
  });
});

describe('typing while a read only block is selected', () => {
  const body = '开头\n\n<Cards>\n  <Card title="甲" />\n</Cards>';
  const select = (editor: Editor) => {
    const position = editor.state.doc.firstChild!.nodeSize;
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, position)));
  };

  it.each([
    ['a letter', new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true })],
    ['an input method', new KeyboardEvent('keydown', { key: 'Process', keyCode: 229, bubbles: true, cancelable: true })],
    ['a paste', new Event('paste', { bubbles: true, cancelable: true })],
    ['input without a key, as an emoji picker sends', new InputEvent('beforeinput', { inputType: 'insertText', data: '中', bubbles: true, cancelable: true })],
  ])('goes into a new paragraph below it for %s', async (_name, event) => {
    const { editor } = await mount(body);
    vi.spyOn(editor.view, 'hasFocus').mockReturnValue(false);
    select(editor);
    editor.view.dom.dispatchEvent(event);
    expect(editor.state.selection).toBeInstanceOf(TextSelection);
    expect(editor.state.doc.child(1).type.name).toBe('opaqueBlock');
    expect(editor.state.selection.$from.before(1)).toBe(editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize);
  });

  it('still lets Delete remove it and shortcuts pass', async () => {
    const { editor } = await mount(body);
    select(editor);
    editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }));
    expect(editor.state.selection).toBeInstanceOf(NodeSelection);
    editor.view.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
    expect(editor.state.doc.childCount).toBeGreaterThan(0);
    expect(editor.state.doc.textContent).toBe('开头');
  });
});

const transfer = (values: Record<string, string>) => ({
  types: Object.keys(values),
  getData: (kind: string) => values[kind] ?? '',
  files: [],
  items: [],
});

function pasteEvent(editor: Editor, values: Record<string, string>): void {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: transfer(values) });
  editor.view.dom.dispatchEvent(event);
}

const table = '| 甲 | 乙 | 丙 |\n| - | - | - |\n| 1 | 2 | 3 |';

describe('where the browser builds its own empty clipboard, as Firefox does', () => {
  it.each([
    ['one line', 'x', '| 1x | 2 | 3 |'],
    ['several lines', 'x\ny\n', '| 1x y | 2 | 3 |'],
  ])('pastes %s of plain text into a cell', async (_name, text, row) => {
    const { editor, save } = await mount(table);
    vi.stubGlobal(
      'ClipboardEvent',
      class extends Event {
        clipboardData = transfer({});
      },
    );
    try {
      after(editor, '1');
      pasteEvent(editor, { 'text/plain': text });
      expect(save().split('\n')[2]).toBe(row);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('pasting more than one table into a cell', () => {
  const copied = '<table><tr><td>A</td><td>B</td></tr></table>';

  it.each([
    ['a table and an empty paragraph', `${copied}<p></p>`, 'A B'],
    ['a table and a rule', `${copied}<hr>`, 'A B'],
    ['two tables', `${copied}<table><tr><td>C</td></tr></table>`, 'A B C'],
  ])('keeps every word of %s', async (_name, html, words) => {
    const { editor, save } = await mount(table);
    after(editor, '1');
    editor.view.pasteHTML(html);
    expect(save().split('\n')[2].replace(/&#x20;/g, ' ').replace(/ +/g, ' ')).toBe(`| 1${words} | 2 | 3 |`);
  });

  it('still pastes one table as cells, with the line break some browsers add after it', async () => {
    const { editor, save } = await mount(table);
    after(editor, '1');
    editor.view.pasteHTML(`<meta charset="utf-8">${copied}<br class="Apple-interchange-newline">`);
    expect(save().split('\n')[2]).toBe('| A | B | 3 |');
  });
});

describe('dropping something from outside while the cursor is in a cell', () => {
  it('keeps the blocks when it lands in the text', async () => {
    const { editor, save } = await mount(`${table}\n\n正文`);
    after(editor, '正文');
    const target = editor.state.selection.from;
    after(editor, '1');
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos: target, inside: -1, affinity: 0 });
    const event = new MouseEvent('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', {
      value: transfer({ 'text/html': '<h2>标题</h2><ul><li>项</li></ul>' }),
    });
    editor.view.dom.dispatchEvent(event);
    /* The heading joins the paragraph it lands in; the list stays a list instead of becoming its text. */
    expect(save()).toContain('正文标题\n\n- 项');
    expect(save()).toContain('| 1 | 2 | 3 |');
  });
});

describe('a heading of several lines that was not touched', () => {
  it('stays as written when other text changes', async () => {
    const { editor, save } = await mount('甲\n乙\n---\n\n正文');
    after(editor, '正文');
    editor.commands.insertContent('改');
    expect(save()).toBe('甲\n乙\n---\n\n正文改');
    expect(editor.state.doc.firstChild!.textContent).toBe('甲\n乙');
  });
});

describe('pasting a heading into an empty item of a numbered list', () => {
  it('leaves the items after it their numbers', async () => {
    const { editor, save } = await mount('1. 首项\n2. 末项');
    after(editor, '首项');
    editor.commands.splitListItem('listItem');
    pasteEvent(editor, { 'text/plain': '## 标题' });
    expect(save()).toBe('1. 首项\n\n## 标题\n\n3. 末项');
  });
});

describe('the open command menu', () => {
  it('closes when the cursor goes to other text that looks like a command', async () => {
    const { editor, save } = await mount('/list\n\n正文');
    newParagraph(editor);
    type(editor, '/');
    await vi.waitFor(() => expect(document.querySelector('.ns-slash')).not.toBeNull());
    after(editor, '/list');
    await vi.waitFor(() => expect(document.querySelector('.ns-slash')).toBeNull());
    expect(save()).toContain('/list');
  });
});

describe('typing again before the page has taken in the last change', () => {
  it('keeps what was typed and the editor that has the focus', async () => {
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    roots.push({ root, container });
    const handleRef: { current: BlockEditorHandle | null } = { current: null };
    const current = () => (container.querySelector('.ns-prose') as unknown as { editor?: Editor } | null)?.editor;
    let typedAgain = false;

    /* The page around the editor. Its layout effect stands for a key that arrives right after the
       new value is on screen, before the editor's deferred effects have run. */
    function Page() {
      const [value, setValue] = useState('正文');
      useLayoutEffect(() => {
        if (value === '正文一' && !typedAgain) {
          typedAgain = true;
          current()!.commands.insertContent('二');
        }
      }, [value]);
      return createElement(BlockEditor, {
        value,
        format: 'mdx' as const,
        readOnly: false,
        onChange: setValue,
        onExit: () => {},
        handleRef,
      });
    }

    root.render(createElement(Page));
    const editor = await vi.waitFor(() => {
      if (!current() || !handleRef.current) throw new Error('not mounted');
      return current()!;
    });
    after(editor, '正文');
    editor.commands.insertContent('一');
    await vi.waitFor(() => expect(typedAgain).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(current()).toBe(editor);
    expect(editor.state.doc.textContent).toBe('正文一二');
  });
});

describe('a paste with an empty HTML entry, as Safari makes of plain text', () => {
  it('is read as the Markdown it is', async () => {
    const { editor, save } = await mount('- 首项');
    after(editor, '首项');
    editor.commands.splitListItem('listItem');
    pasteEvent(editor, { 'text/plain': '- 甲项\r\n- 乙项', 'text/uri-list': '', 'text/html': '' });
    expect(save()).toBe('- 首项\n- 甲项\n- 乙项');
  });
});

describe('pasting blocks that are not plain Markdown into an empty list item', () => {
  /* Where the empty item is: the body, the text of the item before it, and the kind of item. */
  const places = {
    'a bullet list': ['- 首项', '首项', 'listItem'],
    'a numbered list': ['1. 首项', '首项', 'listItem'],
    'a list in a callout': ['<Callout>\n  - 首项\n</Callout>', '首项', 'listItem'],
    'a list in a quote': ['> - 首项', '首项', 'listItem'],
    'a task list': ['- [ ] 首项', '首项', 'taskItem'],
  } as const;

  const code = { 'text/plain': 'const a = 1;\nconst b = 2;', 'text/html': '<div>x</div>', 'vscode-editor-data': '{"mode":"javascript"}' };

  /** What this editor puts on the clipboard when the whole first block of `body` is copied. */
  async function copied(body: string): Promise<Record<string, string>> {
    const { editor } = await mount(body);
    const slice = NodeSelection.create(editor.state.doc, 0).content();
    const { dom, text } = editor.view.serializeForClipboard(slice);
    return { 'text/plain': text, 'text/html': dom.innerHTML };
  }

  async function pasteIntoNewItem(place: keyof typeof places, values: Record<string, string>) {
    const [body, needle, type] = places[place];
    const mounted = await mount(body);
    after(mounted.editor, needle);
    mounted.editor.commands.splitListItem(type);
    pasteEvent(mounted.editor, values);
    return mounted.save();
  }

  it.each(Object.keys(places) as (keyof typeof places)[])('keeps code from another editor saveable in %s', async (place) => {
    const source = await pasteIntoNewItem(place, code);
    expect(source).toContain('```javascript');
    expect(source).toContain('const b = 2;');
    expect(source).not.toContain('&#x20;');
  });

  it.each([
    ['a web table', { 'text/plain': 'x', 'text/html': '<table><tr><th>甲</th></tr><tr><td>乙</td></tr></table>' }, '| 甲 |'],
    ['a web quote', { 'text/plain': 'x', 'text/html': '<blockquote><p>引文</p></blockquote>' }, '> 引文'],
    ['a web heading', { 'text/plain': 'x', 'text/html': '<h2>标题</h2>' }, '## 标题'],
    ['web code', { 'text/plain': 'x', 'text/html': '<pre><code>a\nb</code></pre>' }, '```\n'],
  ])('keeps %s saveable in a bullet list and a task list', async (_name, values, expected) => {
    for (const place of ['a bullet list', 'a task list'] as const) {
      const source = await pasteIntoNewItem(place, values);
      expect(source).toContain(expected);
      expect(source).not.toContain('&#x20;');
    }
  });

  it.each([
    ['code', '```js\nx\ny\n```', '```js'],
    ['a table', '| 甲 |\n| - |\n| 乙 |', '| 甲 |'],
    ['a quote', '> 引文', '> 引文'],
    ['a heading', '## 标题', '## 标题'],
  ])('keeps a whole block of %s copied here saveable', async (_name, body, expected) => {
    const values = await copied(body);
    for (const place of ['a bullet list', 'a task list'] as const) {
      const source = await pasteIntoNewItem(place, values);
      expect(source).toContain(expected);
      expect(source).not.toContain('&#x20;');
    }
  });

  it('keeps the items of a web list at one level in a task list', async () => {
    const source = await pasteIntoNewItem('a task list', {
      'text/plain': 'x',
      'text/html': '<ul><li>一</li><li>二</li><li>三</li></ul>',
    });
    expect(source).toBe('- [ ] 首项\n\n* 一\n* 二\n* 三');
  });

  it('puts words copied from inside a heading into the item', async () => {
    const { editor } = await mount('## 标题文字');
    after(editor, '标题');
    const at = editor.state.selection.from;
    const { dom, text } = editor.view.serializeForClipboard(editor.state.doc.slice(at - 2, at, true));
    const source = await pasteIntoNewItem('a bullet list', { 'text/plain': text, 'text/html': dom.innerHTML });
    expect(source).toBe('- 首项\n- 标题');
  });
});

/** What this editor puts on the clipboard for whatever `select` selects in `body`. */
async function copyFrom(body: string, select: (editor: Editor) => void): Promise<Record<string, string>> {
  const { editor } = await mount(body);
  select(editor);
  const { dom, text } = editor.view.serializeForClipboard(editor.state.selection.content());
  return { 'text/plain': text, 'text/html': dom.innerHTML };
}

/** Selects from the start of `first` to the end of `last`. */
function span(editor: Editor, first: string, last: string): void {
  after(editor, first);
  const from = editor.state.selection.from - first.length;
  after(editor, last);
  editor.commands.setTextSelection({ from, to: editor.state.selection.from });
}

async function pasteIntoItem(body: string, type: 'listItem' | 'taskItem', values: Record<string, string>) {
  const mounted = await mount(body);
  after(mounted.editor, '首项');
  mounted.editor.commands.splitListItem(type);
  pasteEvent(mounted.editor, values);
  return mounted.save();
}

describe('a few words copied from inside a block, pasted into an empty item', () => {
  it.each([
    ['a table cell', '| 甲 |\n| - |\n| 一些词语 |'],
    ['a quote', '> 一些词语'],
    ['a callout', '<Callout>\n  一些词语\n</Callout>'],
    ['a bullet item', '- 一些词语'],
    ['a heading', '## 一些词语'],
  ])('stay words when copied from %s', async (_name, body) => {
    const values = await copyFrom(body, (editor) => span(editor, '些词', '些词'));
    expect(await pasteIntoItem('- 首项', 'listItem', values)).toBe('- 首项\n- 些词');
    expect(await pasteIntoItem('- [ ] 首项', 'taskItem', values)).toBe('- [ ] 首项\n- [ ] 些词');
  });
});

describe('other copies of this editor pasted into an empty item', () => {
  it.each([
    ['the whole table', 0, 3, ['| 甲 | 乙 |', '| 丙 | 丁 |']],
    ['one row', 2, 3, ['| 丙 | 丁 |']],
    ['one column', 0, 2, ['| 甲 |', '| 丙 |']],
  ])('keeps the copied cells of %s saveable, as a table', async (_name, first, last, rows) => {
    const values = await copyFrom('| 甲 | 乙 |\n| - | - |\n| 丙 | 丁 |', (editor) => {
      const cells: number[] = [];
      editor.state.doc.descendants((node, position) => {
        if (/^table(?:Cell|Header)$/.test(node.type.name)) cells.push(position);
      });
      editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(editor.state.doc, cells[first], cells[last])));
    });
    for (const [body, type] of [['- 首项', 'listItem'], ['- [ ] 首项', 'taskItem']] as const) {
      const source = await pasteIntoItem(body, type, values);
      for (const row of rows) expect(source).toContain(row);
      expect(source).not.toContain('&#x20;');
    }
  });

  it.each([
    ['a quote', '> - 首项\n> - 末项'],
    ['a callout', '<Callout>\n  - 首项\n  - 末项\n</Callout>'],
  ])('keeps the words of a whole callout inside %s', async (_name, body) => {
    const values = await copyFrom('<Callout>\n  框内的话\n</Callout>', (editor) =>
      editor.commands.setNodeSelection(0),
    );
    const source = await pasteIntoItem(body, 'listItem', values);
    expect(source).toContain('框内的话');
    expect(source.replace(/&#x20;/g, '')).toMatch(body.startsWith('>') ? /^(>.*\n?)+$/ : /^<Callout>[\s\S]*<\/Callout>$/);
  });

  it.each([
    ['a quote', '> - 首项\n> - 末项', /^(>.*\n?)+$/],
    ['a callout', '<Callout>\n  - 首项\n  - 末项\n</Callout>', /^<Callout>[\s\S]*末项[\s\S]*<\/Callout>$/],
  ])('leaves the items after it in %s when a read only block does not fit there', async (_name, body, inside) => {
    const values = await copyFrom('<Cards>\n  <Card title="甲" />\n</Cards>', (editor) =>
      editor.commands.setNodeSelection(0),
    );
    const source = await pasteIntoItem(body, 'listItem', values);
    expect(source).toMatch(inside);
    expect(source).toContain('末项');
  });

  it('keeps items apart when copying from a sub item into the next one', async () => {
    const values = await copyFrom('- 甲\n  - 子项\n- 乙项', (editor) => span(editor, '子项', '乙项'));
    const source = await pasteIntoItem('- 首项', 'listItem', values);
    expect(source).toMatch(/[-*] 子项/);
    expect(source).toMatch(/[-*] 乙项/);
    expect(source).not.toMatch(/子项\n\n\s+乙项/);
  });
});

describe('a paste that would leave a page which cannot be saved', () => {
  const noTables = (doc: ProseNode) => doc.content.content.some((node) => node.type.name === 'table');

  it('pastes its words instead', async () => {
    const { editor, save } = await mount('起点');
    newParagraph(editor);
    broken.refuse = noTables;
    const told = vi.spyOn(toast, 'info');
    editor.view.pasteHTML('<table><tr><th>甲</th></tr><tr><td>乙</td></tr></table>');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(noTables(editor.state.doc)).toBe(false);
    expect(save().replace(/\n+/g, ' ')).toBe('起点 甲 乙');
    expect(told).toHaveBeenCalledWith('格式放不下，已只粘贴文字', expect.anything());
    told.mockRestore();
  });

  it('is cancelled with a message when its words cannot be saved either', async () => {
    const { editor } = await mount('起点');
    newParagraph(editor);
    const error = vi.spyOn(toast, 'error');
    broken.refuse = (doc) => doc.textContent.includes('甲');
    editor.view.pasteHTML('<p>甲</p>');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(editor.state.doc.textContent).toBe('起点');
    expect(error).toHaveBeenCalledWith('这里放不下粘贴的内容，已取消', expect.anything());
    error.mockRestore();
  });
});

describe('a table the editor repairs as it goes in', () => {
  const repaired = {
    'a caption': '<table><caption>表名</caption><tr><th>甲</th></tr><tr><td>乙</td></tr></table>',
    'a short row': '<table><tr><th>甲</th><th>丙</th></tr><tr><td>乙</td></tr></table>',
    'an empty row': '<table><tr><th>甲</th></tr><tr></tr><tr><td>乙</td></tr></table>',
  };
  const tables = (editor: Editor) => editor.state.doc.content.content.filter((node) => node.type.name === 'table').length;

  it.each(Object.entries(repaired))('is pasted as a table with %s, into an empty paragraph', async (_name, html) => {
    const { editor, save } = await mount('起点');
    newParagraph(editor);
    const told = vi.spyOn(toast, 'info');
    pasteEvent(editor, { 'text/plain': '甲\n乙', 'text/html': html });
    expect(tables(editor)).toBeGreaterThan(0);
    expect(save()).toContain('| 乙 |');
    expect(told).not.toHaveBeenCalled();
    told.mockRestore();
  });

  it('is pasted as a table from a selection running from a paragraph into it', async () => {
    const values = await copyFrom('段落文字\n\n| 甲 | 丙 |\n| - | - |\n| 乙 | 丁 |', (editor) => span(editor, '文字', '甲'));
    const { editor, save } = await mount('起点');
    newParagraph(editor);
    pasteEvent(editor, values);
    expect(tables(editor)).toBeGreaterThan(0);
    expect(save()).toContain('| 甲 |');
  });

  it.each(Object.entries(repaired))('is pasted as a table with %s, into an empty list item', async (_name, html) => {
    for (const [body, type] of [['- 首项', 'listItem'], ['- [ ] 首项', 'taskItem']] as const) {
      const source = await pasteIntoItem(body, type, { 'text/plain': '甲\n乙', 'text/html': html });
      expect(source).toContain('| 乙 |');
    }
  });
});

describe('a phone keyboard panning the view down the page', () => {
  it('tells the toolbar how far, and forgets it once the editor closes', async () => {
    const viewport = Object.assign(new EventTarget(), { offsetTop: 0 });
    vi.stubGlobal('visualViewport', viewport);
    try {
      const { container } = await mount('正文');
      const root = document.documentElement;
      await vi.waitFor(() => expect(root.style.getPropertyValue('--ns-viewport-top')).toBe('0px'));
      viewport.offsetTop = 312;
      viewport.dispatchEvent(new Event('scroll'));
      await vi.waitFor(() => expect(root.style.getPropertyValue('--ns-viewport-top')).toBe('312px'));
      roots.find((item) => item.container === container)!.root.unmount();
      roots.splice(roots.findIndex((item) => item.container === container), 1);
      container.remove();
      expect(root.style.getPropertyValue('--ns-viewport-top')).toBe('');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
