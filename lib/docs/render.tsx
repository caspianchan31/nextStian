import 'server-only';
import type { ReactNode } from 'react';
import { unified } from 'unified';
import { VFile } from 'vfile';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMdx from 'remark-mdx';
import remarkRehype from 'remark-rehype';
import { toJsxRuntime } from 'hast-util-to-jsx-runtime';
import { Fragment, jsx, jsxs } from 'react/jsx-runtime';
import { remarkHeading } from 'fumadocs-core/mdx-plugins/remark-heading';
import { rehypeCode } from 'fumadocs-core/mdx-plugins/rehype-code';
import type { TOCItemType } from 'fumadocs-core/toc';
import katex from 'katex';
import { getMDXComponents } from '@/components/mdx';
import {
  MAX_MATH_EXPRESSIONS,
  normalizeUnpairedDoubleDollarDelimiters,
  remarkStrictMath,
  restoreUnpairedDoubleDollarDelimiters,
} from './math-plugin';
import {
  MAX_OPENAPI_BLOCKS_PER_DOC,
  createOpenApiOutputBudget,
  createOpenApiServerRenderBudget,
  planOpenApiServerRender,
  safeParseOpenApiSpec,
} from './openapi';
import { READ_PARSE_BUDGET_MS, withParseBudget } from './parse-budget';
import { limitRender } from './render-limit';
import { ALLOWED_COMPONENTS, MAX_MATH_LENGTH, assertRenderSize, isSafeMediaUrl, isSafeUrl } from './validate';

interface AnyNode {
  type: string;
  name?: string | null;
  tagName?: string;
  value?: string;
  url?: string;
  attributes?: { type: string; name?: string; value?: unknown }[];
  properties?: Record<string, unknown>;
  children?: AnyNode[];
  position?: { start?: { offset?: number }; end?: { offset?: number } };
}

const KATEX_SAFE_OPTIONS = {
  throwOnError: false,
  strict: 'warn' as const,
  trust: false,
  maxExpand: 1000,
  maxSize: 50,
};

/** Server-rendered math HTML per document; formulas past it are shown as source. */
export const MAX_MATH_SERVER_HTML_BYTES = 2 * 1024 * 1024;
/** User macros let a short formula expand to any size, so they are never passed to KaTeX. */
const MATH_MACRO_DEFINITION_RE = /\\(?:(?:g|e|x)?def|(?:re)?newcommand|providecommand|let|futurelet|global|long)(?![a-zA-Z])/;

/**
 * Renders LaTeX on the server with `trust: false` so dangerous commands
 * (`\href`, `\url`, `\htmlData`, `\htmlClass`, `\htmlStyle`, `\includegraphics`)
 * are strictly blocked and cannot emit clickable links or attributes.
 */
function renderKatexHtml(latex: string, displayMode: boolean): string {
  const rendered = katex.renderToString(latex, {
    ...KATEX_SAFE_OPTIONS,
    displayMode,
  });
  // Strip raw TeX <annotation> echoes so rejected untrusted commands never leak
  // raw payloads like `javascript:` into the rendered HTML.
  return rendered.replace(/<annotation\b[^>]*>[\s\S]*?<\/annotation>/gi, '');
}

/**
 * Promotes standalone single-line `$$...$$` paragraphs into block `math` nodes
 * so both single-line `$$P(x) = \frac{1}{n}$$` and multi-line `$$\n...\n$$`
 * render as display math containers without invalid `<div>` inside `<p>`.
 */
function remarkPromoteSingleLineDisplayMath(source: string) {
  return () => (tree: AnyNode) => {
    const visit = (parent: AnyNode) => {
      if (!Array.isArray(parent.children)) return;
      for (let i = 0; i < parent.children.length; i += 1) {
        const node = parent.children[i];
        if (
          node.type === 'paragraph' &&
          Array.isArray(node.children) &&
          node.children.length === 1 &&
          node.children[0].type === 'inlineMath'
        ) {
          const mathChild = node.children[0];
          const start = mathChild.position?.start?.offset;
          const end = mathChild.position?.end?.offset;
          if (typeof start === 'number' && typeof end === 'number') {
            const raw = source.slice(start, end);
            if (raw.length >= 4 && raw.startsWith('$$') && raw.endsWith('$$')) {
              parent.children[i] = {
                type: 'math',
                value: mathChild.value ?? '',
                position: node.position,
              };
              continue;
            }
          }
        }
        visit(node);
      }
    };
    visit(tree);
  };
}

