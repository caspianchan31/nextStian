/**
 * Addresses typed as plain text. GFM links a bare URL up to the next space, so in Chinese text it
 * takes the punctuation and words that follow. Writing `[url](url)` keeps the link on the address.
 */

const URL_START = /(?:https?:\/\/|www\.)[A-Za-z0-9][A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]*/g;
/* A path or query may go on in Chinese, as in `/wiki/中文`; words after a finished address do not. */
const UNFINISHED = /[/=#?&_-]$/;
const NON_ASCII_WORD = /[^\x00-\x7f\p{P}\p{S}\s]/uy;
const REST = /[\p{L}\p{M}\p{N}\-._~:/?#[\]@!$&'()*+,;=%]*/uy;
const TRAILING = /[?!.,:;*_~'"([]/;

export interface TypedLink {
  start: number;
  end: number;
  href: string;
}

function trimEnd(url: string): number {
  let round = url.split(')').length - url.split('(').length;
  let square = url.split(']').length - url.split('[').length;
  let end = url.length;
  for (; end > 0; end -= 1) {
    const last = url[end - 1];
    if (last === ')' && round > 0) round -= 1;
    else if (last === ']' && square > 0) square -= 1;
    else if (!TRAILING.test(last)) break;
    else if (last === '(') round += 1;
    else if (last === '[') square += 1;
  }
  return end;
}

export function findTypedLinks(text: string): TypedLink[] {
  const links: TypedLink[] = [];
  const pattern = new RegExp(URL_START);
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    let end = match.index + match[0].length;
    NON_ASCII_WORD.lastIndex = end;
    if (UNFINISHED.test(match[0]) && NON_ASCII_WORD.test(text)) {
      REST.lastIndex = end;
      REST.exec(text);
      end = REST.lastIndex;
    }
    pattern.lastIndex = end;
    const url = text.slice(match.index, end);
    const length = trimEnd(url);
    const address = url.slice(0, length);
    links.push({
      start: match.index,
      end: match.index + length,
      href: address.startsWith('www.') ? `http://${address}` : address,
    });
  }
  return links;
}

/** Whether GFM would link this address if it stood bare after `previous`, a single character. */
function linksItself(href: string, typed: string, previous: string): boolean {
  if (href === typed) return !/[A-Za-z]/.test(previous);
  return previous === '' || /[\s\p{P}\p{S}]/u.test(previous);
}

type Piece =
  | { type: 'text'; value: string }
  | { type: 'link'; url: string; title: null; children: { type: 'text'; value: string }[] };

export function splitTypedLinks(text: string, before: string): Piece[] {
  const pieces: Piece[] = [];
  let done = 0;
  for (const { start, end, href } of findTypedLinks(text)) {
    const typed = text.slice(start, end);
    if (!linksItself(href, typed, start > 0 ? text[start - 1] : before)) continue;
    if (start > done) pieces.push({ type: 'text', value: text.slice(done, start) });
    pieces.push({ type: 'link', url: href, title: null, children: [{ type: 'text', value: typed }] });
    done = end;
  }
  if (done < text.length || !pieces.length) pieces.push({ type: 'text', value: text.slice(done) });
  return pieces;
}
