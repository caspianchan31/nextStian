import remarkMath from 'remark-math';
import { DocsError } from '../errors';

/** Hard per-document cap on total math expressions (`math` + `inlineMath`) to prevent rendering DoS. */
export const MAX_MATH_EXPRESSIONS = 250;

export const UNCLOSED_OR_CROSS_COMPONENT_MATH_MESSAGE =
  'Unclosed or cross-component "$$" math delimiter detected; close the "$$" block or escape literal dollar signs as "\\$" / 检测到未闭合或跨组件的 "$$" 公式定界符，请补齐闭合 "$$" 或使用 "\\$" 转义';

/**
 * Matches complete HTML/JSX tags or HTML comments/declarations inside inline `$...$` content:
 * - Comments / declarations: `<!--` or `<!`
 * - Closing tags: `</Callout>`, `</b>`
 * - Opening / self-closing tags: `<Callout title="x">`, `<b>`, `<br/>`
 *
 * Crucially, incomplete comparisons without a closing `>` such as `$i<n$`, `$a<b$`, `$0<x<1$`
 * do NOT match and are tokenized as valid `inlineMath` before `remark-mdx` sees `<`.
 */
const INLINE_HTML_OR_JSX_TAG_RE =
  /<!|<\/[A-Za-z_][A-Za-z0-9._-]*\s*>|<[A-Za-z_][A-Za-z0-9._-]*(?:\s[^$<>]*)?\/?>/;

/**
 * Matches JSX component opening/closing tags (e.g. `<Callout title="x">`, `</Callout>`, `<Tabs>`)
 * inside a `$$...$$` block to prevent bare `$$` from spanning across MDX components.
 * Uses strict JSX attribute grammar so math like `$$A<B \text{ and } C>D$$` never false-positives.
 */
const JSX_COMPONENT_TAG_RE =
  /<\/[A-Z][A-Za-z0-9._-]*\s*>|<[A-Z][A-Za-z0-9._-]*(?:\s+[A-Za-z_][A-Za-z0-9_:-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|\{[^}]*\}))?)*\s*\/?>/;

type Code = number | null;
type State = (code: Code) => State | undefined;

interface Token {
  type: string;
}

interface TokenizeContext {
  previous: Code;
  events: [string, Token, TokenizeContext][];
}

interface Effects {
  enter: (type: string) => Token;
  exit: (type: string) => Token;
  consume: (code: Code) => void;
}

function isLineEnding(code: Code): boolean {
  return code !== null && code < -2;
}

function isWhitespace(code: Code): boolean {
  return (
    code !== null &&
    (code < 0 || code === 32 || code === 9 || code === 10 || code === 13)
  );
}

function isAsciiDigit(code: Code): boolean {
  return code !== null && code >= 48 && code <= 57;
}

function hasValidPreviousDollar(context: TokenizeContext, code: Code): boolean {
  const tail = context.events[context.events.length - 1];
  const prevWasEscape = tail !== undefined && tail[1].type === 'characterEscape';
  if (prevWasEscape) return true;
  // Opening `$` must not immediately follow an unescaped `$` or `\`.
  return code !== 36 && code !== 92;
}

/**
 * Micromark text construct implementing strict Pandoc `tex_math_dollars` rules
 * for single-dollar inline math `$...$` while leaving `$$...$$` to `remark-math`.
 *
 * Rules:
 * - Opening `$`: not preceded by unescaped `\` or `$`; not immediately followed by whitespace or `$`.
 * - Content: non-empty, no blank lines, no backticks (inline code), and must not contain
 *   complete HTML/JSX tags (`<Callout ...>`, `</Callout>`, `<b>`, `<br/>`, `<!--`), while
 *   allowing math comparisons both with and without spaces (`$i<n$`, `$a<b$`, `$0<x<1$`, `$a < b$`).
 * - Closing `$`: not escaped by `\`, not immediately preceded by whitespace, and not
 *   immediately followed by an ASCII digit `[0-9]` or another `$`.
 */