/** Keeps only allow listed components and string attributes, whatever is on disk. */
function toComponent(state: { all: (node: any) => any[] }, node: AnyNode) {
  const name = node.name ?? '';
  const children = state.all(node);
  if (!Object.hasOwn(ALLOWED_COMPONENTS, name)) {
    return { type: 'element', tagName: 'span', properties: {}, children };
  }
  const properties: Record<string, string> = {};
  for (const attribute of node.attributes ?? []) {
    const key = attribute.name ?? '';
    if (attribute.type !== 'mdxJsxAttribute' || typeof attribute.value !== 'string') continue;
    if (!ALLOWED_COMPONENTS[name].includes(key)) continue;
    if (key === 'href' && !isSafeUrl(attribute.value)) continue;
    if (key === 'src' && !isSafeMediaUrl(attribute.value)) continue;
    properties[key] = attribute.value;
  }
  return { type: 'element', tagName: name, properties, children };
}

function createMathHandlers() {
  let renderedCount = 0;
  let remainingBytes = MAX_MATH_SERVER_HTML_BYTES;

  /** Returns `undefined` when the formula must be shown as source instead. */
  const render = (latex: string, displayMode: boolean): string | undefined => {
    renderedCount += 1;
    if (renderedCount > MAX_MATH_EXPRESSIONS || remainingBytes <= 0) return undefined;
    if (latex.length > MAX_MATH_LENGTH || MATH_MACRO_DEFINITION_RE.test(latex)) return undefined;
    const html = renderKatexHtml(latex, displayMode);
    const bytes = Buffer.byteLength(html, 'utf8');
    if (bytes > remainingBytes) {
      remainingBytes = 0;
      return undefined;
    }
    remainingBytes -= bytes;
    return html;
  };

  return {
    math(_state: unknown, node: AnyNode) {
      const raw = node.value ?? '';
      const html = render(raw, true);
      if (html === undefined) {
        return {
          type: 'element',
          tagName: 'pre',
          properties: { className: ['nextstian-math-fallback'] },
          children: [{ type: 'text', value: `$$\n${raw}\n$$` }],
        };
      }
      return {
        type: 'element',
        tagName: 'NextstianMathBlock',
        properties: { html },
        children: [],
      };
    },
    inlineMath(_state: unknown, node: AnyNode) {
      const raw = node.value ?? '';
      const html = render(raw, false);
      if (html === undefined) {
        return {
          type: 'element',
          tagName: 'span',
          properties: { className: ['nextstian-math-fallback'] },
          children: [{ type: 'text', value: `$${raw}$` }],
        };
      }
      return {
        type: 'element',
        tagName: 'NextstianMathInline',
        properties: { html },
        children: [],
      };
    },
  };
}

function extractText(node: AnyNode): string {
  if (node.type === 'text') return node.value ?? '';
  if (!Array.isArray(node.children)) return '';
  return node.children.map(extractText).join('');
}

function hasLanguageClass(className: unknown, language: string): boolean {
  const expected = `language-${language}`;
  if (Array.isArray(className)) {
    return className.some((item) => typeof item === 'string' && item.toLowerCase() === expected);
  }
  if (typeof className === 'string') {
    return className
      .split(/\s+/)
      .some((item) => item.toLowerCase() === expected);
  }
  return false;
}

function isFencedCodeElement(node: AnyNode, language: string): boolean {
  return (
    node.type === 'element' &&
    node.tagName === 'pre' &&
    Array.isArray(node.children) &&
    node.children.length === 1 &&
    node.children[0].type === 'element' &&
    node.children[0].tagName === 'code' &&
    hasLanguageClass(node.children[0].properties?.className, language)
  );
}

