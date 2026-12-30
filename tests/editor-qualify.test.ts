import { describe, expect, it } from 'vitest';
import {
  buildEditorDocQuery,
  buildEditorDocumentPath,
  comparableDocumentUrl,
  normalizeEditorDocPath,
  parseEditorFrontmatter,
  slugifyDocumentName,
  suggestCreateDocPath,
  updateEditorFrontmatter,
} from '@/components/editor';
import { buildPlaygroundTemplate } from '@/components/playground';
import { resolveSpaceDocTarget } from '@/lib/docs/paths';

describe('editor explicit-space relative path helpers', () => {
  it('derives a readable file stem from the single page name', () => {
    expect(slugifyDocumentName(' OAuth 接入指南 ')).toBe('OAuth-接入指南');
    expect(slugifyDocumentName('Getting started.mdx')).toBe('Getting-started');
    expect(slugifyDocumentName('///')).toBe('new-document');
  });
  it('suggests a unique first-document path without colliding case-insensitively', () => {
    expect(suggestCreateDocPath([])).toBe('index.mdx');
    expect(suggestCreateDocPath(['index.mdx'])).toBe('index-2.mdx');
    expect(suggestCreateDocPath(['INDEX.MDX', 'index-2.mdx'])).toBe('index-3.mdx');
    expect(suggestCreateDocPath(['guide/intro.mdx'], 'guide/intro.mdx')).toBe('guide/intro-2.mdx');
    expect(suggestCreateDocPath([], 'guide/getting-started')).toBe('guide/getting-started');
  });

  it('edits title and description without dropping custom frontmatter or body content', () => {
    const source = '---\ntitle: Old\ndescription: Old description\nfull: true\n---\n\n# Body\n';
    expect(updateEditorFrontmatter(source, '新标题: v2', '新的描述')).toBe(
      '---\ntitle: "新标题: v2"\ndescription: "新的描述"\nfull: true\n---\n\n# Body\n',
    );
    expect(updateEditorFrontmatter('## Body\n', 'First page', '')).toBe(
      '---\ntitle: "First page"\n---\n\n## Body\n',
    );
    expect(updateEditorFrontmatter(source, 'Kept title', '')).toContain('full: true');
    expect(updateEditorFrontmatter(source, 'Kept title', '')).not.toContain('description:');
  });

  it('reads and rewrites values that the server folded over several lines', () => {
    const description = 'A long description that the server folds over more than one line of YAML when it stores the page.';
    const source = `---\ntitle: "Say \\"hi\\""\ndescription: A long description that the server folds over more than one line of\n  YAML when it stores the page.\n\nfull: true\n---\n\nBody\n`;
    expect(parseEditorFrontmatter(source)).toMatchObject({ title: 'Say "hi"', description });
    expect(updateEditorFrontmatter(source, 'Renamed', description)).toBe(
      `---\ntitle: "Renamed"\ndescription: "${description}"\n\nfull: true\n---\n\nBody\n`,
    );
    expect(updateEditorFrontmatter(source, 'Renamed', '')).toBe('---\ntitle: "Renamed"\n\nfull: true\n---\n\nBody\n');
  });

  it('tells an unfinished value apart from a missing one', () => {
    const parsed = parseEditorFrontmatter('---\ntitle: "unclosed\nfull: true\n---\n');
    expect(parsed.title).toBeNull();
    expect(parsed.description).toBeUndefined();
    expect(parseEditorFrontmatter('---\ntitle: Kept\nbroken line\n---\n').title).toBe('Kept');
  });

  it('keeps pure space-relative paths intact without prepending or stripping space slugs', () => {
    expect(normalizeEditorDocPath('index.mdx')).toBe('index.mdx');
    expect(normalizeEditorDocPath('mcp/overview.mdx')).toBe('mcp/overview.mdx');
    expect(normalizeEditorDocPath('intro.mdx')).toBe('intro.mdx');
    expect(normalizeEditorDocPath('guide/intro.mdx')).toBe('guide/intro.mdx');
    expect(normalizeEditorDocPath('guide/nested/deep.mdx')).toBe('guide/nested/deep.mdx');
    expect(normalizeEditorDocPath('main/overview.mdx')).toBe('main/overview.mdx');
  });

  it('normalizes leading/trailing slashes and surrounding whitespace', () => {
    expect(normalizeEditorDocPath('/guide/intro.mdx')).toBe('guide/intro.mdx');
    expect(normalizeEditorDocPath('///intro.mdx/')).toBe('intro.mdx');
    expect(normalizeEditorDocPath(' /main/intro.mdx ')).toBe('main/intro.mdx');
    expect(normalizeEditorDocPath('')).toBe('');
    expect(normalizeEditorDocPath('///')).toBe('');
  });

  it('builds explicit space + pure relative path queries and round-trips through resolveSpaceDocTarget', () => {
    const cases = [
      { space: 'main', path: 'index.mdx', expectedPath: 'index.mdx' },
      { space: 'main', path: 'mcp/overview.mdx', expectedPath: 'mcp/overview.mdx' },
      { space: 'guide', path: 'intro.mdx', expectedPath: 'intro.mdx' },
      { space: 'guide', path: 'guide/intro.mdx', expectedPath: 'guide/intro.mdx' },
      { space: 'main', path: 'main/overview.mdx', expectedPath: 'main/overview.mdx' },
    ];

    for (const tc of cases) {
      const qs = buildEditorDocQuery(tc.space, tc.path);
      const params = new URLSearchParams(qs);
      expect(params.get('space')).toBe(tc.space);
      expect(params.get('path')).toBe(tc.expectedPath);

      expect(
        resolveSpaceDocTarget(params.get('path')!, ['main', 'guide'], params.get('space')!),
      ).toEqual({
        spaceSlug: tc.space,
        path: tc.expectedPath,
        matchedSpace: true,
        hasSlash: tc.expectedPath.includes('/'),
      });
    }

    const withVersion = new URLSearchParams(
      buildEditorDocQuery('guide', 'guide/intro.mdx', { version: 3 }),
    );
    expect(withVersion.get('space')).toBe('guide');
    expect(withVersion.get('path')).toBe('guide/intro.mdx');
    expect(withVersion.get('version')).toBe('3');
  });

  it('routes to a newly created page so the tree and editor stay in sync', () => {
    expect(buildEditorDocumentPath('engineering-wiki', 'guides/OAuth 接入.mdx')).toBe(
      '/edit/engineering-wiki/guides/OAuth%20%E6%8E%A5%E5%85%A5',
    );
    expect(buildEditorDocumentPath('main', 'index.mdx')).toBe('/edit/main');
    expect(buildEditorDocumentPath('main', 'guides/index.mdx')).toBe('/edit/main/guides');
  });

  it('matches encoded and decoded page URLs after a route transition', () => {
    expect(comparableDocumentUrl('/docs/main/Codex-r15-%E6%B5%8F%E8%A7%88%E5%99%A8%E9%AA%8C%E6%94%B6'))
      .toBe('/docs/main/Codex-r15-浏览器验收');
    expect(comparableDocumentUrl('/docs/main/Codex-r15-浏览器验收'))
      .toBe('/docs/main/Codex-r15-浏览器验收');
  });
});

