import { Extension, type Editor } from '@tiptap/core';
import { FileHandler } from '@tiptap/extension-file-handler';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { isVideoMarkup } from './video-markup';

/** Uploads one image or video and returns the Markdown that shows it. */
export type ImageUpload = (file: File) => Promise<string>;

export interface UploadNotices {
  /** The file cannot be uploaded at all; `reason` says why. */
  refused: (file: File, reason: string) => void;
  failed: (file: File, error: unknown) => void;
}

interface PlaceholderSpec {
  id: object;
  name: string;
  /* Files pasted together keep their order, whichever finishes first. */
  order: number;
}

type PlaceholderMeta =
  | { add: PlaceholderSpec & { pos: number } }
  /* With `image`, the image for the placeholder at `spot` ends at `to`, where the files pasted after it wait. */
  | { remove: { id: object; image?: { spot: number; to: number } } };

const placeholderKey = new PluginKey<DecorationSet>('uploadPlaceholders');
let lastOrder = 0;

function placeholderElement(name: string): HTMLElement {
  const element = document.createElement('span');
  element.className = 'ns-upload-placeholder';
  element.setAttribute('role', 'status');
  element.textContent = `正在上传 ${name}…`;
  return element;
}

/* Before what is typed at its spot, so the image lands where it was pasted. */
const placeholder = (pos: number, spec: PlaceholderSpec) =>
  Decoration.widget(pos, () => placeholderElement(spec.name), { ...spec, side: -1 });

const byId = (set: DecorationSet, id: object) => set.find(undefined, undefined, (spec) => spec.id === id);

/**
 * Marks where an image is being uploaded. A decoration, not a node: the page's content, and so
 * its draft and any save made meanwhile, never holds the placeholder.
 */
const UploadPlaceholders = Extension.create({
  name: 'uploadPlaceholders',
  addProseMirrorPlugins: () => [
    new Plugin<DecorationSet>({
      key: placeholderKey,
      state: {
        init: () => DecorationSet.empty,
        apply(tr, set) {
          let next = set.map(tr.mapping, tr.doc);
          const meta = tr.getMeta(placeholderKey) as PlaceholderMeta | undefined;
          if (meta && 'add' in meta) {
            const { pos, ...spec } = meta.add;
            return next.add(tr.doc, [placeholder(pos, spec)]);
          }
          if (!meta) return next;
          const removed = byId(next, meta.remove.id);
          /* `remove` empties the array it is given. */
          const order = (removed[0]?.spec as PlaceholderSpec | undefined)?.order;
          next = next.remove(removed);
          const { image } = meta.remove;
          if (order === undefined || !image) return next;
          const later = next
            .find(image.spot, image.spot, (spec) => spec.order > order)
            .filter((item) => item.from === image.spot);
          const moved = later.map((item) => placeholder(image.to, item.spec as PlaceholderSpec));
          return next.remove(later).add(tr.doc, moved);
        },
      },
      props: {
        decorations: (state) => placeholderKey.getState(state),
      },
    }),
  ],
});

/** The positions of every placeholder still shown, in document order. */
export function placeholderPositions(state: EditorState): number[] {
  return (placeholderKey.getState(state)?.find() ?? []).map((decoration) => decoration.from);
}

/**
 * Puts an image at `pos`: inside the text there, or in a paragraph of its own where text cannot
 * hold it, as in a code block or between blocks. The selection stays where the writer has it.
 */
export function insertImageAt(state: EditorState, pos: number, markdown: string): { tr: Transaction; to: number } {
  const at = Math.max(0, Math.min(pos, state.doc.content.size));
  const $pos = state.doc.resolve(at);
  if (isVideoMarkup(markdown)) {
    /* A video is a block of its own, after the top-level block the spot is in. */
    const video = state.schema.nodes.opaqueBlock.create({ raw: markdown.trim(), label: '视频' });
    const from = $pos.depth === 0 ? at : $pos.after(1);
    const tr = state.tr.insert(from, video);
    return { tr: tr.setSelection(state.selection.map(tr.doc, tr.mapping)), to: from + video.nodeSize };
  }
  const image = state.schema.nodes.opaqueInline.create({ raw: markdown, label: '图片' });
  const inText = $pos.parent.inlineContent && !$pos.parent.type.spec.code;
  const node = inText ? image : state.schema.nodes.paragraph.create(null, image);
  const from = inText || !$pos.parent.inlineContent ? at : $pos.after();
  const tr = state.tr.insert(from, node);
  return { tr: tr.setSelection(state.selection.map(tr.doc, tr.mapping)), to: from + node.nodeSize };
}

/**
 * Uploads the files, each shown by a placeholder at `pos` until its image replaces it. A failed
 * upload removes its placeholder and leaves the page as it was.
 */
export async function uploadImages(
  editor: Editor,
  files: File[],
  pos: number,
  upload: ImageUpload,
  validate: (file: File) => string | null,
  notices: UploadNotices,
): Promise<void> {
  const pending: { id: object; file: File }[] = [];
  for (const file of files) {
    const refused = validate(file);
    if (refused) {
      notices.refused(file, refused);
      continue;
    }
    const id = {};
    const at = Math.max(0, Math.min(pos, editor.state.doc.content.size));
    const add = { id, name: file.name || '图片', order: (lastOrder += 1), pos: at };
    editor.view.dispatch(editor.state.tr.setMeta(placeholderKey, { add }));
    pending.push({ id, file });
  }
  const remove = (id: object) => editor.view.dispatch(editor.state.tr.setMeta(placeholderKey, { remove: { id } }));
  await Promise.all(
    pending.map(async ({ id, file }) => {
      try {
        const markdown = await upload(file);
        if (editor.isDestroyed) return;
        const at = byId(placeholderKey.getState(editor.state)!, id)[0]?.from ?? editor.state.selection.to;
        const { tr, to } = insertImageAt(editor.state, at, markdown);
        editor.view.dispatch(tr.setMeta(placeholderKey, { remove: { id, image: { spot: tr.mapping.map(at, -1), to } } }));
        /* Refused by the editor's own checks, the image is not in, and its placeholder must not stay. */
        if (byId(placeholderKey.getState(editor.state)!, id).length) {
          remove(id);
          notices.failed(file, new Error('这里放不下图片，请换个位置再试'));
        }
      } catch (error) {
        if (editor.isDestroyed) return;
        remove(id);
        notices.failed(file, error);
      }
    }),
  );
}

/** Pasted or dropped files upload into the page as images; words pasted with them stay words. */
export function imageUploadExtensions(
  upload: () => ImageUpload | undefined,
  validate: (file: File) => string | null,
  notices: UploadNotices,
) {
  const start = (editor: Editor, files: File[], pos: number) => {
    const current = upload();
    if (!current || !editor.isEditable) return;
    void uploadImages(editor, files, pos, current, validate, notices);
  };
  return [
    UploadPlaceholders,
    FileHandler.configure({
      /* The paste handling before this one has already pasted any words that came with the files. */
      consumePasteEvent: true,
      onPaste: (editor, files) => start(editor, files, editor.state.selection.from),
      onDrop: (editor, files, pos) => start(editor, files, pos),
    }),
  ];
}
