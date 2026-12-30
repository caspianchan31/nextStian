import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { buildPlaygroundTemplate } from '@/components/playground';
import {
  getProposalDiffOriginal,
  isProposalTargetDeleted,
  isProposalVersionMismatch,
} from '@/components/proposals-view';
import type { ProposalDetail } from '@/lib/client/proposals';
import { DocsError } from '@/lib/errors';
import { MAX_MATH_EXPRESSIONS, UNCLOSED_OR_CROSS_COMPONENT_MATH_MESSAGE } from '@/lib/docs/math-plugin';
import { MAX_MATH_SERVER_HTML_BYTES, renderMarkdown } from '@/lib/docs/render';
import { listSections } from '@/lib/docs/sections';
import { isSafeUrl, validateDocument } from '@/lib/docs/validate';

const page = (body: string) => `---\ntitle: Math & Mermaid Test\n---\n\n${body}\n`;

async function renderHtml(body: string, format: 'md' | 'mdx' = 'mdx'): Promise<string> {
  const { body: node } = await renderMarkdown(body, format);
  return renderToStaticMarkup(node);
}

describe('v0.4 KaTeX math validation & SSR rendering', () => {
  it('shows formulas with macro definitions as source and keeps the rest rendered', async () => {
    const definitions = ['\\def\\a{x}\\a', '\\gdef\\a{x}\\a', '\\newcommand{\\a}{x}\\a', '\\let\\a=x \\a'];
    for (const latex of definitions) {
      const html = await renderHtml(`$$\n${latex}\n$$\n\n$\\leq x$`);
      expect(html).toContain('nextstian-math-fallback');
      expect(html).not.toContain('katex-display');
      expect(html).toContain('data-math-inline');
    }
  });

  it('bounds the server-rendered math output of a whole document', async () => {
    const latex = '\\sqrt{x}+'.repeat(100);
    const source = Array.from({ length: MAX_MATH_EXPRESSIONS }, () => `$$\n${latex}y\n$$`).join('\n\n');
    const html = await renderHtml(source);
    expect(html).toContain('katex-display');
    expect(html).toContain('nextstian-math-fallback');
    expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(MAX_MATH_SERVER_HTML_BYTES + 1024 * 1024);
  });

  it('validates and renders inline math $O(\\log n)$ and display math $$P(x) = \\frac{1}{n}$$ with braces', async () => {
    const body = [
      '## Consistency Model',
      '',
      'When the concurrency window $\\Delta t$ shrinks, verification remains $O(\\log n)$ with $x_{i}^{2}$.',
      '',
      '$$P(x) = \\frac{1}{n}$$',
      '',
      '$$',
      'P(\\text{conflict}) = 1 - \\prod_{i=1}^{k} \\left(1 - \\frac{\\lambda_i \\Delta t}{N}\\right)',
      '$$',
    ].join('\n');

    expect(() => validateDocument(page(body), 'mdx')).not.toThrow();
    expect(() => validateDocument(page(body), 'md')).not.toThrow();

    const html = await renderHtml(body, 'mdx');
    expect(html).toContain('class="katex"');
    expect(html).toContain('class="katex-display"');
    expect(html).toContain('nextstian-math-block');
    expect(html).toContain('nextstian-math-inline');
    // Display block must not be wrapped inside <p>
    expect(html).not.toMatch(/<p>\s*<div class="nextstian-math-block"/);
  });

  it('renders single-line $$...$$ as display math and $...$ as inline math', async () => {
    const inlineHtml = await renderHtml('Inline $O(\\log n)$ value', 'mdx');
    expect(inlineHtml).toContain('nextstian-math-inline');
    expect(inlineHtml).toContain('class="katex"');
    expect(inlineHtml).not.toContain('class="katex-display"');

    const blockHtml = await renderHtml('$$P(x) = \\frac{1}{n}$$', 'mdx');
    expect(blockHtml).toContain('nextstian-math-block');
    expect(blockHtml).toContain('class="katex-display"');
  });

  it('validates and renders strict Pandoc inline math including comparisons $a < b$, $x > 0$, and no-space $i<n$, $a<b$, $0<x<1$', async () => {
    const body = 'Valid: $O(\\log n)$, $x^2$, $P(x) = \\frac{1}{n}$, $a < b$, and $x > 0$.';
    expect(() => validateDocument(page(body), 'mdx')).not.toThrow();
    expect(() => validateDocument(page(body), 'md')).not.toThrow();

    const html = await renderHtml(body, 'mdx');
    const inlineMatches = html.match(/nextstian-math-inline/g) ?? [];
    expect(inlineMatches).toHaveLength(5);
    expect(html).toContain('class="katex"');

    // v0.5 P2: no-space less-than comparisons must work in both .md and .mdx without JSX errors
    const noSpaceBody = [
      'Loop invariant $i<n$, ordering $a<b$, bounds $0<x$ and $0<x<1$.',
      '',
      '<Callout title="Bounds">Ensure $i<n$ and $0<x<1$ before indexing.</Callout>',
    ].join('\n');

    expect(() => validateDocument(page(noSpaceBody), 'mdx')).not.toThrow();
    const mdxHtml = await renderHtml(noSpaceBody, 'mdx');
    expect((mdxHtml.match(/nextstian-math-inline/g) ?? []).length).toBe(6);
    expect(mdxHtml).toContain('class="katex"');
    expect(mdxHtml).not.toContain('&lt;Callout');

    const mdOnlyBody = 'Pure md comparisons: $i<n$, $a<b$, $0<x$, and $0<x<1$.';
    expect(() => validateDocument(page(mdOnlyBody), 'md')).not.toThrow();
    const mdHtml = await renderHtml(mdOnlyBody, 'md');
    expect((mdHtml.match(/nextstian-math-inline/g) ?? []).length).toBe(4);
    expect(mdHtml).toContain('class="katex"');
  });

  it('keeps currency and shell variables as plain text without triggering KaTeX', async () => {
    const cases = [
      'Costs $5 and $10',
      'Set $HOME and $PATH',
      'Range is $5-$10 per seat',
      'Inline code $a `code` b$ stays plain',
      'Leading space $ x$ stays plain',
      'Trailing space $x $ stays plain',
      'Digit after close $a$5 stays plain',
      'Escaped open \\$x$ stays plain',
      'Escaped close $x\\$ stays plain',
      'Blank line\n\n$a\n\nb$ stays plain',
    ];

    for (const body of cases) {
      expect(() => validateDocument(page(body), 'mdx')).not.toThrow();
      expect(() => validateDocument(page(body), 'md')).not.toThrow();
      const html = await renderHtml(body, 'mdx');
      expect(html).not.toContain('class="katex"');
      expect(html).not.toContain('nextstian-math-inline');
    }

    // Escaped dollar inside math and escaped backslash before closing dollar still parse cleanly
    const escapedInside = 'Price $\\$5$ and line break $a\\\\$ work.';
    expect(() => validateDocument(page(escapedInside), 'mdx')).not.toThrow();
    const escapedHtml = await renderHtml(escapedInside, 'mdx');
    expect((escapedHtml.match(/nextstian-math-inline/g) ?? []).length).toBe(2);
  });

  it('never spans across MDX <Callout> tags and keeps Callout rendering intact (zero 422)', async () => {
    const cases = [
      'From $5 <Callout title="x">to $10</Callout>',
      'From $a <Callout title="x">to$b</Callout>',
    ];

    for (const body of cases) {
      expect(() => validateDocument(page(body), 'mdx')).not.toThrow();
      const html = await renderHtml(body, 'mdx');
      expect(html).not.toContain('class="katex"');
      expect(html).not.toContain('nextstian-math-inline');
      expect(html).toContain('x');
      expect(html).toContain('to');
      // Callout renders its container rather than failing MDX validation or leaking raw tags
      expect(html).not.toContain('&lt;Callout');
    }

    // Complete HTML tags or comments inside $...$ also back off so raw HTML is still caught by validation
    expect(() => validateDocument(page('Text $a <b>c$'), 'mdx')).toThrow();
    expect(() => validateDocument(page('Text $x <br/> y$'), 'mdx')).toThrow();
  });

  it('keeps unpaired $$ as text while rejecting cross-component paired math', async () => {
    const legacyCases = [
      'Unclosed block:\n\n$$\nx^2 + 1',
      'Odd delimiters:\n\n$$\na = 1\n$$\n\n$$\nb = 2',
      'Unclosed inline $$100 per seat',
      'Split across blank line $$100\n\nNext paragraph $$200',
    ];

    for (const body of legacyCases) {
      expect(() => validateDocument(page(body), 'mdx')).not.toThrow();
    }

    const badCases = [
      '$$\na + b\n<Callout title="x">\nc + d\n$$\n</Callout>',
      '<Callout title="x">\n$$\na + b\n</Callout>\n$$',
      'From $$a <Callout title="x">to$$b</Callout>',
    ];

    for (const body of badCases) {
      let caught: unknown;
      try {
        validateDocument(page(body), 'mdx');
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DocsError);
      expect((caught as DocsError).code).toBe('bad_request');
      expect((caught as DocsError).status).toBe(400);
      expect((caught as DocsError).message).toBe(UNCLOSED_OR_CROSS_COMPONENT_MATH_MESSAGE);
    }

    const legacyWithHeading = 'Legacy marker:\n\n$$\n\n## Following section\n\nText remains in the next section.';
    expect(() => validateDocument(page(legacyWithHeading), 'mdx')).not.toThrow();
    const rendered = await renderMarkdown(legacyWithHeading, 'mdx');
    expect(rendered.toc.map((item) => item.title)).toContain('Following section');
    expect(renderToStaticMarkup(rendered.body)).toContain('Following section');

    // Bare $$ inside fenced code blocks, tilde fences, inline backticks, escaped \$, or cleanly inside <Callout> must pass
    const validCases = [
      '```tex\n$$\n\\frac{1}{2}\n```',
      '~~~\n$$ unclosed in tilde fence\n~~~',
      'Use `$$` or `` `$$` `` in Markdown docs.',
      'Escape literal dollars as \\$\\$ or \\$$ safely.',
      '<Callout title="Formula">\n$$\nE = mc^2\n$$\n</Callout>',
      '$$\na < b \\text{ and } c > d\n$$',
    ];

    for (const body of validCases) {
      expect(() => validateDocument(page(body), 'mdx')).not.toThrow();
    }
  });

  it('keeps unpaired $$ in quotes and list containers as text without losing headings', async () => {
    const body = [
      '- $$ list marker',
      '> $$ quote marker',
      '1. $$ ordered marker',
      '- parent item',
      '  - $$ nested marker',
      '> - $$ quoted list',
      '',
      '<Tabs items="tab-1">',
      '<Tab value="tab-1">',
      '- $$ tab list',
      '</Tab>',
      '</Tabs>',
      '',
      '## Following container section',
      '',
      'The following section remains reachable.',
    ].join('\n');

    expect(() => validateDocument(page(body), 'mdx')).not.toThrow();
    const html = await renderHtml(body, 'mdx');
    expect(html).toContain('$$ list marker');
    expect(html).toContain('$$ quote marker');
    expect(html).toContain('$$ ordered marker');
    expect(html).toContain('$$ nested marker');
    expect(html).toContain('$$ quoted list');
    expect(html).toContain('$$ tab list');
    expect(html).not.toContain('nextstian-math-block');
    const rendered = await renderMarkdown(body, 'mdx');
    expect(rendered.toc.map((item) => item.title)).toContain('Following container section');
  });

  it('keeps valid paired $$ math blocks inside list and quote containers', async () => {
    const body = [
      '- $$',
      '  x + y',
      '  $$',
      '',
      '> $$',
      '> a + b',
      '> $$',
    ].join('\n');

    expect(() => validateDocument(page(body), 'mdx')).not.toThrow();
    const html = await renderHtml(body, 'mdx');
    expect((html.match(/nextstian-math-block/g) ?? []).length).toBe(2);
  });

  it('renders legacy >250 math docs without 500 and allows saving once trimmed to <=250', async () => {
    const legacy260 = Array.from({ length: 260 }, (_, i) => `$y_{${i}}$`).join(' ');
    expect(() => validateDocument(page(legacy260), 'mdx')).toThrow(DocsError);

    const html = await renderHtml(legacy260, 'mdx');
    expect((html.match(/nextstian-math-inline/g) ?? []).length).toBe(250);
    expect((html.match(/nextstian-math-fallback/g) ?? []).length).toBe(10);

    // Trimming the legacy doc down to 250 expressions saves cleanly with zero lockout
    const trimmed250 = Array.from({ length: 250 }, (_, i) => `$y_{${i}}$`).join(' ');
    expect(() => validateDocument(page(trimmed250), 'mdx')).not.toThrow();
  });

  it('aligns heading outline text and anchor IDs for headings containing math without collisions', async () => {
    const body = [
      '## 复杂度 $O(n)$',
      '',
      'Linear scan.',
      '',
      '## 复杂度 $O(n^2)$',
      '',
      'Quadratic scan.',
    ].join('\n');

    expect(() => validateDocument(page(body), 'mdx')).not.toThrow();

    const sections = listSections(body, 'mdx');
    expect(sections).toHaveLength(2);
    expect(sections[0].title).toBe('复杂度 O(n)');
    expect(sections[1].title).toBe('复杂度 O(n^2)');
    expect(sections[0].id).not.toBe(sections[1].id);

    const rendered = await renderMarkdown(body, 'mdx');
    const html = renderToStaticMarkup(rendered.body);

    expect(rendered.toc).toHaveLength(2);
    expect(rendered.toc[0].title).toBe(sections[0].title);
    expect(rendered.toc[1].title).toBe(sections[1].title);
    expect(rendered.toc[0].url).toBe(`#${sections[0].id}`);
    expect(rendered.toc[1].url).toBe(`#${sections[1].id}`);

    expect(html).toContain(`id="${sections[0].id}"`);
    expect(html).toContain(`id="${sections[1].id}"`);
  });

  it('enforces MAX_MATH_EXPRESSIONS = 250 in validation (HTTP 400) and falls back to plain text in renderer', async () => {
    expect(MAX_MATH_EXPRESSIONS).toBe(250);

    const exactly250 = Array.from({ length: 250 }, (_, i) => `$x_{${i}}$`).join(' ');
    expect(() => validateDocument(page(exactly250), 'mdx')).not.toThrow();

    const tooMany = Array.from({ length: 251 }, (_, i) => `$x_{${i}}$`).join(' ');
    let caught: unknown;
    try {
      validateDocument(page(tooMany), 'mdx');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DocsError);
    expect((caught as DocsError).code).toBe('bad_request');
    expect((caught as DocsError).status).toBe(400);

    // Renderer fallback cap: renders first 250 via KaTeX and falls back to plain text for #251+
    const html = await renderHtml(tooMany, 'mdx');
    const katexCount = (html.match(/nextstian-math-inline/g) ?? []).length;
    const fallbackCount = (html.match(/nextstian-math-fallback/g) ?? []).length;
    expect(katexCount).toBe(250);
    expect(fallbackCount).toBe(1);
    expect(html).toContain('$x_{250}$');

    // Mixed inline (250) + block (1) = 251 is also rejected with HTTP 400 and falls back in renderer
    const mixed251 = `${exactly250}\n\n$$\ny = 1\n$$`;
    expect(() => validateDocument(page(mixed251), 'mdx')).toThrow(/maximum of 250/);
    const mixedHtml = await renderHtml(mixed251, 'mdx');
    expect((mixedHtml.match(/nextstian-math-inline/g) ?? []).length).toBe(250);
    expect(mixedHtml).toContain('nextstian-math-fallback');
    expect(mixedHtml).not.toContain('nextstian-math-block');
  });
});

