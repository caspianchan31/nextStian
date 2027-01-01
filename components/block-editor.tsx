'use client';

import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import { Extension, type Editor as TiptapEditor, type Extensions } from '@tiptap/core';
import { DragHandle } from '@tiptap/extension-drag-handle-react';
import { PluginKey, type Transaction } from '@tiptap/pm/state';
import { EditorContent, ReactRenderer, useEditor, useEditorState } from '@tiptap/react';
import { Suggestion, type SuggestionOptions, type SuggestionProps } from '@tiptap/suggestion';
import { useTheme } from 'fumadocs-ui/provider/base';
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
import { toast } from 'sonner';
import {
  applyBlockType,
  deleteBlockTransaction,
  deleteLabel,
  insertableTypes,
  offeredTypes,
  type BlockType,
} from '@/lib/editor/block-types';
import { canonicalDocument } from '@/lib/editor/canonical';
import { insertImageTransaction, moveBlockTransaction } from '@/lib/editor/commands';
import type { BlockCheck } from '@/lib/editor/leave';
import {
  openBlockDocument,
  removedOpaque,
  serializeBlockDocument,
  verifyBlockDocument,
  type BlockDocument,
  type BlockFormat,
} from '@/lib/editor/document';
import { keepSerializable, typedSlash } from '@/lib/editor/guard';
import { pasteProps } from '@/lib/editor/paste';
import { BLOCK_EDITOR_RULES, blockExtensions } from '@/lib/editor/schema';
import { normalizeLink } from '@/lib/editor/shortcuts';
import { imageUploadExtensions, type ImageUpload } from '@/lib/editor/upload';
import { refuseImage, uploadNotices } from '@/lib/client/image-upload';
import { isSafeUrl } from '@/lib/docs/validate';
import type { RoomSession } from './realtime-room';

type SharedKit = typeof import('@/lib/editor/shared');

export interface BlockEditorHandle {
  /** The verified MDX, or why it cannot be written; `removed` lists saved read only content that is gone. */
  check: () => BlockCheck;
  insertImage: (markdown: string) => void;
}

interface BlockEditorProps {
  value: string;
  /** The page as the server has it. `value` may be a draft that already lacks some of it. */
  saved?: string;
  format: BlockFormat;
  readOnly: boolean;
  onChange: (source: string) => void;
  onExit: () => void;
  handleRef: MutableRefObject<BlockEditorHandle | null>;
  /** Uploads a pasted or dropped image. Without it, images are not uploaded from the editor. */
  uploadImage?: ImageUpload;
  /**
   * A realtime room the page is edited in. The room holds the content: `value` is only read when
   * the editor opens, and `saved` moves the base the content is written back against.
   */
  shared?: RoomSession;
  /** Shown above the toolbar, such as who else is editing. */
  header?: ReactNode;
}

const chain = (editor: TiptapEditor) => editor.chain().focus();

