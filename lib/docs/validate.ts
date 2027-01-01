import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMdx from 'remark-mdx';
import { parse as parseYaml } from 'yaml';
import { DocsError } from '../errors';
import {
  MAX_MATH_EXPRESSIONS,
  assertBalancedDoubleDollarDelimiters,
  normalizeUnpairedDoubleDollarDelimiters,
  remarkStrictMath,
  restoreUnpairedDoubleDollarDelimiters,
} from './math-plugin';
import {
  MAX_OPENAPI_BLOCKS_PER_DOC,
  createOpenApiOutputBudget,
  validateOpenApiBlockInDocument,
  type OpenApiOutputBudget,
} from './openapi';
import { WRITE_PARSE_BUDGET_MS, withParseBudget } from './parse-budget';
import { isValidPageIcon, PAGE_ICON_MAX_LENGTH } from './page-icon';
import { checkPropertiesShape, parseDatabaseDefinition } from './database-schema';

export { MAX_MATH_EXPRESSIONS };

export const MAX_DOC_BYTES = 256 * 1024;
export const MAX_FRONTMATTER_BYTES = 64 * 1024;
/** Typesetting one expression grows faster than its length. */
export const MAX_MATH_LENGTH = 16_000;
/** Every row of a table is rendered at the width of its header. */
export const MAX_TABLE_CELLS = 50_000;
/** A reference repeats the address and title of its definition wherever it is used. */
export const MAX_REFERENCED_CHARS = 1024 * 1024;
/** Heading ids are read with a pattern whose cost grows with the square of the heading. */
export const MAX_HEADING_LENGTH = 4_000;
const MAX_DEPTH = 40;

export function containsNul(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (typeof value === 'string') return value.includes('\0');
  if (Array.isArray(value)) return value.some((item) => containsNul(item, depth + 1));
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key.includes('\0') || containsNul(entry, depth + 1)) return true;
    }
  }
  return false;
}

export function assertNoNul(value: unknown, label: string): void {
  if (containsNul(value)) {
    throw new DocsError('bad_request', `${label} must not contain NUL bytes`);
  }
}

/** Fumadocs components authors may use, with the string attributes each accepts. */
export const ALLOWED_COMPONENTS: Record<string, readonly string[]> = {
  Callout: ['title', 'type'],
  Cards: [],
  Card: ['title', 'href', 'description'],
  Steps: [],
  Step: [],
  Tabs: ['items', 'defaultValue', 'groupId'],
  Tab: ['value'],
  Accordions: ['type'],
  Accordion: ['title', 'id', 'value'],
  OpenAPI: ['title', 'defaultExpanded', 'spec'],
  Video: ['src', 'title'],
};

const urlAttributes = new Set(['href', 'src']);

export function isSafeUrl(url: string): boolean {
  const compact = url.replace(/[\u0000-\u0020]+/g, '');
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact)?.[1]?.toLowerCase();
  if (compact.startsWith('//') || compact.startsWith('/\\') || compact.startsWith('\\')) {
    return false;
  }
  return scheme === undefined || scheme === 'http' || scheme === 'https' || scheme === 'mailto';
}

/** An address a `<video>` may load: relative, http or https. */
export function isSafeMediaUrl(url: string): boolean {
  if (!url.trim() || !isSafeUrl(url)) return false;
  const compact = url.replace(/[\u0000-\u0020]+/g, '');
  return !/^mailto:/i.test(compact);
}

export interface MdNode {
  type: string;
  name?: string | null;
  value?: string;
  url?: string;
  depth?: number;
  lang?: string | null;
  meta?: string | null;
  attributes?: { type: string; name?: string; value?: unknown }[];
  children?: MdNode[];
  position?: { start: { line: number; offset?: number }; end: { line: number; offset?: number } };
}

export interface Frontmatter {
  title: string;
  description?: string;
  [key: string]: unknown;
}

export interface SplitDocument {
  /** raw YAML between the fences, without them */
  yaml: string;
  body: string;
}

const frontmatterPattern = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/;

export function splitFrontmatter(source: string): SplitDocument {
  const match = frontmatterPattern.exec(source);
  if (!match) return { yaml: '', body: source };
  return { yaml: match[1], body: source.slice(match[0].length) };
}

