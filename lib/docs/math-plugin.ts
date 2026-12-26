import remarkMath from 'remark-math';

/** Hard per-document cap on total math expressions (`math` + `inlineMath`) to prevent rendering DoS. */
export const MAX_MATH_EXPRESSIONS = 250;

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

function isTagStartChar(code: Code): boolean {
  return (
    code !== null &&
    ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 47)
  );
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
 * - Content: non-empty, no blank lines, no backticks (inline code), and must not cross
 *   MDX/HTML tag openings (`<[A-Za-z/]`, while keeping math comparisons like `$a < b$` and `$x > 0$`).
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
    let sawLt = false;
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
      if (sawLt) {
        sawLt = false;
        if (isTagStartChar(code)) {
          return nok(code);
        }
      }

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
      } else if (code === 60) {
        sawLt = true;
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