/** Intercepts fenced ` ```mermaid ` blocks before Shiki runs and maps them to `<MermaidBlock />`. */
function rehypeMermaidBlocks() {
  return (tree: AnyNode) => {
    const visit = (parent: AnyNode) => {
      if (!Array.isArray(parent.children)) return;
      for (let i = 0; i < parent.children.length; i += 1) {
        const node = parent.children[i];
        if (isFencedCodeElement(node, 'mermaid')) {
          const code = extractText(node.children![0]).replace(/\r?\n$/, '');
          parent.children[i] = {
            type: 'element',
            tagName: 'MermaidBlock',
            properties: { code },
            children: [],
          };
          continue;
        }
        visit(node);
      }
    };
    visit(tree);
  };
}

/**
 * Intercepts fenced ` ```openapi ` blocks and `<OpenAPI>` wrappers before Shiki runs
 * and maps them to `<OpenAPIBlock />` (capped at `MAX_OPENAPI_BLOCKS_PER_DOC` per document).
 * Large blocks are only partly server-rendered so concurrent reads stay within the heap.
 */
function rehypeOpenApiBlocks() {
  return (tree: AnyNode) => {
    let blockCount = 0;
    const outputBudget = createOpenApiOutputBudget();
    const serverBudget = createOpenApiServerRenderBudget();
    const makeOpenApiProps = (spec: string, extra: { title?: string; defaultExpanded?: boolean } = {}) => {
      const parsed = safeParseOpenApiSpec(spec, outputBudget);
      const serverOperations = parsed.ok
        ? planOpenApiServerRender(parsed.spec, extra.defaultExpanded, serverBudget)
        : undefined;
      return {
        spec,
        ...(parsed.ok ? {} : { parseError: parsed.error }),
        ...(serverOperations === undefined ? {} : { serverOperations }),
        ...extra,
      };
    };

    const visit = (parent: AnyNode) => {
      if (!Array.isArray(parent.children)) return;
      for (let i = 0; i < parent.children.length; i += 1) {
        const node = parent.children[i];

        if (node.type === 'element' && node.tagName === 'OpenAPI') {
          const title = typeof node.properties?.title === 'string' ? node.properties.title : undefined;
          const defaultExpandedAttr =
            typeof node.properties?.defaultExpanded === 'string'
              ? node.properties.defaultExpanded
              : undefined;
          const defaultExpanded =
            defaultExpandedAttr === 'true'
              ? true
              : defaultExpandedAttr === 'false'
                ? false
                : undefined;

          if (typeof node.properties?.spec === 'string') {
            if (blockCount < MAX_OPENAPI_BLOCKS_PER_DOC) {
              blockCount += 1;
              parent.children[i] = {
                type: 'element',
                tagName: 'OpenAPIBlock',
                properties: makeOpenApiProps(node.properties.spec, {
                  ...(title !== undefined ? { title } : {}),
                  ...(defaultExpanded !== undefined ? { defaultExpanded } : {}),
                }),
                children: [],
              };
            } else {
              parent.children[i] = {
                type: 'element',
                tagName: 'OpenAPIBlock',
                properties: {
                  spec: node.properties.spec,
                  serverOperations: 0,
                  ...(title !== undefined ? { title } : {}),
                  ...(defaultExpanded !== undefined ? { defaultExpanded } : {}),
                },
                children: [],
              };
            }
            continue;
          }

          const significantChildren = (node.children ?? []).filter(
            (child) => !(child.type === 'text' && (child.value ?? '').trim() === ''),
          );
          if (
            significantChildren.length === 1 &&
            isFencedCodeElement(significantChildren[0], 'openapi')
          ) {
            if (blockCount < MAX_OPENAPI_BLOCKS_PER_DOC) {
              blockCount += 1;
              const spec = extractText(significantChildren[0].children![0]).replace(/\r?\n$/, '');
              parent.children[i] = {
                type: 'element',
                tagName: 'OpenAPIBlock',
                properties: makeOpenApiProps(spec, {
                  ...(title !== undefined ? { title } : {}),
                  ...(defaultExpanded !== undefined ? { defaultExpanded } : {}),
                }),
                children: [],
              };
              continue;
            }
          }
          visit(node);
          continue;
        }

        if (isFencedCodeElement(node, 'openapi')) {
          if (blockCount < MAX_OPENAPI_BLOCKS_PER_DOC) {
            blockCount += 1;
            const spec = extractText(node.children![0]).replace(/\r?\n$/, '');
            parent.children[i] = {
              type: 'element',
              tagName: 'OpenAPIBlock',
              properties: makeOpenApiProps(spec),
              children: [],
            };
            continue;
          }
        }

        visit(node);
      }
    };

    visit(tree);
  };
}