const strictSingleDollarMathConstruct = {
  name: 'strictMathText',
  add: 'after' as const,
  previous(this: TokenizeContext, code: Code): boolean {
    return hasValidPreviousDollar(this, code);
  },
  tokenize(
    this: TokenizeContext,
    effects: Effects,
    ok: State,
    nok: State,
  ): State {
    const self = this;
    let hasContent = false;
    let inData = false;
    let lastCode: Code = null;
    let sawEscape = false;
    let sawAnyLt = false;
    let rawSinceLt = '';
    let lineHasNonSpace = false;

    return start;

    function start(code: Code): State | undefined {
      if (code !== 36 || !hasValidPreviousDollar(self, self.previous)) {
        return nok(code);
      }
      effects.enter('mathText');
      effects.enter('mathTextSequence');
      effects.consume(code);
      effects.exit('mathTextSequence');
      return afterOpen;
    }

    function afterOpen(code: Code): State | undefined {
      // Reject EOF, double-dollar `$$` (handled by remark-math), or leading whitespace.
      if (code === null || code === 36 || isWhitespace(code)) {
        return nok(code);
      }
      return body(code);
    }

    function body(code: Code): State | undefined {
      if (code === null || code === 96) {
        return nok(code);
      }

      if (isLineEnding(code)) {
        if (!lineHasNonSpace) {
          // Reject blank lines inside inline math (cannot span paragraphs).
          return nok(code);
        }
        if (inData) {
          effects.exit('mathTextData');
          inData = false;
        }
        effects.enter('lineEnding');
        effects.consume(code);
        effects.exit('lineEnding');
        if (sawAnyLt) {
          rawSinceLt += '\n';
        }
        sawEscape = false;
        lastCode = code;
        lineHasNonSpace = false;
        return body;
      }

      if (sawEscape) {
        if (!inData) {
          effects.enter('mathTextData');
          inData = true;
        }
        effects.consume(code);
        if (sawAnyLt && code > 0) {
          rawSinceLt += String.fromCharCode(code);
        }
        sawEscape = false;
        lastCode = code;
        hasContent = true;
        if (!isWhitespace(code)) lineHasNonSpace = true;
        return body;
      }

      if (code === 36) {
        // Candidate closing `$`: must have content and cannot be preceded by whitespace.
        // An unescaped `$` is never valid literal TeX inside single-dollar math.
        if (!hasContent || isWhitespace(lastCode)) {
          return nok(code);
        }
        if (sawAnyLt && INLINE_HTML_OR_JSX_TAG_RE.test(rawSinceLt)) {
          return nok(code);
        }
        if (inData) {
          effects.exit('mathTextData');
          inData = false;
        }
        effects.enter('mathTextSequence');
        effects.consume(code);
        effects.exit('mathTextSequence');
        effects.exit('mathText');
        return afterClose;
      }

      if (!inData) {
        effects.enter('mathTextData');
        inData = true;
      }
      effects.consume(code);
      if (code === 92) {
        sawEscape = true;
        if (sawAnyLt) rawSinceLt += '\\';
      } else if (code === 60) {
        sawAnyLt = true;
        rawSinceLt += '<';
      } else if (sawAnyLt && code > 0) {
        rawSinceLt += String.fromCharCode(code);
        // Fast-reject HTML comments/declarations immediately (`<!`)
        if (lastCode === 60 && code === 33) {
          return nok(code);
        }
      }
      lastCode = code;
      hasContent = true;
      if (!isWhitespace(code)) {
        lineHasNonSpace = true;
      }
      return body;
    }

    function afterClose(code: Code): State | undefined {
      // Closing `$` must not be followed by an ASCII digit `[0-9]` or another `$`.
      if (isAsciiDigit(code) || code === 36) {
        return nok(code);
      }
      return ok(code);
    }
  },
};

function findClosingCodeSpan(
  lines: string[],
  startLineIdx: number,
  startCharIdx: number,
  tickLen: number,
): { lineIdx: number; nextCharIdx: number } | null {
  for (let li = startLineIdx; li < lines.length; li += 1) {
    const line = lines[li];
    // Inline code spans cannot cross blank lines or fenced code openings.
    if (li > startLineIdx) {
      if (/^(?:[ ]{0,3}>)*[ \t]*$/.test(line)) return null;
      const fenceMatch = /^(?:[ ]{0,3}>)*[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fenceMatch && !(fenceMatch[1][0] === '`' && fenceMatch[2].includes('`'))) {
        return null;
      }
    }
    let idx = li === startLineIdx ? startCharIdx : 0;
    while (idx < line.length) {
      if (line[idx] === '`') {
        let end = idx;
        while (end < line.length && line[end] === '`') end += 1;
        if (end - idx === tickLen) {
          return { lineIdx: li, nextCharIdx: end };
        }
        idx = end;
      } else {
        idx += 1;
      }
    }
  }
  return null;
}

/**
 * Scans Markdown/MDX outside fenced code blocks (` ``` ` / `~~~`) and inline backtick code spans
 * for unescaped bare `$$` delimiters.
 *
 * Rejects with HTTP 400 (`bad_request`) if:
 * - Any `$$` delimiter is unclosed (odd count, flow `$$` missing closing fence, or inline `$$`
 *   crossing a blank line / fenced code block without closing), OR
 * - A `$$...$$` pair spans across a JSX component tag (e.g. `<Callout>` / `</Callout>`).
 */
