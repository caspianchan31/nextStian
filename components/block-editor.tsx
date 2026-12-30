'use client';

import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { Extension, type Editor as TiptapEditor } from '@tiptap/core';
import { DragHandle } from '@tiptap/extension-drag-handle-react';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { EditorContent, ReactRenderer, useEditor, useEditorState } from '@tiptap/react';
import { Suggestion, type SuggestionOptions, type SuggestionProps } from '@tiptap/suggestion';
import {
  ArrowDown,
  ArrowUp,
  Bold,
  Code,
  GripVertical,
  Italic,
  Link2,
  Redo2,
  Strikethrough,
  Trash2,
  Undo2,
} from 'lucide-react';
import { canonicalDocument } from '@/lib/editor/canonical';
import {
  openBlockDocument,
  removedOpaque,
  serializeBlockDocument,
  verifyBlockDocument,
  type BlockDocument,
  type BlockFormat,
} from '@/lib/editor/document';
import { blockExtensions } from '@/lib/editor/schema';
import { isSafeUrl } from '@/lib/docs/validate';

export interface BlockEditorHandle {
  /** The verified MDX, or why it cannot be written; `removed` lists read only content that is gone. */
  check: () => { ok: true; source: string; removed: string[] } | { ok: false; reason: string };
  insertImage: (markdown: string) => void;
}

interface BlockEditorProps {
  value: string;
  format: BlockFormat;
  readOnly: boolean;
  onChange: (source: string) => void;
  onExit: () => void;
  handleRef: MutableRefObject<BlockEditorHandle | null>;
}

interface SlashItem {
  id: string;
  label: string;
  keywords: string;
  run: (editor: TiptapEditor) => void;
}

const chain = (editor: TiptapEditor) => editor.chain().focus();

const BLOCK_TYPES: SlashItem[] = [
  { id: 'paragraph', label: '正文', keywords: 'text zhengwen', run: (e) => chain(e).clearNodes().run() },
  { id: 'h1', label: '标题 1', keywords: 'h1 heading biaoti', run: (e) => chain(e).clearNodes().setHeading({ level: 1 }).run() },
  { id: 'h2', label: '标题 2', keywords: 'h2 heading biaoti', run: (e) => chain(e).clearNodes().setHeading({ level: 2 }).run() },
  { id: 'h3', label: '标题 3', keywords: 'h3 heading biaoti', run: (e) => chain(e).clearNodes().setHeading({ level: 3 }).run() },
  { id: 'bullet', label: '无序列表', keywords: 'ul list liebiao', run: (e) => chain(e).clearNodes().toggleBulletList().run() },
  { id: 'ordered', label: '有序列表', keywords: 'ol list liebiao', run: (e) => chain(e).clearNodes().toggleOrderedList().run() },
  { id: 'task', label: '任务列表', keywords: 'todo task renwu', run: (e) => chain(e).clearNodes().toggleTaskList().run() },
  { id: 'quote', label: '引用', keywords: 'quote yinyong', run: (e) => chain(e).clearNodes().setBlockquote().run() },
  { id: 'code', label: '代码块', keywords: 'code daima', run: (e) => chain(e).clearNodes().setCodeBlock().run() },
  {
    id: 'callout',
    label: '提示框',
    keywords: 'callout tishi',
    run: (e) => chain(e).clearNodes().insertContent({ type: 'callout', content: [{ type: 'paragraph' }] }).run(),
  },
  {
    id: 'table',
    label: '表格',
    keywords: 'table biaoge',
    run: (e) => chain(e).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  },
  { id: 'rule', label: '分割线', keywords: 'hr divider fenge', run: (e) => chain(e).setHorizontalRule().run() },
];

/** Inside a callout, a list or a table only the blocks Markdown can nest there are offered. */
function insertableTypes(editor: TiptapEditor): SlashItem[] {
  const { $from } = editor.state.selection;
  if ($from.depth <= 1) return BLOCK_TYPES;
  return BLOCK_TYPES.filter((item) => item.id !== 'callout' && item.id !== 'table');
}

