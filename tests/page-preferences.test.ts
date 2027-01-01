import { describe, expect, it } from 'vitest';
import {
  adoptFavoriteIds,
  emptyPagePreferences,
  forgetPage,
  isFavoritePage,
  pagePreferenceKey,
  rememberRecentPage,
  toggleFavorite,
} from '@/lib/client/page-preferences';

describe('page preferences', () => {
  it('keeps the most recently opened page first and removes duplicates', () => {
    const initial = rememberRecentPage(emptyPagePreferences(), {
      space: 'main',
      path: 'guides/start.mdx',
      name: 'Start',
      url: '/docs/main/guides/start',
    });
    const next = rememberRecentPage(initial, {
      space: 'main',
      path: 'guides/other.mdx',
      name: 'Other',
      url: '/docs/main/guides/other',
    });
    const reopened = rememberRecentPage(next, {
      space: 'main',
      path: 'guides/start.mdx',
      name: 'Start',
      url: '/docs/main/guides/start',
    });

    expect(reopened.recent.map((page) => page.path)).toEqual(['guides/start.mdx', 'guides/other.mdx']);
  });

  it('toggles a space-scoped favorite key for a page without an ID', () => {
    const key = pagePreferenceKey('Main', 'index.mdx');
    const added = toggleFavorite(emptyPagePreferences(), 'Main', { path: 'index.mdx' });
    const removed = toggleFavorite(added, 'main', { path: 'index.mdx' });

    expect(added.favorites).toEqual([key]);
    expect(removed.favorites).toEqual([]);
  });

  it('keeps a favorite by page ID, so it survives a move', () => {
    const added = toggleFavorite(emptyPagePreferences(), 'main', { id: 'p1', path: 'guides/start.mdx' });

    expect(isFavoritePage(added, 'main', { id: 'p1', path: 'archive/guides/start.mdx' })).toBe(true);
    expect(isFavoritePage(added, 'team', { id: 'p1', path: 'guides/start.mdx' })).toBe(false);
    expect(toggleFavorite(added, 'main', { id: 'p1', path: 'archive/guides/start.mdx' }).favorites).toEqual([]);
  });

  it('moves favorites saved by path over to page IDs without dropping unknown ones', () => {
    const legacy = {
      ...emptyPagePreferences(),
      favorites: [pagePreferenceKey('main', 'guides/start.mdx'), pagePreferenceKey('main', 'hidden.mdx'), 'team:start.mdx'],
    };
    expect(isFavoritePage(legacy, 'main', { id: 'p1', path: 'guides/start.mdx' })).toBe(true);

    const adopted = adoptFavoriteIds(legacy, 'main', [{ id: 'p1', path: 'guides/start.mdx' }, { path: 'other.mdx' }]);
    expect(adopted.favorites).toEqual(['main#p1', 'main:hidden.mdx', 'team:start.mdx']);
    expect(adoptFavoriteIds(adopted, 'main', [{ id: 'p1', path: 'guides/start.mdx' }])).toBe(adopted);
  });

  it('follows a page ID in the recent list and forgets a deleted page', () => {
    const page = { space: 'main', id: 'p1', name: 'Start', path: 'start.mdx', url: '/docs/main/start' };
    const moved = rememberRecentPage(rememberRecentPage(emptyPagePreferences(), page), {
      ...page,
      path: 'archive/start.mdx',
      url: '/docs/main/archive/start',
    });
    expect(moved.recent.map((item) => item.path)).toEqual(['archive/start.mdx']);

    const withFavorite = toggleFavorite(moved, 'main', page);
    const forgotten = forgetPage(withFavorite, 'main', { id: 'p1', path: 'archive/start.mdx' });
    expect(forgotten.recent).toEqual([]);
    expect(forgotten.favorites).toEqual([]);
  });
});
