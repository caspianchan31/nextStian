const CLUSTER_RE = /[^\p{M}][\p{M}\uff9e\uff9f]*|\p{M}+/gu;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORD_CHAR_RE = /[\p{L}\p{M}\p{N}]/u;
const MAX_RANGES = 50;

/** Latin words match at the start of a word, like the index prefix query. CJK matches anywhere. */
export function findNeedle(folded: string, needle: string, from = 0): number {
  for (let at = folded.indexOf(needle, from); at !== -1; at = folded.indexOf(needle, at + 1)) {
    const before = at > 0 ? folded[at - 1] : '';
    if (CJK_RE.test(needle) || !before || CJK_RE.test(before) || !WORD_CHAR_RE.test(before)) return at;
  }
  return -1;
}

/**
 * Where the query terms occur in `text`, as sorted, non-overlapping UTF-16 offsets. Matching is
 * done on the folded text (NFKC, lower case); offsets refer to the original.
 */
export function highlightRanges(text: string, needles: readonly string[]): Array<[number, number]> {
  let folded = '';
  const starts: number[] = [];
  const ends: number[] = [];
  for (const match of text.matchAll(CLUSTER_RE)) {
    const piece = match[0].normalize('NFKC').toLowerCase();
    for (let index = 0; index < piece.length; index += 1) {
      starts.push(match.index);
      ends.push(match.index + match[0].length);
    }
    folded += piece;
  }

  const found: Array<[number, number]> = [];
  for (const needle of needles) {
    for (let at = findNeedle(folded, needle), count = 0; at !== -1 && count < MAX_RANGES; count += 1) {
      found.push([starts[at], ends[at + needle.length - 1]]);
      at = findNeedle(folded, needle, at + needle.length);
    }
  }
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const merged: Array<[number, number]> = [];
  for (const [start, end] of found) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged.slice(0, MAX_RANGES);
}