export function readFrontmatter(yaml: string): Record<string, unknown> {
  if (yaml.trim() === '') return {};
  if (Buffer.byteLength(yaml, 'utf8') > MAX_FRONTMATTER_BYTES) {
    throw new DocsError('invalid_content', `Frontmatter exceeds ${MAX_FRONTMATTER_BYTES / 1024} KiB`);
  }
  let data: unknown;
  try {
    data = parseYaml(yaml, { maxAliasCount: 0 });
  } catch (error) {
    throw new DocsError('invalid_content', `Frontmatter is not valid YAML: ${(error as Error).message}`);
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new DocsError('invalid_content', 'Frontmatter must be a YAML mapping');
  }
  return data as Record<string, unknown>;
}

export function checkFrontmatter(data: Record<string, unknown>): Frontmatter {
  assertNoNul(data, 'Frontmatter');
  if (typeof data.title !== 'string' || data.title.trim() === '') {
    throw new DocsError('invalid_content', 'Frontmatter needs a non-empty string "title"');
  }
  for (const key of ['description', 'icon']) {
    if (data[key] !== undefined && typeof data[key] !== 'string') {
      throw new DocsError('invalid_content', `Frontmatter "${key}" must be a string`);
    }
  }
  if (typeof data.icon === 'string' && !isValidPageIcon(data.icon)) {
    throw new DocsError(
      'invalid_content',
      `Frontmatter "icon" must be a non-empty string of at most ${PAGE_ICON_MAX_LENGTH} characters without control characters`,
    );
  }
  if (data.full !== undefined && typeof data.full !== 'boolean') {
    throw new DocsError('invalid_content', 'Frontmatter "full" must be true or false');
  }
  if (data.database !== undefined) {
    try {
      parseDatabaseDefinition(data.database);
    } catch (error) {
      throw new DocsError('invalid_content', `Frontmatter ${(error as Error).message}`);
    }
  }
  if (data.properties !== undefined) {
    const problem = checkPropertiesShape(data.properties);
    if (problem) throw new DocsError('invalid_content', problem);
  }
  return data as Frontmatter;
}

function reject(node: MdNode, reason: string, lineOffset: number): never {
  const line = node.position ? node.position.start.line + lineOffset : undefined;
  throw new DocsError('invalid_content', line ? `Line ${line}: ${reason}` : reason, line ? { line } : undefined);
}

/* No frontmatter plugin: it is split off first, so a second `---` block is checked like any content. */
const mdxParser = unified().use(remarkParse).use(remarkGfm).use(remarkStrictMath).use(remarkMdx).freeze();
const mdParser = unified().use(remarkParse).use(remarkGfm).use(remarkStrictMath).freeze();

/* A loop over the comments: a regular expression retries from every unclosed `<!--`. */
function isOnlyComments(html: string): boolean {
  const space = /\s*/y;
  for (let at = 0; ; ) {
    space.lastIndex = at;
    space.exec(html);
    at = space.lastIndex;
    if (at === html.length) return true;
    if (!html.startsWith('<!--', at) || html.startsWith('>', at + 4) || html.startsWith('->', at + 4)) return false;
    const close = html.indexOf('-->', at + 4);
    if (close < 0 || html.slice(at + 4, close).includes('--!>')) return false;
    at = close + 3;
  }
}

/** The text of the first heading below the page title, read line by line. */
export function firstSubheading(body: string): string | undefined {
  const text = /^#{2,6}[ \t]+([^ \t\r\n\u2028\u2029].*)/m.exec(body)?.[1];
  if (text === undefined) return undefined;
  let end = text.length;
  while (text[end - 1] === ' ' || text[end - 1] === '\t') end -= 1;
  return text.slice(0, end);
}

export function parseBody(body: string, format: 'md' | 'mdx'): MdNode {
  const parser = format === 'mdx' ? mdxParser : mdParser;
  const normalizedBody = normalizeUnpairedDoubleDollarDelimiters(body);
  try {
    const tree = parser.parse(normalizedBody) as unknown as MdNode;
    restoreUnpairedDoubleDollarDelimiters(tree);
    return tree;
  } catch (error) {
    const message = (error as { reason?: string; message: string }).reason ?? (error as Error).message;
    throw new DocsError(
      'invalid_content',
      `MDX syntax error: ${message}. Note that "<" and "{" must be escaped outside code.`,
    );
  }
}

interface CheckState {
  mathCount: number;
  openapiCount: number;
  openapiBudget: OpenApiOutputBudget;
}

