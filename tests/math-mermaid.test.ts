import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { renderMarkdown } from '@/lib/docs/render';
import { isSafeUrl, validateDocument } from '@/lib/docs/validate';

const page = (body: string) => `---\ntitle: Math & Mermaid Test\n---\n\n${body}\n`;

async function renderHtml(body: string, format: 'md' | 'mdx' = 'mdx'): Promise<string> {
  const { body: node } = await renderMarkdown(body, format);
  return renderToStaticMarkup(node);
}

describe('v0.4 KaTeX math validation & SSR rendering', () => {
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

    // Screen D monochrome obsidian dark & light ceramic tokens
    expect(source).toContain('#14171F');
    expect(source).toContain('rgba(255,255,255,0.16)');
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
  it('imports offline katex.min.css and defines math, mermaid, and diff styles', () => {
    const css = readFileSync(resolve(process.cwd(), 'app/global.css'), 'utf8');
    expect(css).toContain("@import 'katex/dist/katex.min.css';");
    expect(css).not.toContain('cdn.jsdelivr.net');
    expect(css).not.toContain('unpkg.com');
    expect(css).toContain('.nextstian-math-block');
    expect(css).toContain('.nextstian-mermaid-block');
    expect(css).toContain('--lg-diff-del-bg');
    expect(css).toContain('--lg-diff-add-bg');
  });
});