describe('v0.4 security adversarial 1: MDX sandbox zero regression', () => {
  it.each([
    '{process.env.SECRET}',
    'text {1 + 1} text',
    '{globalThis}',
    '$a$ {process.env.SECRET} $b$',
    '$ {process.env.SECRET}',
    "import fs from 'fs'",
    'export const leak = 1',
    '<script>alert(1)</script>',
    '<iframe src="https://evil.com"></iframe>',
    '<Callout onClick="alert(1)">x</Callout>',
    '<NextstianMathBlock html="<script>alert(1)</script>" />',
    '<MermaidBlock code="flowchart LR\nA-->B" />',
  ])('blocks malicious MDX payload %j', (payload) => {
    expect(() => validateDocument(page(payload), 'mdx')).toThrow();
  });

  it.each([
    '<script>alert(1)</script>',
    '<iframe src="https://evil.com"></iframe>',
    '<img src="x" onerror="alert(1)" />',
  ])('blocks raw HTML payload %j in .md files', (payload) => {
    expect(() => validateDocument(page(payload), 'md')).toThrow();
  });

  it('neutralizes spoofed internal math/mermaid JSX tags even if renderMarkdown is called directly', async () => {
    const html = await renderHtml(
      '<NextstianMathBlock html="<script>alert(1)</script>" />\n\n<MermaidBlock code="graph TD; A-->B" />',
      'mdx',
    );
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('data-mermaid-block');
    expect(html).not.toContain('data-math-display');
  });
});

