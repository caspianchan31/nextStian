/**
 * CJK bigram tokenization for the PostgreSQL search index. Lexemes are built here and cast
 * straight to `tsvector` / `tsquery`, so results do not depend on the database locale or on any
 * text search configuration, and PGlite behaves like PostgreSQL.
 */
const CJK = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u30fc]';
const CJK_RE = new RegExp(CJK, 'u');
const CJK_LINE_BREAK_RE = new RegExp(`(?<=${CJK})[ \\t]*\\r?\\n[ \\t]*(?=${CJK})`, 'gu');
const RUN_RE = new RegExp(`(${CJK}+)|((?:(?!${CJK})[\\p{L}\\p{M}\\p{N}])+)`, 'gu');

const MAX_WORD_CHARS = 64;
const MAX_QUERY_TERMS = 32;
/** Keeps a document well under PostgreSQL's 1 MB `tsvector` limit. */
const MAX_LEXEMES = 60_000;
const MAX_LEXEME_BYTES = 640_000;

export const hasCjk = (text: string) => CJK_RE.test(text);

export const normalizeSearchText = (text: string) =>
  text.normalize('NFKC').toLowerCase().replace(CJK_LINE_BREAK_RE, '');

function* runs(text: string): Generator<{ cjk: boolean; value: string }> {
  for (const match of normalizeSearchText(text).matchAll(RUN_RE)) {
    yield match[1] ? { cjk: true, value: match[1] } : { cjk: false, value: match[2].slice(0, MAX_WORD_CHARS) };
  }
}

/**
 * Words, CJK bigrams, and the last character of every CJK run. With that last unigram, a
 * single-character prefix query finds the character wherever it occurs.
 */
function* lexemes(text: string): Generator<string> {
  for (const run of runs(text)) {
    if (!run.cjk) {
      yield run.value;
      continue;
    }
    const chars = [...run.value];
    for (let index = 0; index + 1 < chars.length; index += 1) yield chars[index] + chars[index + 1];
    yield chars[chars.length - 1];
  }
}

export interface WeightedText {
  weight: 'A' | 'B' | 'C';
  text: string;
}

/** `tsvector` input literal. Pass the most important text first: it survives truncation. */
export function toTsVector(parts: readonly WeightedText[]): { vector: string; truncated: boolean } {
  const positions = { A: '1A', B: '2B', C: '3C' } as const;
  const found = new Map<string, Set<string>>();
  let bytes = 0;
  let truncated = false;
  for (const part of parts) {
    for (const lexeme of lexemes(part.text)) {
      let weights = found.get(lexeme);
      if (!weights) {
        const size = Buffer.byteLength(lexeme);
        if (found.size >= MAX_LEXEMES || bytes + size > MAX_LEXEME_BYTES) {
          truncated = true;
          continue;
        }
        bytes += size;
        found.set(lexeme, (weights = new Set()));
      }
      weights.add(positions[part.weight]);
    }
  }
  const vector = [...found].map(([lexeme, weights]) => `'${lexeme}':${[...weights].join(',')}`).join(' ');
  return { vector, truncated };
}

export interface SearchTerms {
  /** The normalized query, used to prefer exact phrase matches. */
  phrase: string;
  /** Substrings a matching heading or paragraph may contain. */
  needles: string[];
  /** One `tsquery` literal per needle, in the same order. */
  termQueries: string[];
  allQuery: string;
  /** What a page must match to be listed at all. */
  anyQuery: string;
}

export function parseSearchQuery(query: string): SearchTerms | null {
  const terms = new Map<string, string>();
  const groups = new Set<string>();
  for (const word of normalizeSearchText(query).split(/\s+/)) {
    const own = new Map<string, string>();
    for (const run of runs(word)) {
      const chars = [...run.value];
      if (!run.cjk || chars.length === 1) own.set(run.value, `'${run.value}':*`);
      else {
        for (let index = 0; index + 1 < chars.length; index += 1) {
          const bigram = chars[index] + chars[index + 1];
          own.set(bigram, `'${bigram}'`);
        }
      }
    }
    const kept: string[] = [];
    for (const [needle, tsTerm] of own) {
      if (!terms.has(needle) && terms.size >= MAX_QUERY_TERMS) continue;
      terms.set(needle, tsTerm);
      kept.push(tsTerm);
    }
    // Partial matches count for CJK text, where bigrams overlap. Other words need every part, or
    // an identifier like `FOO_TOKEN` would match any page mentioning a token.
    if (kept.length) groups.add(hasCjk(word) ? kept.join(' | ') : `(${kept.join(' & ')})`);
  }
  const entries = [...terms];
  if (entries.length === 0) return null;
  const tsTerms = entries.map(([, tsTerm]) => tsTerm);
  return {
    phrase: normalizeSearchText(query.trim()),
    needles: entries.map(([needle]) => needle),
    termQueries: tsTerms,
    allQuery: tsTerms.join(' & '),
    anyQuery: [...groups].join(' | '),
  };
}
