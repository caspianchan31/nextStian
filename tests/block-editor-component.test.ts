// @vitest-environment happy-dom
import type { Editor } from '@tiptap/core';
import { NodeSelection, Plugin, TextSelection } from '@tiptap/pm/state';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlockEditor, type BlockEditorHandle } from '@/components/block-editor';
import type { BlockFormat } from '@/lib/editor/document';
import { cleanPastedHtml } from '@/lib/editor/paste';

const broken = vi.hoisted(() => ({ on: false }));
vi.mock('@/lib/editor/document', async (original) => {
  const real = await original<typeof import('@/lib/editor/document')>();
  return {
    ...real,
    serializeBlockDocument: (...args: Parameters<typeof real.serializeBlockDocument>) => {
      if (broken.on) throw new Error('写不出');
      return real.serializeBlockDocument(...args);
    },
  };
});

/* The block editor as the page mounts it, so that its own editor settings are what is tested. */
const roots: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  broken.on = false;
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
