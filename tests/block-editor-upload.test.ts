// @vitest-environment happy-dom
import type { Editor } from '@tiptap/core';
import { Slice } from '@tiptap/pm/model';
import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { toast } from 'sonner';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlockEditor, type BlockEditorHandle } from '@/components/block-editor';
import { insertEditorMarkdown } from '@/components/editor';
import { sourceImageFiles, uploadIntoSource } from '@/lib/client/image-upload';
import { placeholderPositions, uploadImages } from '@/lib/editor/upload';

const roots: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const { root, container } of roots.splice(0)) {
    root.unmount();
    container.remove();
  }
});

function deferred() {
  let resolve!: (markdown: string) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<string>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function mount(value: string, uploadImage?: (file: File) => Promise<string>) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  roots.push({ root, container });
  const handleRef: { current: BlockEditorHandle | null } = { current: null };
  const changes: string[] = [];
  root.render(
    createElement(BlockEditor, {
      value,
      format: 'mdx',
      readOnly: false,
      onChange: (source: string) => changes.push(source),
      onExit: () => {},
      handleRef,
      uploadImage,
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
  return { editor, save, changes, container };
}

const png = (name = 'shot.png', size = 4) => new File([new Uint8Array(size)], name, { type: 'image/png' });

/** A paste as the browser hands it to the editor: files, and the text that came with them. */
function paste(editor: Editor, files: File[], text = '', html = '') {
  const { view } = editor;
  const event = {
    clipboardData: { files, types: [], getData: (type: string) => (type === 'text/plain' ? text : type === 'text/html' ? html : '') },
    preventDefault: () => {},
    stopPropagation: () => {},
  } as unknown as ClipboardEvent;
  const { schema } = view.state;
  const slice = text ? new Slice(schema.nodes.paragraph.create(null, schema.text(text)).content, 1, 1) : Slice.empty;
  return view.someProp('handlePaste', (handle) => handle(view, event, slice, false));
}

function caretAtEnd(editor: Editor, needle: string) {
  let found = -1;
  editor.state.doc.descendants((node, position) => {
    if (found < 0 && node.isText && node.text!.includes(needle)) found = position + node.text!.indexOf(needle) + needle.length;
  });
  editor.commands.setTextSelection(found);
}

describe('pasting images into the block editor', () => {
  it('shows a placeholder, keeps it out of the page, and puts the uploaded image where it was pasted', async () => {
    const pending = deferred();
    const upload = vi.fn(() => pending.promise);
    const { editor, save, container } = await mount('# Title\n\nHello world\n', upload);
    caretAtEnd(editor, 'Hello');

    expect(paste(editor, [png()])).toBe(true);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.ns-upload-placeholder')?.textContent).toContain('shot.png');
    expect(save()).toBe('# Title\n\nHello world\n');

    pending.resolve('![shot](/api/assets/a.png)');
    await vi.waitFor(() => expect(container.querySelector('.ns-upload-placeholder')).toBeNull());
    expect(save()).toBe('# Title\n\nHello![shot](/api/assets/a.png) world\n');
  });

  it('follows the placeholder when text is typed before it during the upload', async () => {
    const pending = deferred();
    const { editor, save } = await mount('Hello world\n', () => pending.promise);
    caretAtEnd(editor, 'world');
    paste(editor, [png()]);
    editor.commands.insertContentAt(1, 'Oh, ');

    pending.resolve('![a](/a.png)');
    await vi.waitFor(() => expect(placeholderPositions(editor.state)).toEqual([]));
    expect(save()).toBe('Oh, Hello world![a](/a.png)\n');
  });

  it('removes the placeholder and says why when the upload fails, leaving the page as it was', async () => {
    const error = vi.spyOn(toast, 'error');
    const pending = deferred();
    const { editor, save, container } = await mount('Hello\n', () => pending.promise);
    caretAtEnd(editor, 'Hello');
    paste(editor, [png()]);

    pending.reject(new Error('存储暂时不可用'));
    await vi.waitFor(() => expect(container.querySelector('.ns-upload-placeholder')).toBeNull());
    expect(save()).toBe('Hello\n');
    expect(error).toHaveBeenCalledWith('shot.png 上传失败', expect.objectContaining({ description: '存储暂时不可用' }));
  });

  it('says a network failure in Chinese', async () => {
    const error = vi.spyOn(toast, 'error');
    const { editor } = await mount('Hello\n', () => Promise.reject(new TypeError('Failed to fetch')));
    caretAtEnd(editor, 'Hello');
    paste(editor, [png()]);
    await vi.waitFor(() =>
      expect(error).toHaveBeenCalledWith('shot.png 上传失败', expect.objectContaining({ description: '网络异常，请检查连接后重试。' })),
    );
  });

  it('refuses files that are not images or are too large, without uploading them', async () => {
    const error = vi.spyOn(toast, 'error');
    const upload = vi.fn(() => Promise.resolve('![x](/x.png)'));
    const { editor, save } = await mount('Hello\n', upload);
    caretAtEnd(editor, 'Hello');
    paste(editor, [new File(['%PDF'], 'a.pdf', { type: 'application/pdf' }), png('big.png', 10 * 1024 * 1024 + 1)]);

    expect(upload).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith('a.pdf 没有上传', { description: '只能直接上传图片或视频' });
    expect(error).toHaveBeenCalledWith('big.png 没有上传', expect.objectContaining({ description: expect.stringContaining('10MB') }));
    expect(save()).toBe('Hello\n');
  });

  it('puts a pasted video after the paragraph as a block with a player', async () => {
    const video = '<Video src="/api/spaces/main/assets/ast_1" title="clip.mp4" />';
    const upload = vi.fn(() => Promise.resolve(video));
    const { editor, save, container } = await mount('Hello world\n\nNext\n', upload);
    caretAtEnd(editor, 'Hello');
    paste(editor, [new File([new Uint8Array(8)], 'clip.mp4', { type: 'video/mp4' })]);

    await vi.waitFor(() => expect(container.querySelector('.ns-opaque-video video')).not.toBeNull());
    const player = container.querySelector('.ns-opaque-video video')!;
    expect(player.getAttribute('src')).toBe('/api/spaces/main/assets/ast_1');
    expect(player.hasAttribute('controls')).toBe(true);
    expect(save()).toBe(`Hello world\n\n${video}\n\nNext\n`);
  });

  it('pastes the words of an Office copy, not the picture that comes with them', async () => {
    const upload = vi.fn(() => Promise.resolve('![x](/x.png)'));
    const { editor, save } = await mount('Hello\n', upload);
    caretAtEnd(editor, 'Hello');
    expect(paste(editor, [png('image.png')], ' there', '<p> there</p>')).toBe(true);

    expect(upload).not.toHaveBeenCalled();
    expect(save()).toBe('Hello there\n');
  });

  it('does nothing with pasted files when the page has no upload', async () => {
    const { editor } = await mount('Hello\n');
    caretAtEnd(editor, 'Hello');
    paste(editor, [png()]);
    expect(placeholderPositions(editor.state)).toEqual([]);
  });

  it('puts an image dropped into a code block, or between blocks, in a paragraph of its own', async () => {
    const { editor, save } = await mount('```ts\nconst a = 1;\n```\n\nEnd\n');
    const notices = { refused: vi.fn(), failed: vi.fn() };
    await uploadImages(editor, [png()], 3, () => Promise.resolve('![a](/a.png)'), () => null, notices);
    const end = editor.state.doc.content.size;
    await uploadImages(editor, [png()], end, () => Promise.resolve('![b](/b.png)'), () => null, notices);

    expect(notices.failed).not.toHaveBeenCalled();
    expect(save()).toBe('```ts\nconst a = 1;\n```\n\n![a](/a.png)\n\nEnd\n\n![b](/b.png)\n');
  });

  async function several(source: string, pos: (editor: Editor) => number, finish: number[]) {
    const { editor, save } = await mount(source);
    caretAtEnd(editor, 'Hello');
    const uploads = [deferred(), deferred(), deferred()];
    const files = [png('0.png'), png('1.png'), png('2.png')];
    const done = uploadImages(editor, files, pos(editor), (file) => uploads[Number(file.name[0])].promise, () => null, {
      refused: vi.fn(),
      failed: vi.fn(),
    });
    for (const index of finish) {
      uploads[index].resolve(`![${index}](/${index}.png)`);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await done;
    return save();
  }

  it('keeps several pasted images in order, whichever upload finishes first', async () => {
    const at = (editor: Editor) => editor.state.selection.from;
    expect(await several('Hello\n', at, [1, 0, 2])).toBe('Hello![0](/0.png)![1](/1.png)![2](/2.png)\n');
    expect(await several('Hello\n', at, [2, 1, 0])).toBe('Hello![0](/0.png)![1](/1.png)![2](/2.png)\n');
  });

  it('keeps several images dropped into a code block in order, each in its own paragraph', async () => {
    expect(await several('```\nHello\n```\n', () => 3, [0, 2, 1])).toBe(
      '```\nHello\n```\n\n![0](/0.png)\n\n![1](/1.png)\n\n![2](/2.png)\n',
    );
  });
});

describe('pasting images into the source editor', () => {
  const insert = (source: string, markdown: string, at: number) => insertEditorMarkdown(source, markdown, at, at);
  const data = (files: File[], text = '') => ({ files, getData: () => text }) as unknown as DataTransfer;

  it('takes the files of a paste only when no words came with them', () => {
    expect(sourceImageFiles(data([png()]), true)).toHaveLength(1);
    expect(sourceImageFiles(data([png()], 'words'), true)).toEqual([]);
    expect(sourceImageFiles(data([png()], 'words'), false)).toHaveLength(1);
    expect(sourceImageFiles(null, true)).toEqual([]);
  });

  it('inserts each upload at the caret in order, and nothing before it arrives', async () => {
    let source = 'ab';
    const writes: string[] = [];
    const first = deferred();
    const uploads = [first.promise, Promise.resolve('![2](/2.png)')];
    const done = uploadIntoSource(
      [png('one.png'), png('two.png')],
      1,
      () => source,
      (value) => {
        source = value;
        writes.push(value);
      },
      () => uploads.shift()!,
      insert,
    );
    source = 'abc';
    expect(writes).toEqual([]);
    first.resolve('![1](/1.png)');
    await done;
    expect(source).toBe('a![1](/1.png)![2](/2.png)bc');
  });

  it('appends the image when the text before the caret changed meanwhile', async () => {
    let source = 'ab';
    const pending = deferred();
    const done = uploadIntoSource([png()], 1, () => source, (value) => (source = value), () => pending.promise, insert);
    source = 'xab';
    pending.resolve('![1](/1.png)');
    await done;
    expect(source).toBe('xab![1](/1.png)');
  });

  it('leaves the source alone when the upload fails', async () => {
    const error = vi.spyOn(toast, 'error');
    let source = 'ab';
    await uploadIntoSource([png()], 1, () => source, (value) => (source = value), () => Promise.reject(new Error('满了')), insert);
    expect(source).toBe('ab');
    expect(error).toHaveBeenCalledWith('shot.png 上传失败', expect.objectContaining({ description: '满了' }));
  });
});