describe('v0.4 security adversarial 2: KaTeX trust: false enforcement', () => {
  it('blocks \\href{javascript:...} and \\htmlData{xss=1}{x} with zero javascript:/href=/data-xss output', async () => {
    const hrefHtml = await renderHtml('$\\href{javascript:alert(1)}{click}$', 'mdx');
    expect(hrefHtml.toLowerCase()).not.toContain('javascript:');
    expect(hrefHtml.toLowerCase()).not.toContain('href=');
    expect(hrefHtml.toLowerCase()).not.toContain('<a ');

    const htmlDataOut = await renderHtml('$$\\htmlData{xss=1}{x}$$', 'mdx');
    expect(htmlDataOut.toLowerCase()).not.toContain('data-xss');
    expect(htmlDataOut.toLowerCase()).not.toContain('xss=1');
  });

  it('blocks \\url, \\htmlClass, \\htmlStyle, \\includegraphics, and raw <script> inside math', async () => {
    const body = [
      '$\\url{javascript:alert(1)}$',
      '$\\htmlClass{evil-cls}{x}$',
      '$\\htmlStyle{background:url(javascript:alert(1))}{x}$',
      '$\\includegraphics{https://evil.com/pixel.png}$',
      '$<script>alert(1)</script>$',
    ].join('\n\n');

    const html = await renderHtml(body, 'mdx');
    expect(html.toLowerCase()).not.toContain('javascript:');
    expect(html.toLowerCase()).not.toContain('href=');
    expect(html).not.toContain('evil-cls');
    expect(html.toLowerCase()).not.toContain('<img');
    expect(html.toLowerCase()).not.toContain('<script');
  });
});

