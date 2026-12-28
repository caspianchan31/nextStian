import { describe, expect, it } from 'vitest';
import { emptyPagePreferences, pagePreferenceKey, rememberRecentPage, toggleFavorite } from '@/lib/client/page-preferences';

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

  it('toggles a space-scoped favorite key', () => {
    const key = pagePreferenceKey('Main', 'index.mdx');
    const added = toggleFavorite(emptyPagePreferences(), 'Main', 'index.mdx');
    const removed = toggleFavorite(added, 'main', 'index.mdx');

    expect(added.favorites).toEqual([key]);
    expect(removed.favorites).toEqual([]);
  });
});
