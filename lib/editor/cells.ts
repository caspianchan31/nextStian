import type { ResolvedPos, Slice } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';

/*
 * A cell holds one line. Text with several paragraphs pasted into one is turned into new cells by
 * ProseMirror while it parses, and those replace the cells after it. So it is made one line before
 * it is parsed.
 */

const BLOCKS =
  'address,article,aside,blockquote,br,caption,dd,details,div,dl,dt,figcaption,figure,footer,h1,h2,h3,h4,h5,h6,' +
  'header,hr,li,main,nav,ol,p,pre,section,summary,table,tbody,td,tfoot,th,thead,tr,ul';

export const oneLineText = (text: string) => text.replace(/^[\r\n]+|[\r\n]+$/g, '').replace(/[ \t]*[\r\n]+[ \t]*/g, ' ');

/**
 * Whether this is one table and nothing else, as copied from a spreadsheet, which pastes cell by
 * cell. Anything beside it, or a second table, would be left out by that.
 */
function onlyOneTable(body: HTMLElement): boolean {
  const tables = [...body.querySelectorAll('table')].filter((table) => !table.parentElement!.closest('table'));
  if (tables.length !== 1) return false;
  const rest = body.cloneNode(true) as HTMLElement;
  rest.querySelectorAll('table,style,script,meta,title,br.Apple-interchange-newline').forEach((element) => element.remove());
  return !rest.textContent!.trim() && !rest.querySelector('img,hr,br,p,h1,h2,h3,h4,h5,h6,li,pre,[data-opaque-inline]');
}
/** The same content as one paragraph, keeping bold, links and the like. Needs a DOM. */
export function oneLineHtml(html: string): string {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const { body } = parsed;
  if (onlyOneTable(body)) return html;
  body.querySelectorAll('style,script').forEach((element) => element.remove());
  /* A read only block keeps its source as text rather than vanishing. */
  body.querySelectorAll('[data-opaque-block]').forEach((block) => block.replaceWith(` ${block.getAttribute('data-raw') ?? ''} `));
  body.querySelectorAll('pre code').forEach((code) => code.replaceWith(...code.childNodes));
  body.querySelectorAll(BLOCKS).forEach((block) => block.replaceWith(' ', ...block.childNodes, ' '));
  body.normalize();
  const walker = parsed.createTreeWalker(body, 4);
  const texts: Node[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) texts.push(node);
  for (const node of texts) node.textContent = node.textContent!.replace(/[ \t\r\n\f]+/g, ' ');
  const first = texts.find((node) => node.textContent !== ' ');
  const last = [...texts].reverse().find((node) => node.textContent !== ' ');
  texts.forEach((node, index) => {
    if (!first || index < texts.indexOf(first) || index > texts.indexOf(last!)) node.textContent = '';
  });
  if (first) first.textContent = first.textContent!.replace(/^ /, '');
  if (last) last.textContent = last.textContent!.replace(/ $/, '');
  return `<p>${body.innerHTML}</p>`;
}

export const inTable = ($pos: ResolvedPos) => {
  for (let depth = $pos.depth; depth > 0; depth -= 1) if ($pos.node(depth).type.name === 'table') return true;
  return false;
};

/** Whether dropping this adds no block: a run of text. */
const isOneRun = (slice: Slice) =>
  slice.content.childCount <= 1 && (!slice.content.firstChild || slice.content.firstChild.isInline || slice.content.firstChild.isTextblock);

export const fitCells = () => {
  /* What is dropped is parsed like a paste, but goes where it lands rather than to the cursor. */
  let dropAt: number | null = null;
  const intoCell = (view: EditorView) =>
    inTable(dropAt === null ? view.state.selection.$from : view.state.doc.resolve(dropAt));
  return new Plugin({
    props: {
      transformPastedText: (text, _plain, view) => (intoCell(view) ? oneLineText(text) : text),
      transformPastedHTML: (html, view) => (intoCell(view) ? oneLineHtml(html) : html),
      handleDOMEvents: {
        /* Runs before the drop is parsed; the position holds only until it has been. */
        drop: (view, event) => {
          dropAt = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? null;
          setTimeout(() => (dropAt = null));
          return false;
        },
      },
      /* A drop is refused rather than fitted, so what is dragged stays where it was. */
      handleDrop: (view, event, slice) => {
        const target = view.posAtCoords({ left: event.clientX, top: event.clientY });
        dropAt = null;
        return !!target && inTable(view.state.doc.resolve(target.pos)) && !isOneRun(slice);
      },
    },
  });
};
