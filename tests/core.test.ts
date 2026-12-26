import { describe, expect, it } from 'vitest';
import { docUrl, isWithinPrefixes, normalizeDocPath, normalizePathPrefix } from '@/lib/docs/paths';
import { findSection, listSections, patchSectionBody } from '@/lib/docs/sections';
import { validateDocument } from '@/lib/docs/validate';

const page = (body: string) => `---\ntitle: T\n---\n\n${body}\n`;

describe('paths', () => {
  it('normalises to a canonical document path', () => {
    expect(normalizeDocPath('mcp/overview')).toBe('mcp/overview.mdx');
    expect(normalizeDocPath('content/docs/mcp/overview.mdx')).toBe('mcp/overview.mdx');
    expect(docUrl('index.mdx')).toBe('/docs');
    expect(docUrl('mcp/index.mdx')).toBe('/docs/mcp');
  });

  it.each([
    '../package.json',
    'mcp/../index',
    'mcp/%2e%2e/index',
    'mcp\\..\\index',
    'C:/Windows/win.ini',
    'mcp/.hidden',
    'mcp/con',
    'mcp/overview.mdx:stream',
    'meta.json',
    '',
  ])('rejects %j', (input) => {
    expect(() => normalizeDocPath(input)).toThrow();
  });

  it('matches prefixes on whole segments only', () => {
    const rule = [normalizePathPrefix('content/docs/mcp/*')];
    expect(isWithinPrefixes('mcp/overview.mdx', rule)).toBe(true);
    expect(isWithinPrefixes('mcp.mdx', rule)).toBe(true);
    expect(isWithinPrefixes('mcp-private/x.mdx', rule)).toBe(false);
    expect(isWithinPrefixes('MCP/overview.mdx', rule)).toBe(false);
    expect(isWithinPrefixes('index.mdx', [normalizePathPrefix('content/docs/*')])).toBe(true);
  });
});

describe('MDX allow list', () => {
  it('accepts GFM and allow listed components', () => {
    const body = '## A\n\n<Callout type="info" title="x">\n\nhi\n\n</Callout>\n\n| a |\n| - |\n| 1 |\n\n```js\nimport x from "y";\n{danger}\n```';
    expect(() => validateDocument(page(body), 'mdx')).not.toThrow();
  });

  it.each([
    'import fs from "node:fs"',
    'export const a = 1',
    '{process.env.SECRET}',
    'text {1 + 1} text',
    '<script>alert(1)</script>',
    '<img src="x" onerror="alert(1)" />',
    '<Unknown />',
    '<Callout title={globalThis}>x</Callout>',
    '<Callout {...props}>x</Callout>',
    '<Callout onClick="x">x</Callout>',
    '<Card title="x" href="javascript:alert(1)" />',
    '[x](javascript:alert(1))',
    '[x](data:text/html;base64,AAAA)',
    '<Callout>\n\n{evil}\n\n</Callout>',
  ])('rejects %j', (body) => {
    expect(() => validateDocument(page(body), 'mdx')).toThrow();
  });

  it('rejects raw HTML in .md files and requires a title', () => {
    expect(() => validateDocument(page('<Tab value="a">x</Tab>'), 'mdx')).toThrow(/inside <Tabs>/);
    expect(() => validateDocument(page('<Tabs><Tab>x</Tab></Tabs>'), 'mdx')).toThrow(/value/);
    expect(() => validateDocument(page('<Accordion title="a">x</Accordion>'), 'mdx')).toThrow(/Accordions/);
    expect(() => validateDocument(page('<iframe src="https://example.com"></iframe>'), 'md')).toThrow();
    expect(() => validateDocument(page('<!-- a --><script>alert(1)</script><!-- b -->'), 'md')).toThrow();
    expect(() => validateDocument(page('<!-- only a comment -->'), 'md')).not.toThrow();
    expect(() => validateDocument('no frontmatter', 'mdx')).toThrow(/title/);
  });

  it('checks a second frontmatter-like block as ordinary content', () => {
    expect(() => validateDocument(page('---\nimport fs from "node:fs"\n---'), 'mdx')).toThrow();
    expect(() => validateDocument(page('---\n{process.env}\n---'), 'mdx')).toThrow();
  });
});

describe('sections', () => {
  const body = '## One\n\nalpha\n\n### Sub\n\nbeta\n\n## Two\n\ngamma\n';
  const sections = listSections(body, 'mdx');

  it('lets a section cover its subsections', () => {
    const one = findSection(sections, 'one');
    expect(body.slice(one.contentStart, one.end)).toContain('beta');
    expect(body.slice(one.contentStart, one.end)).not.toContain('gamma');
  });

  it('changes only the addressed section', () => {
    expect(patchSectionBody(body, findSection(sections, 'Sub'), 'BETA', 'replace')).toBe(
      '## One\n\nalpha\n\n### Sub\n\nBETA\n\n## Two\n\ngamma\n',
    );
    expect(patchSectionBody(body, findSection(sections, 'Two'), 'delta', 'append')).toBe(
      '## One\n\nalpha\n\n### Sub\n\nbeta\n\n## Two\n\ngamma\n\ndelta\n',
    );
  });

  it('reports an unknown heading', () => {
    expect(() => findSection(sections, 'Nope')).toThrow(/No heading/);
  });
});
