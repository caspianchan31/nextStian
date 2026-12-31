import { openBlockDocument, type BlockFormat } from './document';

/* A page is mostly components when at least this share of its blocks, and this many, are read only. */
const READ_ONLY_SHARE = 1 / 3;
const READ_ONLY_COUNT = 2;

export type OpeningMode =
  | { blocks: true }
  /* `reason`: why the page opens in source, told to the writer. */
  | { blocks: false; reason: string };

/**
 * How a page opens in a space with block editing on: in the block editor, unless it cannot be
 * opened there, or most of it would be read only blocks, as on a page built of Tabs and Cards.
 */
export function openingMode(source: string, format: BlockFormat): OpeningMode {
  const opened = openBlockDocument(source, format);
  if (!opened.ok) return { blocks: false, reason: opened.reason };
  const { opaque, content } = opened.document;
  const total = content.content?.length ?? 0;
  if (opaque.length >= READ_ONLY_COUNT && opaque.length >= total * READ_ONLY_SHARE) {
    return { blocks: false, reason: `页面有 ${opaque.length} 个块编辑只能只读显示的组件，已用源码打开。` };
  }
  return { blocks: true };
}
