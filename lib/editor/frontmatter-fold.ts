import { parse as parseYaml } from 'yaml';

/* The block must end in a line break, so text typed after it can never join the closing `---`. */
const FOLDABLE_HEADER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;

/**
 * The frontmatter block the source box may hide, exactly as it is in `source`, or null. A block that is
 * missing, unterminated or not a readable YAML mapping is never hidden, so a broken header stays in sight.
 */
export function foldableFrontmatter(source: string): string | null {
  const match = FOLDABLE_HEADER.exec(source);
  if (!match) return null;
  try {
    const value: unknown = parseYaml(match[1], { maxAliasCount: 0 });
    if (value !== null && (typeof value !== 'object' || Array.isArray(value))) return null;
  } catch {
    return null;
  }
  return match[0];
}

/** Number of lines the hidden prefix spans, so the gutter keeps counting real lines. */
export const hiddenLineCount = (hidden: string) => (hidden ? hidden.split('\n').length - 1 : 0);
