import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PageIcon } from '@/components/page-icon';
import { collectPageIcons, findPageCrumbs, pageIconFor, type PageTreeNode } from '@/lib/client/page-tree';
import { isValidPageIcon, pageIconOf } from '@/lib/docs/page-icon';
import { checkFrontmatter } from '@/lib/docs/validate';

const render = (icon?: string, kind?: 'page' | 'parent' | 'folder') =>
  renderToStaticMarkup(createElement(PageIcon, { icon, kind }));

describe('page icon values', () => {
  it('accepts emoji and icon names, and refuses what meta.json refuses', () => {
    expect(isValidPageIcon('🚀')).toBe(true);
    expect(isValidPageIcon('BookOpen')).toBe(true);
    expect(isValidPageIcon('x'.repeat(100))).toBe(true);
    expect(isValidPageIcon('x'.repeat(101))).toBe(false);
    expect(isValidPageIcon('a\nb')).toBe(false);
    expect(isValidPageIcon('  ')).toBe(false);
    expect(pageIconOf(42)).toBeUndefined();
    expect(pageIconOf(' 📘 ')).toBe('📘');
  });

  it('rejects an invalid frontmatter icon when saving', () => {
    expect(() => checkFrontmatter({ title: 'T', icon: 'a\u0001' })).toThrow(/icon/);
    expect(() => checkFrontmatter({ title: 'T', icon: 'x'.repeat(101) })).toThrow(/icon/);
    expect(checkFrontmatter({ title: 'T', icon: '📘' })).toMatchObject({ icon: '📘' });
  });
});

describe('PageIcon', () => {
  it('shows an emoji as text, a known name as a line icon, and anything else as the default', () => {
    expect(render('🚀')).toMatch(/data-page-icon="emoji"[^>]*>🚀</);
    expect(render('Rocket')).toMatch(/data-page-icon="line".*lucide-rocket/);
    expect(render('NoSuchIcon')).toMatch(/data-page-icon="default".*lucide-file-text/);
    expect(render('constructor')).toMatch(/data-page-icon="default"/);
    expect(render(undefined, 'parent')).toMatch(/lucide-files/);
    expect(render(undefined, 'folder')).toMatch(/lucide-folder/);
  });

  it('keeps only the first character of a longer value', () => {
    expect(render('👨‍👩‍👧 family')).toMatch(/>👨‍👩‍👧</);
    expect(render('文档')).toMatch(/>文</);
  });
});

describe('icons in the trail and in search results', () => {
  const tree: PageTreeNode[] = [
    {
      type: 'folder',
      name: 'Guide',
      icon: 'BookOpen',
      index: { type: 'page', name: 'Guide', url: '/docs/main/guide', path: 'guide/index.mdx', icon: 'BookOpen' },
      children: [
        {
          type: 'page',
          name: 'Install',
          url: '/docs/main/guide/%E5%AE%89%E8%A3%85',
          path: 'guide/安装.mdx',
          icon: '🚀',
          children: [{ type: 'page', name: 'Linux', url: '/docs/main/guide/linux', path: 'guide/linux.mdx' }],
        },
      ],
    },
  ];

  it('lists every entry with its icon, kind and link', () => {
    expect(findPageCrumbs(tree, '/docs/main/guide/linux')).toEqual([
      { name: 'Guide', kind: 'folder', icon: 'BookOpen', url: '/docs/main/guide' },
      { name: 'Install', kind: 'parent', icon: '🚀', url: '/docs/main/guide/%E5%AE%89%E8%A3%85' },
      { name: 'Linux', kind: 'page', url: '/docs/main/guide/linux' },
    ]);
  });

  it('finds a page icon by its link, encoded or not, with or without an anchor', () => {
    const icons = collectPageIcons({ main: tree });
    expect(pageIconFor(icons, '/docs/main/guide/安装#step')).toBe('🚀');
    expect(pageIconFor(icons, '/docs/main/guide/%E5%AE%89%E8%A3%85')).toBe('🚀');
    expect(pageIconFor(icons, '/docs/main/guide')).toBe('BookOpen');
    expect(pageIconFor(icons, '/docs/main/guide/linux')).toBeUndefined();
  });
});
