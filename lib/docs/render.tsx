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
import { getMDXComponents } from '@/components/mdx';
import { ALLOWED_COMPONENTS, isSafeUrl } from './validate';

interface AnyNode {
  type: string;
  name?: string | null;
  tagName?: string;
  url?: string;
  attributes?: { type: string; name?: string; value?: unknown }[];
  properties?: Record<string, unknown>;
  children?: AnyNode[];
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
    properties[key] = attribute.value;
  }
  return { type: 'element', tagName: name, properties, children };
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

export interface Rendered {
  body: ReactNode;
  toc: TOCItemType[];
}

/**
 * Markdown to React without compiling or evaluating anything: MDX is only parsed,
 * expressions and ESM are dropped, raw HTML is ignored.
 */
export async function renderMarkdown(source: string, format: 'md' | 'mdx'): Promise<Rendered> {
  let parser: any = unified().use(remarkParse).use(remarkGfm);
  if (format === 'mdx') parser = parser.use(remarkMdx);
  const processor: any = parser
    .use(remarkHeading)
    .use(remarkRehype, {
      handlers: {
        mdxJsxFlowElement: toComponent,
        mdxJsxTextElement: toComponent,
        mdxjsEsm: () => undefined,
        mdxFlowExpression: () => undefined,
        mdxTextExpression: () => undefined,
      },
    })
    .use(rehypeSafeUrls)
    .use(rehypeCode, { fallbackLanguage: 'text' });

  const vfile = new VFile({ value: source });
  const tree = await processor.run(processor.parse(vfile), vfile);
  const toc = ((vfile.data as { toc?: TOCItemType[] }).toc ?? []).map((item) => ({ ...item }));
  const body = toJsxRuntime(tree, {
    Fragment,
    jsx: jsx as any,
    jsxs: jsxs as any,
    components: getMDXComponents() as any,
  });
  return { body, toc };
}