/**
 * A slash, or the `、` a Chinese input method types on the same key, alone in a paragraph. A
 * paragraph that also holds an image or other atom does not match, so choosing never deletes it.
 */
const matchSlash: NonNullable<SuggestionOptions['findSuggestionMatch']> = ({ $position }) => {
  const { parent, parentOffset } = $position;
  if (parent.type.name !== 'paragraph') return null;
  if (parentOffset !== parent.content.size || parent.textContent.length !== parent.content.size) return null;
  const match = /^[/、]([^\s/、]{0,12})$/.exec(parent.textContent);
  return match ? { range: { from: $position.start(), to: $position.pos }, query: match[1], text: match[0] } : null;
};

interface SlashMenuHandle {
  onKeyDown: (event: KeyboardEvent) => boolean;
}

const SlashMenu = forwardRef<SlashMenuHandle, Pick<SuggestionProps<SlashItem>, 'items' | 'command'>>(function SlashMenu(
  { items, command },
  ref,
) {
  const [highlight, setHighlight] = useState(0);
  useEffect(() => setHighlight(0), [items]);
  useImperativeHandle(ref, () => ({
    onKeyDown: (event) => {
      /* While an input method is composing, these keys belong to it. */
      if (event.isComposing || event.keyCode === 229 || !items.length) return false;
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setHighlight((current) => (current + step + items.length) % items.length);
        return true;
      }
      if (event.key !== 'Enter') return false;
      command(items[highlight] ?? items[0]);
      return true;
    },
  }));

  if (!items.length) return null;
  return (
    <div className="ns-slash lg-float" role="listbox" aria-label="插入内容块">
      {items.map((item, index) => (
        <button
          key={item.id}
          type="button"
          role="option"
          aria-selected={index === highlight}
          ref={index === highlight ? (element) => element?.scrollIntoView({ block: 'nearest' }) : undefined}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => command(item)}
        >
          {item.label}
        </button>
      ))}
    </div>
  );
});

const SlashCommands = Extension.create({
  name: 'slashCommands',
  addProseMirrorPlugins() {
    return [
      Suggestion<SlashItem, SlashItem>({
        editor: this.editor,
        findSuggestionMatch: matchSlash,
        items: ({ editor, query }) => {
          const text = query.toLowerCase();
          return insertableTypes(editor).filter(
            (item) => item.label.replace(/\s/g, '').includes(text) || item.keywords.includes(text),
          );
        },
        command: ({ editor, range, props }) => {
          editor.chain().focus().deleteRange(range).run();
          props.run(editor);
        },
        render: () => {
          let menu: ReactRenderer<SlashMenuHandle> | undefined;
          let unmount: (() => void) | undefined;
          return {
            onStart: (props) => {
              menu = new ReactRenderer(SlashMenu, {
                editor: props.editor,
                props: { ...props },
                className: 'ns-slash-layer',
              });
              unmount = props.mount(menu.element as HTMLElement);
            },
            onUpdate: (props) => menu?.updateProps({ ...props }),
            onKeyDown: ({ event }) => menu?.ref?.onKeyDown(event) ?? false,
            onExit: () => {
              unmount?.();
              menu?.destroy();
              menu = undefined;
            },
          };
        },
      }),
    ];
  },
});

function moveBlock(editor: TiptapEditor, step: -1 | 1) {
  const { state, view } = editor;
  const { selection } = state;
  const index = selection.$from.index(0);
  const target = index + step;
  if (index >= state.doc.childCount || target < 0 || target >= state.doc.childCount) return;
  let position = 0;
  for (let i = 0; i < index; i += 1) position += state.doc.child(i).nodeSize;
  const node = state.doc.child(index);
  const offset = selection.from - position;
  const next = step < 0 ? position - state.doc.child(target).nodeSize : position + state.doc.child(target).nodeSize;
  const tr = state.tr.delete(position, position + node.nodeSize).insert(next, node);
  tr.setSelection(
    selection instanceof NodeSelection ? NodeSelection.create(tr.doc, next) : TextSelection.near(tr.doc.resolve(next + offset)),
  );
  view.dispatch(tr.scrollIntoView());
  view.focus();
}