function rehypeSafeUrls() {
  return (tree: AnyNode) => {
    const visit = (node: AnyNode) => {
      for (const key of ['href', 'src']) {
        const value = node.properties?.[key];
        if (typeof value === 'string' && !isSafeUrl(value)) delete node.properties![key];
      }
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

function NextstianMathBlock({ html }: { html?: string }) {
  if (!html) return null;
  return (
    <div
      className="nextstian-math-block"
      data-math-display="true"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

function NextstianMathInline({ html }: { html?: string }) {
  if (!html) return null;
  return (
    <span
      className="nextstian-math-inline"
      data-math-inline="true"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

export interface Rendered {
  body: ReactNode;
  toc: TOCItemType[];
}

/**
 * Markdown to React without compiling or evaluating anything: MDX is only parsed,
 * expressions and ESM are dropped, raw HTML is ignored, math is rendered via KaTeX
 * (`trust: false`), and Mermaid fences render via `<MermaidBlock />` (`securityLevel: 'strict'`).
 */
export function renderMarkdown(source: string, format: 'md' | 'mdx'): Promise<Rendered> {
  return limitRender(() => runPipeline(source, format));
}

async function runPipeline(source: string, format: 'md' | 'mdx'): Promise<Rendered> {
  const mathHandlers = createMathHandlers();
  const normalizedSource = normalizeUnpairedDoubleDollarDelimiters(source);
  let parser: any = unified().use(remarkParse).use(remarkGfm).use(remarkStrictMath);
  if (format === 'mdx') parser = parser.use(remarkMdx);
  const processor: any = parser
    .use(remarkPromoteSingleLineDisplayMath(normalizedSource))
    .use(() => (tree: AnyNode) => restoreUnpairedDoubleDollarDelimiters(tree))
    .use(() => (tree: AnyNode) => assertRenderSize(tree))
    .use(remarkHeading)
    .use(remarkRehype, {
      handlers: {
        math: mathHandlers.math,
        inlineMath: mathHandlers.inlineMath,
        mdxJsxFlowElement: toComponent,
        mdxJsxTextElement: toComponent,
        mdxjsEsm: () => undefined,
        mdxFlowExpression: () => undefined,
        mdxTextExpression: () => undefined,
      },
    })
    .use(rehypeSafeUrls)
    .use(rehypeMermaidBlocks)
    .use(rehypeOpenApiBlocks)
    .use(rehypeCode, { fallbackLanguage: 'text' });

  const vfile = new VFile({ value: normalizedSource });
  const parsed = withParseBudget(READ_PARSE_BUDGET_MS, () => processor.parse(vfile), `render ${format}\n${source}`);
  const tree = await processor.run(parsed, vfile);
  const toc = ((vfile.data as { toc?: TOCItemType[] }).toc ?? []).map((item) => ({ ...item }));
  const body = toJsxRuntime(tree, {
    Fragment,
    jsx: jsx as any,
    jsxs: jsxs as any,
    components: {
      ...getMDXComponents(),
      NextstianMathBlock,
      NextstianMathInline,
    } as any,
  });
  return { body, toc };
}