describe('playground explicit-space MCP templates', () => {
  it('always passes explicit space and pure space-relative paths without repeating <space>/', () => {
    const createMain = buildPlaygroundTemplate('create_doc', undefined, 'main');
    expect(createMain.space).toBe('main');
    expect(createMain.path).toBe('sandbox/hello');

    const createGuide = buildPlaygroundTemplate('create_doc', undefined, 'guide');
    expect(createGuide.space).toBe('guide');
    expect(createGuide.path).toBe('sandbox/hello');

    const sameNameDoc = {
      path: 'guide/intro.mdx',
      url: '/docs/guide/guide/intro',
      version: 2,
      heading: 'Overview',
    };
    expect(buildPlaygroundTemplate('read_doc', sameNameDoc, 'guide')).toEqual({
      space: 'guide',
      path: 'guide/intro.mdx',
    });
    expect(buildPlaygroundTemplate('move_doc', sameNameDoc, 'guide')).toEqual({
      space: 'guide',
      from: 'guide/intro.mdx',
      to: 'guide/intro-renamed.mdx',
    });
    expect(buildPlaygroundTemplate('get_tree', sameNameDoc, 'guide')).toEqual({
      space: 'guide',
    });
    expect(buildPlaygroundTemplate('search_docs', sameNameDoc, 'guide')).toEqual({
      space: 'guide',
      query: '乐观锁',
      limit: 5,
    });
  });
});