function deleteBlock(editor: TiptapEditor) {
  const { state, view } = editor;
  const index = state.selection.$from.index(0);
  if (index >= state.doc.childCount) return;
  let position = 0;
  for (let i = 0; i < index; i += 1) position += state.doc.child(i).nodeSize;
  const end = position + state.doc.child(index).nodeSize;
  view.dispatch(state.tr.delete(position, end).scrollIntoView());
  view.focus();
}

function setLink(editor: TiptapEditor) {
  const current = String(editor.getAttributes('link').href ?? '');
  const href = window.prompt('链接地址（留空则移除链接）', current);
  if (href === null) return;
  const url = href.trim();
  if (!url) {
    chain(editor).extendMarkRange('link').unsetLink().run();
    return;
  }
  if (!isSafeUrl(url)) {
    window.alert('只支持 http、https、mailto 链接和站内路径。');
    return;
  }
  if (editor.state.selection.empty && !editor.isActive('link')) {
    chain(editor)
      .insertContent({ type: 'text', text: url, marks: [{ type: 'link', attrs: { href: url } }] })
      .run();
    return;
  }
  chain(editor).extendMarkRange('link').setLink({ href: url }).run();
}

function ToolButton({
  label,
  active,
  disabled,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="ns-tool"
      aria-label={label}
      title={label}
      aria-pressed={active}
      disabled={disabled}
      /* Keeps the text selection while the button is pressed. */
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function Toolbar({ editor }: { editor: TiptapEditor }) {
  const state = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      bold: current.isActive('bold'),
      italic: current.isActive('italic'),
      strike: current.isActive('strike'),
      code: current.isActive('code'),
      link: current.isActive('link'),
      table: current.isActive('table'),
      codeBlock: current.isActive('codeBlock'),
      callout: current.isActive('callout'),
      language: String(current.getAttributes('codeBlock').language ?? ''),
      calloutTitle: String(current.getAttributes('callout').title ?? ''),
      calloutType: String(current.getAttributes('callout').type ?? ''),
      canUndo: current.can().undo(),
      canRedo: current.can().redo(),
      blockType:
        ['taskList', 'bulletList', 'orderedList', 'callout', 'blockquote', 'codeBlock', 'table'].find((name) =>
          current.isActive(name),
        ) ?? (current.isActive('heading') ? `h${current.getAttributes('heading').level}` : 'paragraph'),
    }),
  });
  const selectValue =
    { taskList: 'task', bulletList: 'bullet', orderedList: 'ordered', blockquote: 'quote', codeBlock: 'code' }[
      state.blockType as string
    ] ?? state.blockType;
  const known = BLOCK_TYPES.some((item) => item.id === selectValue);

  return (
    <div className="ns-toolbar" role="toolbar" aria-label="块编辑工具栏">
      <div className="ns-toolbar-row">
        <select
          aria-label="内容块类型"
          className="lg-input ns-tool-select"
          value={known ? selectValue : ''}
          onChange={(event) => BLOCK_TYPES.find((item) => item.id === event.target.value)?.run(editor)}
        >
          {!known && <option value="">当前内容块</option>}
          {BLOCK_TYPES.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
        </select>
        <ToolButton label="加粗" active={state.bold} onClick={() => chain(editor).toggleBold().run()}>
          <Bold className="h-4 w-4" />
        </ToolButton>
        <ToolButton label="斜体" active={state.italic} onClick={() => chain(editor).toggleItalic().run()}>
          <Italic className="h-4 w-4" />
        </ToolButton>
        <ToolButton label="删除线" active={state.strike} onClick={() => chain(editor).toggleStrike().run()}>
          <Strikethrough className="h-4 w-4" />
        </ToolButton>
        <ToolButton label="行内代码" active={state.code} onClick={() => chain(editor).toggleCode().run()}>
          <Code className="h-4 w-4" />
        </ToolButton>
        <ToolButton label="链接" active={state.link} onClick={() => setLink(editor)}>
          <Link2 className="h-4 w-4" />
        </ToolButton>
        <ToolButton label="上移内容块" onClick={() => moveBlock(editor, -1)}>
          <ArrowUp className="h-4 w-4" />
        </ToolButton>
        <ToolButton label="下移内容块" onClick={() => moveBlock(editor, 1)}>
          <ArrowDown className="h-4 w-4" />
        </ToolButton>
        <ToolButton label="删除内容块" onClick={() => deleteBlock(editor)}>
          <Trash2 className="h-4 w-4" />
        </ToolButton>
        <ToolButton label="撤销" disabled={!state.canUndo} onClick={() => chain(editor).undo().run()}>
          <Undo2 className="h-4 w-4" />
        </ToolButton>
        <ToolButton label="重做" disabled={!state.canRedo} onClick={() => chain(editor).redo().run()}>
          <Redo2 className="h-4 w-4" />
        </ToolButton>
      </div>
      {state.table && (
        <div className="ns-toolbar-row">
          <button type="button" className="lg-btn lg-btn-sm" onClick={() => chain(editor).addRowAfter().run()}>
            加行
          </button>
          <button type="button" className="lg-btn lg-btn-sm" onClick={() => chain(editor).addColumnAfter().run()}>
            加列
          </button>
          <button type="button" className="lg-btn lg-btn-sm" onClick={() => chain(editor).deleteRow().run()}>
            删行
          </button>
          <button type="button" className="lg-btn lg-btn-sm" onClick={() => chain(editor).deleteColumn().run()}>
            删列
          </button>
        </div>
      )}
      {state.codeBlock && (
        <div className="ns-toolbar-row">
          <label className="ns-tool-field">
            代码语言
            <input
              className="lg-input"
              value={state.language}
              placeholder="ts、bash、mermaid…"
              onChange={(event) =>
                editor.commands.updateAttributes('codeBlock', { language: event.target.value.replace(/[\s`]/g, '') || null })
              }
            />
          </label>
        </div>
      )}
      {state.callout && (
        <div className="ns-toolbar-row">
          <label className="ns-tool-field">
            提示框标题
            <input
              className="lg-input"
              value={state.calloutTitle}
              onChange={(event) => editor.commands.updateAttributes('callout', { title: event.target.value || null })}
            />
          </label>
          <select
            aria-label="提示框样式"
            className="lg-input ns-tool-select"
            value={state.calloutType}
            onChange={(event) => editor.commands.updateAttributes('callout', { type: event.target.value || null })}
          >
            <option value="">默认</option>
            <option value="info">info</option>
            <option value="warn">warn</option>
            <option value="error">error</option>
            {!['', 'info', 'warn', 'error'].includes(state.calloutType) && (
              <option value={state.calloutType}>{state.calloutType}</option>
            )}
          </select>
        </div>
      )}
    </div>
  );
}

function BlockSurface({
  initial,
  readOnly,
  onChange,
  baseRef,
  editorRef,
  handleRef,
}: {
  initial: BlockDocument;
  readOnly: boolean;
  onChange: (source: string) => void;
  baseRef: MutableRefObject<BlockDocument>;
  editorRef: MutableRefObject<TiptapEditor | null>;
  handleRef: MutableRefObject<BlockEditorHandle | null>;
}) {
  const extensions = useMemo(() => [...blockExtensions(), SlashCommands], []);

  const editor = useEditor({
    extensions,
    content: initial.content,
    editable: !readOnly,
    immediatelyRender: false,
    editorProps: {
      attributes: { class: 'ns-prose', 'aria-label': '块编辑正文', spellcheck: 'false' },
    },
    onUpdate: ({ editor: current }) => {
      onChange(serializeBlockDocument(baseRef.current, current.state.doc));
    },
  });

  useEffect(() => {
    editorRef.current = editor;
    /* Only a page that opened has a handle, so a refused page still saves as plain source. */
    handleRef.current = editor && {
      check: () => {
        const result = verifyBlockDocument(baseRef.current, editor.state.doc);
        return result.ok ? { ...result, removed: removedOpaque(baseRef.current, editor.state.doc) } : result;
      },
      insertImage: (markdown) => {
        editor.chain().focus().insertContent({ type: 'opaqueInline', attrs: { raw: markdown, label: '图片' } }).run();
      },
    };
    return () => {
      editorRef.current = null;
      handleRef.current = null;
    };
  }, [baseRef, editor, editorRef, handleRef]);

  useEffect(() => {
    editor?.setEditable(!readOnly, false);
  }, [editor, readOnly]);

  if (!editor) return <div className="ns-blocks-loading">正在载入块编辑…</div>;

  return (
    <>
      {!readOnly && <Toolbar editor={editor} />}
      <div className="ns-blocks-body">
        {/* The plugin hides the handle while the editor is read only. */}
        <DragHandle editor={editor} className="ns-drag-handle">
          <GripVertical className="h-4 w-4" aria-label="拖动内容块" />
        </DragHandle>
        <EditorContent editor={editor} />
      </div>
    </>
  );
}

/**
 * A block view over the page's MDX. The MDX string stays the only copy of the page: this reads it,
 * writes changed blocks back into it, and refuses pages it cannot reproduce exactly.
 */
export function BlockEditor({ value, format, readOnly, onChange, onExit, handleRef }: BlockEditorProps) {
  const [session, setSession] = useState(() => ({ id: 0, opened: openBlockDocument(value, format) }));
  const emitted = useRef(value);
  const editorRef = useRef<TiptapEditor | null>(null);
  const baseRef = useRef<BlockDocument>(null as unknown as BlockDocument);
  const opened = session.opened;
  if (opened.ok && !baseRef.current) baseRef.current = opened.document;

  /* The page can change from outside: a restored draft, a rollback, or the server's copy after a save. */
  useEffect(() => {
    if (value === emitted.current) return;
    emitted.current = value;
    const next = openBlockDocument(value, format);
    const editor = editorRef.current;
    const unchanged =
      next.ok &&
      editor &&
      JSON.stringify(canonicalDocument(next.document.content)) === JSON.stringify(canonicalDocument(editor.getJSON()));
    if (next.ok) baseRef.current = next.document;
    if (!unchanged) setSession((current) => ({ id: current.id + 1, opened: next }));
  }, [format, value]);

  if (!opened.ok) {
    return (
      <div className="flex flex-col items-start gap-3 p-5">
        <p role="alert" className="text-[13px] font-semibold text-[var(--lg-text)]">
          这个页面不能用块编辑打开
        </p>
        <p className="text-[12.5px] text-[var(--lg-text-2)]">{opened.reason}</p>
        <p className="text-[12.5px] text-[var(--lg-text-2)]">页面内容没有改动，请用源码模式编辑。</p>
        <button type="button" className="lg-btn lg-btn-sm" onClick={onExit}>
          切换到源码
        </button>
      </div>
    );
  }

  return (
    <div className="ns-blocks">
      {opened.document.opaque.length > 0 && (
        <p className="ns-blocks-note">
          有 {opened.document.opaque.length} 个内容块只读（{[...new Set(opened.document.opaque)].join('、')}
          ），保存时原样保留。
        </p>
      )}
      <BlockSurface
        key={session.id}
        initial={opened.document}
        readOnly={readOnly}
        onChange={(source) => {
          if (source === emitted.current) return;
          emitted.current = source;
          onChange(source);
        }}
        baseRef={baseRef}
        editorRef={editorRef}
        handleRef={handleRef}
      />
    </div>
  );
}