function checkOpenApiBlock(node: MdNode, raw: string, lineOffset: number, outputBudget: OpenApiOutputBudget): void {
  try {
    validateOpenApiBlockInDocument(raw, outputBudget);
  } catch (error) {
    if (error instanceof DocsError) throw error;
    const line = node.position ? node.position.start.line + lineOffset : undefined;
    const message =
      error instanceof Error && error.message
        ? error.message
        : 'Unexpected OpenAPI validation failure';
    throw new DocsError(
      'bad_request',
      line
        ? `Line ${line}: OpenAPI block validation failed: ${message}`
        : `OpenAPI block validation failed: ${message}`,
      line ? { line } : undefined,
    );
  }
}

interface SizedNode {
  type: string;
  identifier?: string;
  url?: string;
  title?: string | null;
  align?: unknown[] | null;
  children?: unknown[];
}

/** Bounds what a small source can expand into when shown. */
export function assertRenderSize(tree: SizedNode): void {
  let cells = 0;
  const definitions = new Map<string, number>();
  const references: string[] = [];
  const visit = (node: SizedNode) => {
    if (node.type === 'table') cells += (node.align?.length ?? 0) * (node.children?.length ?? 0);
    if (node.type === 'heading' && plainText(node as MdNode).length > MAX_HEADING_LENGTH) {
      throw new DocsError(
        'invalid_content',
        `A heading exceeds ${MAX_HEADING_LENGTH} characters. A paragraph directly above "---" becomes a heading`,
      );
    }
    if (node.type === 'definition' && !definitions.has(node.identifier!)) {
      definitions.set(node.identifier!, (node.url?.length ?? 0) + (node.title?.length ?? 0));
    }
    if (node.type === 'linkReference' || node.type === 'imageReference') references.push(node.identifier!);
    for (const child of node.children ?? []) visit(child as SizedNode);
  };
  visit(tree);
  if (cells > MAX_TABLE_CELLS) {
    throw new DocsError('invalid_content', `Tables exceed ${MAX_TABLE_CELLS} cells in total`);
  }
  if (references.reduce((sum, name) => sum + (definitions.get(name) ?? 0), 0) > MAX_REFERENCED_CHARS) {
    throw new DocsError('invalid_content', 'Reference links expand to too much text, shorten the shared addresses');
  }
}

const plainText = (node: MdNode): string => node.value ?? (node.children ?? []).map(plainText).join('');

