import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import ErrorPage from '@/app/(shell)/error';
import GlobalError from '@/app/global-error';
import {
  ALL_SPACES,
  buildAskPrompt,
  groupResultsByPage,
  hitTrail,
  llmsIndexPath,
  pageHitsById,
  promptPassages,
  resolveCurrentSpace,
  searchShortcutLabel,
  searchSpaceFilter,
  spaceSlugOfUrl,
  type TrailHit,
} from '@/lib/client/search-display';

const pageHit: TrailHit = {
  type: 'page',
  url: '/docs/team/%E5%8F%91%E5%B8%83/%E5%9B%9E%E6%BB%9A',
  content: '回滚预案',
  pageId: 'p1',
  breadcrumbs: ['Docs', '发布流程'],
};
const sectionHit: TrailHit = { type: 'text', url: `${pageHit.url}#步骤`, content: '执行回滚', pageId: 'p1' };

describe('current space', () => {
  it('keeps the remembered space and replaces one that is not readable', () => {
    expect(resolveCurrentSpace('team', [])).toBe('team');
    expect(resolveCurrentSpace('team', [{ slug: 'main' }, { slug: 'team' }])).toBe('team');
    expect(resolveCurrentSpace('gone', [{ slug: 'alpha' }, { slug: 'main' }])).toBe('main');
    expect(resolveCurrentSpace('main', [{ slug: 'team' }])).toBe('team');
  });

  it('points the index link and result label at the right space', () => {
    expect(llmsIndexPath('main')).toBe('/llms.txt');
    expect(llmsIndexPath('team')).toBe('/llms.txt?space=team');
    expect(spaceSlugOfUrl(sectionHit.url)).toBe('team');
  });
});

describe('search result trail', () => {
  it('uses readable titles for pages and their sections', () => {
    const pages = pageHitsById([pageHit, sectionHit]);
    expect(hitTrail(pageHit, pages.get('p1'), '产品团队')).toBe('产品团队 / 发布流程');
    expect(hitTrail(sectionHit, pages.get('p1'), '产品团队')).toBe('产品团队 / 发布流程 / 回滚预案');
  });

  it('decodes the path when the page result is not in the list', () => {
    expect(hitTrail(sectionHit, undefined, '产品团队')).toBe('产品团队 / 发布/回滚');
    expect(hitTrail({ ...sectionHit, url: '/docs/team/100%' }, undefined, '产品团队')).toBe('产品团队 / 100%');
  });

  it('lists each page once, with its matching sections under it', () => {
    const otherSection: TrailHit = { type: 'heading', url: '/docs/team/faq#a', content: 'FAQ 回滚', pageId: 'p2' };
    const titleMatch = { url: '/docs/team/发布/回滚', title: '回滚预案' };
    const groups = groupResultsByPage([titleMatch], [pageHit, sectionHit, otherSection]);

    expect(groups.map((group) => [group.url, group.title, group.page?.pageId, group.sections.length])).toEqual([
      ['/docs/team/发布/回滚', '回滚预案', 'p1', 1],
      ['/docs/team/faq', '', undefined, 1],
    ]);
  });
});

describe('search shortcut', () => {
  it('is written for the device', () => {
    expect(searchShortcutLabel('macOS')).toBe('⌘K');
    expect(searchShortcutLabel('MacIntel')).toBe('⌘K');
    expect(searchShortcutLabel('iPhone')).toBe('⌘K');
    expect(searchShortcutLabel('Windows')).toBe('Ctrl K');
    expect(searchShortcutLabel('Linux x86_64')).toBe('Ctrl K');
  });
});

describe('AI prompt', () => {
  it('searches the current space unless all spaces are picked', () => {
    expect(searchSpaceFilter(undefined, 'team')).toBe('team');
    expect(searchSpaceFilter('main', 'team')).toBe('main');
    expect(searchSpaceFilter(ALL_SPACES, 'team')).toBeUndefined();
  });

  it('never hands over a passage from outside the chosen space', () => {
    const hits = [
      { text: '甲', url: '/docs/main/a', citationUrl: '/cite/a/1' },
      { text: '乙', url: '/docs/team/b', citationUrl: '/cite/b/1' },
    ];
    const name = (slug: string) => (slug === 'team' ? '产品团队' : '主空间');
    expect(promptPassages(hits, 'team', name)).toEqual([
      { text: '乙', citationUrl: '/cite/b/1', space: 'team', spaceName: '产品团队' },
    ]);
    expect(promptPassages(hits, undefined, name).map((passage) => passage.space)).toEqual(['main', 'team']);
  });

  it('names the space of every passage and links each space index', () => {
    const prompt = buildAskPrompt('怎么回滚', 'https://docs.example.com', [
      { text: '甲', citationUrl: '/cite/a/1', space: 'team', spaceName: '产品团队' },
      { text: '乙', citationUrl: '/cite/b/2', space: 'main', spaceName: '主空间' },
    ]);
    expect(prompt).toContain('- [产品团队] 甲 (https://docs.example.com/cite/a/1)');
    expect(prompt).toContain('全文索引（产品团队）：https://docs.example.com/llms.txt?space=team');
    expect(prompt).toContain('全文索引（主空间）：https://docs.example.com/llms.txt');
  });
});

describe('error screens', () => {
  it('asks for a retry without blaming the content or suggesting a rollback', () => {
    for (const Screen of [ErrorPage, GlobalError]) {
      const html = renderToStaticMarkup(createElement(Screen, { error: new Error('x'), retry: () => undefined }));
      expect(html).toContain('页面加载失败，请重试');
      expect(html).not.toMatch(/MDX|回滚|快照/);
    }
  });
});
