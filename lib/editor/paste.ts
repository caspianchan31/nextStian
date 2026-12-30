import type { JSONContent } from '@tiptap/core';
import { parseBody } from '../docs/validate';
import { blockToJson, type SourceNode } from './markdown';

const BLOCKS_IN_CELL = 'p,div,ul,ol,li,h1,h2,h3,h4,h5,h6,blockquote,pre,br';
const PASTABLE_IMAGE = /^(?:https?:\/\/|\/(?!\/))[^\s<>()]*$/i;
const MAX_PASTED_MARKDOWN = 20_000;

/**
 * Makes HTML from a web page or a word processor fit the editor: a table cell is one line, and an
 * image is either kept as Markdown or named as missing. Needs a DOM.
 */
export function cleanPastedHtml(html: string): { html: string; droppedImages: number } {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const { body } = parsed;

  /* The editor's own copies already fit, and their newlines are soft line breaks. */
  if (body.querySelector('[data-pm-slice]')) return { html, droppedImages: 0 };

  /* Everyone else's line wrapping means nothing. */
  const walker = parsed.createTreeWalker(body, 4);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement?.closest('pre')) node.textContent = node.textContent!.replace(/[ \t\r\n\f]+/g, ' ');
  }

  let droppedImages = 0;
  body.querySelectorAll('img').forEach((image) => {
    if (image.closest('[data-opaque-inline]')) return;
    const source = image.getAttribute('src') ?? '';
    const alt = (image.getAttribute('alt') ?? '').replace(/[[\]\\\r\n]/g, ' ').trim();
    if (!PASTABLE_IMAGE.test(source)) {
      droppedImages += 1;
      image.replaceWith(parsed.createTextNode(alt ? `[图片：${alt}]` : '[图片]'));
      return;
    }
    const kept = parsed.createElement('span');
    kept.setAttribute('data-opaque-inline', '');
    kept.setAttribute('data-raw', `![${alt}](${source})`);
    kept.setAttribute('data-label', '图片');
    image.replaceWith(kept);
  });

  body.querySelectorAll('td,th').forEach((cell) => {
    cell.querySelectorAll(BLOCKS_IN_CELL).forEach((block) => block.replaceWith(' ', ...block.childNodes, ' '));
    cell.normalize();
    cell.childNodes.forEach((node) => {
      if (node.nodeType === 3) node.textContent = node.textContent!.replace(/[ \t\r\n]+/g, ' ');
    });
  });

  return { html: body.innerHTML, droppedImages };
}

const looksLikeMarkdown = (text: string) =>
  /^(?:#{1,6} |[-*+] |```)/.test(text) || /\n(?:#{1,6} |[-*+] |\d{1,9}\. |> |```|\|.*\|[ \t]*(?:\n|$))/.test(text);

const readOnly = (node: JSONContent): boolean =>
  node.type === 'opaqueInline' || node.type === 'opaqueBlock' || (node.content?.some(readOnly) ?? false);

/**
 * Plain text written in Markdown, as editor content. `null` pastes it as it is, which is also what
 * happens when any part of it has no editable form.
 */
export function markdownToContent(text: string): JSONContent[] | null {
  const body = text.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
  if (body.length > MAX_PASTED_MARKDOWN || !looksLikeMarkdown(body)) return null;
  try {
    const root = parseBody(body, 'md') as SourceNode;
    const content: JSONContent[] = [];
    for (const node of root.children ?? []) {
      const json = blockToJson(node, body);
      if (!json || readOnly(json)) return null;
      content.push(json);
    }
    return content.length ? content : null;
  } catch {
    return null;
  }
}