export function assertBalancedDoubleDollarDelimiters(body: string, lineOffset = 0): void {
  const lines = body.split(/\r?\n/);

  let inCodeFence: { char: '`' | '~'; len: number } | null = null;
  let openFlowMath: { len: number; line: number; contentLines: string[] } | null = null;
  let openInlineMath: { len: number; line: number; buffer: string } | null = null;

  const fail = (line: number): never => {
    throw new DocsError('bad_request', UNCLOSED_OR_CROSS_COMPONENT_MATH_MESSAGE, {
      line: line + lineOffset,
    });
  };

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    const lineNo = li + 1;

    if (inCodeFence !== null) {
      const closeFence = /^(?:[ ]{0,3}>)*[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (
        closeFence &&
        closeFence[1][0] === inCodeFence.char &&
        closeFence[1].length >= inCodeFence.len
      ) {
        inCodeFence = null;
      }
      continue;
    }

    if (openFlowMath !== null) {
      const closeFlow = /^(?:[ ]{0,3}>)*[ ]{0,3}(\${2,})[ \t]*$/.exec(line);
      if (closeFlow && closeFlow[1].length >= openFlowMath.len) {
        if (JSX_COMPONENT_TAG_RE.test(openFlowMath.contentLines.join('\n'))) {
          fail(openFlowMath.line);
        }
        openFlowMath = null;
      } else {
        openFlowMath.contentLines.push(line);
      }
      continue;
    }

    const isBlankLine = /^(?:[ ]{0,3}>)*[ \t]*$/.test(line);
    if (isBlankLine) {
      if (openInlineMath !== null) {
        fail(openInlineMath.line);
      }
      continue;
    }

    const fenceOpen = /^(?:[ ]{0,3}>)*[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceOpen) {
      const fenceChar = fenceOpen[1][0] as '`' | '~';
      const info = fenceOpen[2];
      // CommonMark: backtick fence info string cannot contain backticks.
      if (!(fenceChar === '`' && info.includes('`'))) {
        if (openInlineMath !== null) {
          fail(openInlineMath.line);
        }
        inCodeFence = { char: fenceChar, len: fenceOpen[1].length };
        continue;
      }
    }

    // Standalone `$$` on its own line opens a flow math block when not already inside inline `$$`.
    if (openInlineMath === null) {
      const flowOpen = /^(?:[ ]{0,3}>)*[ ]{0,3}(\${2,})[ \t]*$/.exec(line);
      if (flowOpen) {
        openFlowMath = {
          len: flowOpen[1].length,
          line: lineNo,
          contentLines: [],
        };
        continue;
      }
    }

    // Inline scan of the line (handling backtick code spans, backslash escapes, and `$$` runs).
    let currentLine = line;
    let currentLineNo = lineNo;
    let i = 0;
    if (openInlineMath !== null) {
      openInlineMath.buffer += '\n';
    }

    while (i < currentLine.length) {
      const ch = currentLine[i];

      if (ch === '\\' && i + 1 < currentLine.length) {
        if (openInlineMath !== null) {
          openInlineMath.buffer += currentLine.slice(i, i + 2);
        }
        i += 2;
        continue;
      }

      if (ch === '`' && openInlineMath === null) {
        let end = i;
        while (end < currentLine.length && currentLine[end] === '`') end += 1;
        const tickLen = end - i;
        const match = findClosingCodeSpan(lines, li, end, tickLen);
        if (match) {
          li = match.lineIdx;
          currentLine = lines[li];
          currentLineNo = li + 1;
          i = match.nextCharIdx;
          continue;
        }
        i = end;
        continue;
      }

      if (ch === '$') {
        let end = i;
        while (end < currentLine.length && currentLine[end] === '$') end += 1;
        const runLen = end - i;
        if (runLen >= 2) {
          if (openInlineMath === null) {
            openInlineMath = { len: runLen, line: currentLineNo, buffer: '' };
          } else if (runLen === openInlineMath.len) {
            if (JSX_COMPONENT_TAG_RE.test(openInlineMath.buffer)) {
              fail(openInlineMath.line);
            }
            openInlineMath = null;
          } else {
            openInlineMath.buffer += currentLine.slice(i, end);
          }
        } else if (openInlineMath !== null) {
          openInlineMath.buffer += '$';
        }
        i = end;
        continue;
      }

      if (openInlineMath !== null) {
        openInlineMath.buffer += ch;
      }
      i += 1;
    }
  }

  if (openFlowMath !== null) {
    fail(openFlowMath.line);
  }
  if (openInlineMath !== null) {
    fail(openInlineMath.line);
  }
}

/**
 * Shared remark plugin used identically by validation, rendering, and section parsing.
 * Keeps `remark-math` block `$$...$$` intact (`singleDollarTextMath: false`) and adds
 * strict Pandoc `tex_math_dollars` parsing for single-dollar `$...$` inline math before `remark-mdx`.
 */
export function remarkStrictMath(this: any): void {
  remarkMath.call(this, { singleDollarTextMath: false });
  const data = this.data() as {
    micromarkExtensions?: unknown[];
  };
  const micromarkExtensions =
    data.micromarkExtensions || (data.micromarkExtensions = []);
  micromarkExtensions.push({
    text: {
      36: strictSingleDollarMathConstruct,
    },
  });
}