/** `parent` is the nearest enclosing component, as some components only render inside another. */
function checkNode(node: MdNode, depth: number, lineOffset: number, state: CheckState, parent?: MdNode) {
  if (depth > MAX_DEPTH) reject(node, 'content is nested too deeply', lineOffset);
  let enclosing = parent;
  const has = (target: MdNode | undefined, key: string) => target?.attributes?.some((item) => item.name === key);

  switch (node.type) {
    case 'math':
    case 'inlineMath': {
      if ((node.value?.length ?? 0) > MAX_MATH_LENGTH) {
        reject(node, `a math expression exceeds ${MAX_MATH_LENGTH} characters`, lineOffset);
      }
      /* Rendered server-side via KaTeX with trust: false (no JS/HTML execution). */
      state.mathCount += 1;
      if (state.mathCount > MAX_MATH_EXPRESSIONS) {
        const line = node.position ? node.position.start.line + lineOffset : undefined;
        throw new DocsError(
          'bad_request',
          line
            ? `Line ${line}: document exceeds maximum of ${MAX_MATH_EXPRESSIONS} math expressions`
            : `Document exceeds maximum of ${MAX_MATH_EXPRESSIONS} math expressions`,
          line ? { line, limit: MAX_MATH_EXPRESSIONS } : { limit: MAX_MATH_EXPRESSIONS },
        );
      }
      break;
    }
    case 'code': {
      const lang = node.lang?.trim().toLowerCase();
      if (lang === 'openapi') {
        state.openapiCount += 1;
        if (state.openapiCount > MAX_OPENAPI_BLOCKS_PER_DOC) {
          reject(
            node,
            `document exceeds maximum of ${MAX_OPENAPI_BLOCKS_PER_DOC} OpenAPI blocks`,
            lineOffset,
          );
        }
        checkOpenApiBlock(node, node.value ?? '', lineOffset, state.openapiBudget);
      }
      break;
    }
    case 'mdxjsEsm':
      reject(node, 'import/export statements are not allowed', lineOffset);
      break;
    case 'mdxFlowExpression':
    case 'mdxTextExpression':
      reject(node, 'JavaScript expressions and {comments} are not allowed', lineOffset);
      break;
    case 'html':
      if (!isOnlyComments(node.value ?? '')) {
        reject(node, 'raw HTML is not allowed', lineOffset);
      }
      break;
    case 'link':
    case 'image':
    case 'definition':
      if (node.url !== undefined && !isSafeUrl(node.url)) {
        reject(node, `unsafe URL "${node.url.slice(0, 80)}"`, lineOffset);
      }
      break;
    case 'mdxJsxFlowElement':
    case 'mdxJsxTextElement': {
      const name = node.name ?? '';
      if (!Object.hasOwn(ALLOWED_COMPONENTS, name)) {
        reject(node, `component <${name || '>'}> is not on the allow list`, lineOffset);
      }
      for (const attribute of node.attributes ?? []) {
        if (attribute.type !== 'mdxJsxAttribute') {
          reject(node, 'spread attributes are not allowed', lineOffset);
        }
        const key = attribute.name ?? '';
        if (!ALLOWED_COMPONENTS[name].includes(key)) {
          reject(node, `<${name}> does not accept the attribute "${key}"`, lineOffset);
        }
        if (typeof attribute.value !== 'string') {
          reject(node, `attribute "${key}" must be a quoted string, expressions are not allowed`, lineOffset);
        }
        if (urlAttributes.has(key) && !(key === 'src' ? isSafeMediaUrl : isSafeUrl)(attribute.value as string)) {
          reject(node, `unsafe URL in "${key}"`, lineOffset);
        }
      }
      if (name === 'Video' && !has(node, 'src')) {
        reject(node, '<Video> needs a "src"', lineOffset);
      }
      if (name === 'Tab') {
        if (parent?.name !== 'Tabs') reject(node, '<Tab> must be inside <Tabs>', lineOffset);
        if (!has(parent, 'items') && !has(node, 'value')) {
          reject(node, '<Tab> needs a "value" unless <Tabs> has "items"', lineOffset);
        }
      }
      if (name === 'Accordion') {
        if (parent?.name !== 'Accordions') reject(node, '<Accordion> must be inside <Accordions>', lineOffset);
        if (!has(node, 'title')) reject(node, '<Accordion> needs a "title"', lineOffset);
      }
      if (name === 'OpenAPI') {
        const specAttr = node.attributes?.find((item) => item.name === 'spec');
        if (specAttr && typeof specAttr.value === 'string') {
          state.openapiCount += 1;
          if (state.openapiCount > MAX_OPENAPI_BLOCKS_PER_DOC) {
            reject(
              node,
              `document exceeds maximum of ${MAX_OPENAPI_BLOCKS_PER_DOC} OpenAPI blocks`,
              lineOffset,
            );
          }
          checkOpenApiBlock(node, specAttr.value, lineOffset, state.openapiBudget);
        }
      }
      enclosing = node;
      break;
    }
  }
  for (const child of node.children ?? []) checkNode(child, depth + 1, lineOffset, state, enclosing);
}

/** Throws unless the whole file is safe to store and render. */
export function validateDocument(
  source: string,
  format: 'md' | 'mdx',
  budget: number = WRITE_PARSE_BUDGET_MS,
): { data: Frontmatter; body: string } {
  if (Buffer.byteLength(source, 'utf8') > MAX_DOC_BYTES) {
    throw new DocsError('invalid_content', `Document exceeds ${MAX_DOC_BYTES / 1024} KiB`);
  }
  assertNoNul(source, 'Document');
  const { yaml, body } = splitFrontmatter(source);
  const data = checkFrontmatter(readFrontmatter(yaml));
  const lineOffset = source.slice(0, source.length - body.length).split('\n').length - 1;
  /* Only the parsing is timed. Checking a large API description takes long for good reason and
     has limits of its own. */
  const tree = withParseBudget(budget, () => {
    assertBalancedDoubleDollarDelimiters(body, lineOffset);
    return parseBody(body, format);
  });
  checkNode(tree, 0, lineOffset, {
    mathCount: 0,
    openapiCount: 0,
    openapiBudget: createOpenApiOutputBudget(),
  });
  /* After the walk above, which refuses a tree too deep to recurse over. */
  assertRenderSize(tree);
  return { data, body };
}