describe('v0.4 Mermaid interception & strict client component hardening', () => {
  it('renders ```mermaid fences as MermaidBlock while keeping other languages on Shiki', async () => {
    const body = [
      '```mermaid',
      'flowchart LR',
      '  A[AI Agent] --> B[Proposal Queue]',
      '  B --> C[PostgreSQL]',
      '```',
      '',
      '```ts',
      'export const answer = 42;',
      '```',
    ].join('\n');

    expect(() => validateDocument(page(body), 'mdx')).not.toThrow();

    const html = await renderHtml(body, 'mdx');
    expect(html).toContain('data-mermaid-block="true"');
    expect(html).toContain('nextstian-mermaid-block');
    expect(html).toContain('nextstian-mermaid-badge');
    // Non-mermaid TypeScript fence still renders via Shiki
    expect(html).toContain('shiki');
    expect(html).toContain('answer');
  });

  it('hard-locks strict securityLevel, htmlLabels: false, and SSR-safe dynamic import in MermaidBlock', () => {
    const source = readFileSync(resolve(process.cwd(), 'components/mermaid-block.tsx'), 'utf8');

    expect(source).toMatch(/^['"]use client['"];/m);
    expect(source).toContain("await import('mermaid')");
    expect(source).not.toMatch(/^\s*import\s+.*\s+from\s+['"]mermaid['"]/m);
    expect(source).toContain('startOnLoad: false');
    expect(source).toContain("securityLevel: 'strict'");
    expect(source).toContain('htmlLabels: false');
    expect(source).not.toContain("securityLevel: 'loose'");
    expect(source).not.toContain('htmlLabels: true');

    // Screen D monochrome obsidian dark & light ceramic tokens (P2-1 brightened border & line contrast)
    expect(source).toContain('#14171F');
    expect(source).toContain('rgba(255,255,255,0.22)');
    expect(source).toContain('#A1A1AA');
    expect(source).toContain('#F4F4F5');
    expect(source).toContain('#0E1117');
    expect(source).toContain('#FFFFFF');
    expect(source).toContain('#D4D4D8');
    expect(source).toContain('#18181B');
    expect(source).toContain('#71717A');
  });
});

describe('v0.4 native <img> space asset rendering & URL safety', () => {
  it('allows /api/spaces/<slug>/assets/<id> and renders native <img> with loading="lazy"', async () => {
    const body = '![arch](/api/spaces/eng/assets/ast_123)';

    expect(isSafeUrl('/api/spaces/eng/assets/ast_123')).toBe(true);
    expect(() => validateDocument(page(body), 'mdx')).not.toThrow();
    expect(() => validateDocument(page(body), 'md')).not.toThrow();

    const html = await renderHtml(body, 'mdx');
    expect(html).toContain('<img');
    expect(html).toContain('src="/api/spaces/eng/assets/ast_123"');
    expect(html).toContain('alt="arch"');
    expect(html).toContain('loading="lazy"');
    expect(html).not.toContain('/_next/image');
  });

  it.each([
    'javascript:alert(1)',
    '  java\tscript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html;base64,AAAA',
    'data:image/svg+xml,<svg onload=alert(1)>',
    '//evil.com/x.png',
    '/\\evil.com/x.png',
    '\\\\evil.com/x.png',
  ])('marks %j as unsafe in isSafeUrl', (badUrl) => {
    expect(isSafeUrl(badUrl)).toBe(false);
  });

  it.each([
    '![x](javascript:alert(1))',
    '![x](java&#x09;script:alert(1))',
    '![x](vbscript:msgbox(1))',
    '![x](data:text/html;base64,AAAA)',
    '![x](data:image/svg+xml,<svg onload=alert(1)>)',
    '![x](//evil.com/x.png)',
    '![x](/\\evil.com/x.png)',
    '![x](\\\\evil.com/x.png)',
  ])('rejects unsafe markdown image %j in validateDocument', (markdownImage) => {
    expect(() => validateDocument(page(markdownImage), 'mdx')).toThrow();
    expect(() => validateDocument(page(markdownImage), 'md')).toThrow();
  });

  it('strips unsafe image src in renderMarkdown even if validation is bypassed', async () => {
    const html = await renderHtml('![x](javascript:alert(1))', 'mdx');
    expect(html.toLowerCase()).not.toContain('javascript:');
  });
});

describe('v0.4 stylesheet & offline KaTeX bundle', () => {
  it('imports offline katex.min.css and defines math, mermaid narrow-screen scroll, and diff styles', () => {
    const css = readFileSync(resolve(process.cwd(), 'app/global.css'), 'utf8');
    expect(css).toContain("@import 'katex/dist/katex.min.css';");
    expect(css).not.toContain('cdn.jsdelivr.net');
    expect(css).not.toContain('unpkg.com');
    expect(css).toContain('.nextstian-math-block');
    expect(css).toContain('.nextstian-mermaid-block');
    expect(css).toContain('overflow-x: auto;');
    expect(css).toContain('-webkit-overflow-scrolling: touch;');
    expect(css).toContain('max-width: none;');
    expect(css).toContain('--lg-diff-del-bg');
    expect(css).toContain('--lg-diff-add-bg');
    // v0.5 Screen E & UI audit polish tokens
    expect(css).toContain('.nextstian-openapi-block');
    expect(css).toContain('white-space: nowrap;');
    expect(css).toContain('padding: 1.5px 7px;');
    expect(css).toContain('font-size: 10.5px;');
    expect(css).toContain('.nextstian-mermaid-svg svg .node rect');
    expect(css).toContain('rx: 10px;');
  });
});

function makeProposal(overrides: Partial<ProposalDetail>): ProposalDetail {
  return {
    id: 'prop_12345678',
    spaceId: 'space_main',
    spaceSlug: 'main',
    documentId: 'doc_1',
    path: 'mcp/overview.mdx',
    title: 'Overview',
    targetHeading: null,
    action: 'replace',
    baseVersion: 2,
    summary: 'Update docs',
    status: 'pending',
    authorKeyId: 'key_1',
    authorName: 'Claude',
    reviewerId: null,
    reviewerName: null,
    reviewNote: null,
    mergedVersion: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    reviewedAt: null,
    proposedContent: '# Proposed v3',
    currentContent: '# Current v2',
    currentVersion: 2,
    baseContent: '# Base v2',
    ...overrides,
  };
}

describe('v0.4 Proposals UI state & diff baseline helpers', () => {
  it('never marks approved or rejected proposals as stale/mismatched and diffs against baseContent', () => {
    const approved = makeProposal({
      status: 'approved',
      baseVersion: 2,
      currentVersion: 3,
      mergedVersion: 3,
      baseContent: '# Base v2',
      currentContent: '# Proposed v3',
      proposedContent: '# Proposed v3',
    });
    expect(isProposalVersionMismatch(approved)).toBe(false);
    expect(isProposalTargetDeleted(approved)).toBe(false);
    expect(getProposalDiffOriginal(approved)).toBe('# Base v2');

    const rejected = makeProposal({
      status: 'rejected',
      baseVersion: 2,
      currentVersion: 5,
      baseContent: '# Base v2',
      currentContent: '# Later v5',
      proposedContent: '# Proposed v3',
    });
    expect(isProposalVersionMismatch(rejected)).toBe(false);
    expect(isProposalTargetDeleted(rejected)).toBe(false);
    expect(getProposalDiffOriginal(rejected)).toBe('# Base v2');

    const approvedCreate = makeProposal({
      action: 'create',
      status: 'approved',
      baseVersion: null,
      currentVersion: 1,
      mergedVersion: 1,
      baseContent: null,
      currentContent: '# New Doc',
      proposedContent: '# New Doc',
    });
    expect(isProposalVersionMismatch(approvedCreate)).toBe(false);
    expect(getProposalDiffOriginal(approvedCreate)).toBe('');
  });

  it('detects deleted target document on pending non-create proposals and locks approval', () => {
    const deletedTarget = makeProposal({
      status: 'pending',
      action: 'patch_section',
      baseVersion: 2,
      currentVersion: null,
      currentContent: null,
      baseContent: '# Base v2',
    });
    expect(isProposalTargetDeleted(deletedTarget)).toBe(true);
    expect(isProposalVersionMismatch(deletedTarget)).toBe(true);
    expect(getProposalDiffOriginal(deletedTarget)).toBe('# Base v2');
  });

  it('diffs pending/stale proposals against currentContent ?? baseContent (empty string for create)', () => {
    const pendingEdit = makeProposal({
      status: 'pending',
      action: 'replace',
      baseVersion: 2,
      currentVersion: 2,
      baseContent: '# Base v2',
      currentContent: '# Live v2',
    });
    expect(isProposalVersionMismatch(pendingEdit)).toBe(false);
    expect(getProposalDiffOriginal(pendingEdit)).toBe('# Live v2');

    const pendingCreate = makeProposal({
      status: 'pending',
      action: 'create',
      baseVersion: null,
      currentVersion: null,
      baseContent: null,
      currentContent: null,
    });
    expect(isProposalVersionMismatch(pendingCreate)).toBe(false);
    expect(getProposalDiffOriginal(pendingCreate)).toBe('');
  });
});

describe('v0.4 Playground templates', () => {
  it('populates dynamic heading for read_section/patch_section and wildcard ["..."] for reorder_tree', () => {
    const targetDoc = {
      path: 'mcp/overview.mdx',
      url: '/docs/main/mcp/overview',
      version: 4,
      title: 'MCP 协议接入',
      heading: '为什么不做只读 MCP [#why]',
    };

    expect(buildPlaygroundTemplate('read_section', targetDoc, 'main')).toEqual({
      space: 'main',
      path: 'mcp/overview.mdx',
      heading: '为什么不做只读 MCP',
    });

    expect(
      buildPlaygroundTemplate('patch_section', targetDoc, 'main', '章节级乐观锁 Patch'),
    ).toMatchObject({
      space: 'main',
      path: 'mcp/overview.mdx',
      heading: '章节级乐观锁 Patch',
      expectedVersion: 4,
    });

    expect(buildPlaygroundTemplate('reorder_tree', targetDoc, 'main')).toEqual({
      space: 'main',
      folder: 'mcp',
      pages: ['...'],
    });

    expect(buildPlaygroundTemplate('reorder_tree', undefined, 'guide')).toEqual({
      space: 'guide',
      folder: 'sandbox',
      pages: ['...'],
    });
  });
});