function chooseBlockType(editor: TiptapEditor, id: string) {
  const refused = applyBlockType(editor, id);
  if (refused) toast.info(refused);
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

const SlashMenu = forwardRef<SlashMenuHandle, Pick<SuggestionProps<BlockType>, 'items' | 'command'>>(function SlashMenu(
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

const slashKey = new PluginKey('slashCommands');

const SlashCommands = Extension.create({
  name: 'slashCommands',
  addProseMirrorPlugins() {
    return [
      Suggestion<BlockType, BlockType>({
        editor: this.editor,
        pluginKey: slashKey,
        findSuggestionMatch: matchSlash,
        /*
         * `editor.state` is still the one before this change, so it holds the open menu. An open menu
         * stays with the command it opened for, and does not follow the cursor to other text.
         */
        shouldShow: ({ editor, range, transaction }) => {
          const open = slashKey.getState(editor.state);
          return open?.active ? range.from === transaction.mapping.map(open.range.from) : typedSlash(transaction);
        },
        items: ({ editor, query }) => {
          const text = query.toLowerCase();
          return insertableTypes(editor.state).filter(
            (item) => item.label.replace(/\s/g, '').includes(text) || item.keywords.includes(text),
          );
        },
        command: ({ editor, range, props }) => {
          editor.chain().focus().deleteRange(range).run();
          chooseBlockType(editor, props.id);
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

function apply(editor: TiptapEditor, tr: Transaction | null) {
  if (!tr) return;
  editor.view.dispatch(tr.scrollIntoView());
  editor.view.focus();
}

function setLink(editor: TiptapEditor) {
  const current = String(editor.getAttributes('link').href ?? '');
  const href = window.prompt('链接地址（留空则移除链接）', current);
  if (href === null) return;
  const url = href.trim() && normalizeLink(href);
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
      deleteLabel: deleteLabel(current.state),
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
  const known = offeredTypes(editor.state).some((item) => item.id === selectValue);

  return (
    <div className="ns-toolbar" role="toolbar" aria-label="块编辑工具栏">
      <div className="ns-toolbar-row">
        <select
          aria-label="内容块类型"
          className="lg-input ns-tool-select"
          value={known && !state.table ? selectValue : ''}
          disabled={state.table}
          title={state.table ? '表格单元格里只能放文字' : undefined}
          onChange={(event) => chooseBlockType(editor, event.target.value)}
        >
          {(!known || state.table) && <option value="">{state.table ? '单元格' : '当前内容块'}</option>}
          {offeredTypes(editor.state).map((item) => (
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
        <ToolButton label="上移内容块" onClick={() => apply(editor, moveBlockTransaction(editor.state, -1))}>
          <ArrowUp className="h-4 w-4" />
        </ToolButton>
        <ToolButton label="下移内容块" onClick={() => apply(editor, moveBlockTransaction(editor.state, 1))}>
          <ArrowDown className="h-4 w-4" />
        </ToolButton>
        <ToolButton label={state.deleteLabel} onClick={() => apply(editor, deleteBlockTransaction(editor.state))}>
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

/**
 * The top bar wraps onto more lines at some widths, so its height is measured for what has to stick
 * below it. A theme can bring its own top bar, so a theme change looks it up again.
 */
function useTopBarHeight(): void {
  const { resolvedTheme } = useTheme();
  useEffect(() => {
    const bar = document.querySelector<HTMLElement>('[data-top-bar]');
    if (!bar) return;
    const root = document.documentElement;
    const observer = new ResizeObserver(() => root.style.setProperty('--ns-top-bar', `${bar.offsetHeight}px`));
    observer.observe(bar);
    return () => {
      observer.disconnect();
      root.style.removeProperty('--ns-top-bar');
    };
  }, [resolvedTheme]);
}

/**
 * A phone keyboard shrinks only the visual viewport and pans it down the page, past the top bar and
 * the toolbar stuck to it. How far it panned is kept up to date so the toolbar can stick below that.
 */
function useViewportTop(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    let frame = 0;
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => root.style.setProperty('--ns-viewport-top', `${Math.max(0, viewport.offsetTop)}px`));
    };
    sync();
    viewport.addEventListener('resize', sync);
    viewport.addEventListener('scroll', sync);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener('resize', sync);
      viewport.removeEventListener('scroll', sync);
      root.style.removeProperty('--ns-viewport-top');
    };
  }, []);
}

/**
 * On a narrow screen the whole page scrolls, under the sticky top bar and toolbar. The caret has to
 * be kept below them; `top` is read at each scroll.
 */
function coveredTop(fallback: number): number {
  if (!window.matchMedia('(max-width: 1023px)').matches) return fallback;
  const toolbar = document.querySelector('.ns-blocks .ns-toolbar');
  return toolbar ? toolbar.getBoundingClientRect().bottom + 8 : fallback;
}

const around = (side: number) => ({
  get top() {
    return coveredTop(side);
  },
  right: side,
  bottom: side,
  left: side,
});

const pageScroll = { scrollMargin: around(5), scrollThreshold: around(0) };

function BlockSurface({
  initial,
  format,
  readOnly,
  onChange,
  baseRef,
  savedDocument,
  editorRef,
  handleRef,
  uploadRef,
  shared,
}: {
  initial: BlockDocument;
  format: BlockFormat;
  readOnly: boolean;
  onChange: (source: string) => void;
  baseRef: MutableRefObject<BlockDocument>;
  savedDocument: () => BlockDocument | null;
  editorRef: MutableRefObject<TiptapEditor | null>;
  handleRef: MutableRefObject<BlockEditorHandle | null>;
  uploadRef: MutableRefObject<ImageUpload | undefined>;
  shared?: { extensions: Extensions; fromRoom: SharedKit['fromRoom'] };
}) {
  const extensions = useMemo(
    () => [
      ...blockExtensions(format, { shared: !!shared }),
      SlashCommands,
      ...imageUploadExtensions(() => uploadRef.current, (file) => refuseImage(file, format), uploadNotices),
      keepSerializable(
        () => baseRef.current,
        () => toast.error('这一步改动无法写成 Markdown，已取消', { id: 'block-editor-unwritable' }),
        shared?.fromRoom,
      ),
      ...(shared?.extensions ?? []),
    ],
    [baseRef, format, shared, uploadRef],
  );
  const live = useRef<TiptapEditor | null>(null);

  const editor = useEditor({
    extensions,
    ...BLOCK_EDITOR_RULES,
    /* A room's content comes from the room; seeding it here would add it twice. */
    ...(shared ? {} : { content: initial.content }),
    editable: !readOnly,
    immediatelyRender: false,
    editorProps: {
      attributes: {
        class: 'ns-prose',
        'aria-label': '块编辑正文',
        'aria-description': '按 Esc 再按 Tab 离开编辑区',
        spellcheck: 'false',
      },
      /* With nothing to link, Ctrl+K stays the command palette. */
      handleKeyDown: (_view, event) => {
        const current = live.current;
        if (!current || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return false;
        if (current.state.selection.empty && !current.isActive('link')) return false;
        event.preventDefault();
        event.stopPropagation();
        setLink(current);
        return true;
      },
      ...pasteProps(
        () => live.current,
        () => baseRef.current,
        (count) => toast.warning(`有 ${count} 张图片无法粘贴，请从图片库上传后插入。`),
        {
          refused: () => toast.error('这里放不下粘贴的内容，已取消', { id: 'block-editor-unpastable' }),
          wordsOnly: () => toast.info('格式放不下，已只粘贴文字', { id: 'block-editor-unpastable' }),
        },
      ),
      ...pageScroll,
    },
    onUpdate: ({ editor: current }) => {
      onChange(serializeBlockDocument(baseRef.current, current.state.doc));
    },
  });

  useEffect(() => {
    live.current = editor;
    editorRef.current = editor;
    /* Only a page that opened has a handle, so a refused page still saves as plain source. */
    handleRef.current = editor && {
      check: () => ({
        ...verifyBlockDocument(baseRef.current, editor.state.doc),
        removed: removedOpaque(savedDocument() ?? baseRef.current, editor.state.doc),
      }),
      insertImage: (markdown) => apply(editor, insertImageTransaction(editor.state, markdown)),
    };
    return () => {
      editorRef.current = null;
      handleRef.current = null;
    };
  }, [baseRef, editor, editorRef, handleRef, savedDocument]);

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
export function BlockEditor({
  value,
  saved,
  format,
  readOnly,
  onChange,
  onExit,
  handleRef,
  uploadImage,
  shared,
  header,
}: BlockEditorProps) {
  const [session, setSession] = useState(() => ({ id: 0, opened: openBlockDocument(value, format) }));
  const emitted = useRef(value);
  const editorRef = useRef<TiptapEditor | null>(null);
  const uploadRef = useRef(uploadImage);
  uploadRef.current = uploadImage;
  const baseRef = useRef<BlockDocument>(null as unknown as BlockDocument);
  const opened = session.opened;
  if (opened.ok && !baseRef.current) baseRef.current = opened.document;
  useTopBarHeight();
  useViewportTop();

  /* Parsed only when asked, and once for each version of the page. */
  const savedRef = useRef({ saved, format });
  savedRef.current = { saved, format };
  const parsedSaved = useRef<{ source: string; document: BlockDocument | null }>(undefined);
  const savedDocument = useCallback(() => {
    const current = savedRef.current;
    if (current.saved === undefined) return null;
    if (parsedSaved.current?.source !== current.saved) {
      const result = openBlockDocument(current.saved, current.format);
      parsedSaved.current = { source: current.saved, document: result.ok ? result.document : null };
    }
    return parsedSaved.current.document;
  }, []);

  /*
   * The page can change from outside: a restored draft, a rollback, or the server's copy after a save.
   * A layout effect, so that nothing can be typed between a new value arriving and this comparing it
   * with what was last typed. Run later, it took its own change for an outside one and lost the typing.
   */
  useLayoutEffect(() => {
    /* In a room, the only changes are the room's, and they arrive through the editor itself. */
    if (shared) return;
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
  }, [format, shared, value]);

  const [kit, setKit] = useState<SharedKit | null>(null);
  useEffect(() => {
    if (shared && !kit) void import('@/lib/editor/shared').then((loaded) => setKit(() => loaded));
  }, [kit, shared]);
  const sharedSurface = useMemo(
    () => (shared && kit ? { extensions: kit.sharedExtensions(shared), fromRoom: kit.fromRoom } : undefined),
    [kit, shared],
  );

  /*
   * A room saves by itself, so the saved page moves on while the editor stays open. Unchanged
   * blocks are written back as the latest saved page has them, the way the room writes them.
   */
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  useEffect(() => {
    if (!shared || saved === undefined) return;
    const next = openBlockDocument(saved, format);
    if (!next.ok) return;
    baseRef.current = next.document;
    const editor = editorRef.current;
    if (!editor) return;
    const source = serializeBlockDocument(next.document, editor.state.doc);
    if (source === emitted.current) return;
    emitted.current = source;
    changeRef.current(source);
  }, [format, saved, shared]);

  /* A page the block editor cannot open goes to source rather than stopping the writer. */
  const exitRef = useRef(onExit);
  exitRef.current = onExit;
  useEffect(() => {
    if (opened.ok) return;
    toast.info('这个页面已切换到源码编辑', { id: 'block-editor-refused', description: opened.reason });
    exitRef.current();
  }, [opened]);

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

  if (shared && !sharedSurface) return <div className="ns-blocks-loading">正在载入多人编辑…</div>;

  return (
    <div className="ns-blocks">
      {header}
      {opened.document.opaque.length > 0 && (
        <p className="ns-blocks-note">
          有 {opened.document.opaque.length} 个内容块只读（{[...new Set(opened.document.opaque)].join('、')}
          ），保存时原样保留。
        </p>
      )}
      <BlockSurface
        key={shared ? shared.room : session.id}
        initial={opened.document}
        format={format}
        readOnly={readOnly}
        onChange={(source) => {
          if (source === emitted.current) return;
          emitted.current = source;
          onChange(source);
        }}
        baseRef={baseRef}
        savedDocument={savedDocument}
        editorRef={editorRef}
        handleRef={handleRef}
        uploadRef={uploadRef}
        shared={sharedSurface}
      />
    </div>
  );
}
