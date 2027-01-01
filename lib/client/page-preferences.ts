'use client';

export interface RecentPagePreference {
  space: string;
  path: string;
  name: string;
  url: string;
  visitedAt: number;
  /** Stable page ID. Entries saved before IDs were kept only have `path`. */
  id?: string;
}

export interface PagePreferences {
  recent: RecentPagePreference[];
  /** `space#id` keys, plus `space:path` keys saved by older versions. */
  favorites: string[];
  folders: Record<string, boolean>;
}

export type PreferencePage = { id?: string; path: string };

const STORAGE_KEY = 'nextstian:page-preferences:v1';
const MAX_RECENT = 8;

export function pagePreferenceKey(space: string, path: string): string {
  return `${space.trim().toLowerCase()}:${path}`;
}

/** Favorites follow the page ID, so moving a page or its parent keeps them. Pages without an ID fall back to the path. */
export function favoriteKey(space: string, page: PreferencePage): string {
  return page.id ? `${space.trim().toLowerCase()}#${page.id}` : pagePreferenceKey(space, page.path);
}

const favoriteKeysOf = (space: string, page: PreferencePage) => [
  favoriteKey(space, page),
  pagePreferenceKey(space, page.path),
];

export function isFavoritePage(preferences: PagePreferences, space: string, page: PreferencePage): boolean {
  return favoriteKeysOf(space, page).some((key) => preferences.favorites.includes(key));
}

const sameRecentPage = (item: RecentPagePreference, space: string, page: PreferencePage) =>
  item.space.trim().toLowerCase() === space.trim().toLowerCase() &&
  (item.id && page.id ? item.id === page.id : item.path === page.path);

export function emptyPagePreferences(): PagePreferences {
  return { recent: [], favorites: [], folders: {} };
}

export function readPagePreferences(): PagePreferences {
  if (typeof window === 'undefined') return emptyPagePreferences();
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}') as Partial<PagePreferences>;
    const recent = Array.isArray(parsed.recent)
      ? parsed.recent.filter(
          (item): item is RecentPagePreference =>
            Boolean(
              item &&
                typeof item === 'object' &&
                typeof item.space === 'string' &&
                typeof item.path === 'string' &&
                typeof item.name === 'string' &&
                typeof item.url === 'string' &&
                typeof item.visitedAt === 'number' &&
                (item.id === undefined || typeof item.id === 'string'),
            ),
        )
      : [];
    const favorites = Array.isArray(parsed.favorites)
      ? parsed.favorites.filter((item): item is string => typeof item === 'string')
      : [];
    const folders = parsed.folders && typeof parsed.folders === 'object' ? parsed.folders : {};
    return { recent: recent.slice(0, MAX_RECENT), favorites, folders: { ...folders } };
  } catch {
    return emptyPagePreferences();
  }
}

export function writePagePreferences(preferences: PagePreferences): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        recent: preferences.recent.slice(0, MAX_RECENT),
        favorites: [...new Set(preferences.favorites)],
        folders: preferences.folders,
      }),
    );
  } catch {
    // Private browsing and storage quota errors should not block navigation.
  }
}

export function rememberRecentPage(
  preferences: PagePreferences,
  page: Omit<RecentPagePreference, 'visitedAt'>,
): PagePreferences {
  return {
    ...preferences,
    recent: [
      { ...page, visitedAt: Date.now() },
      ...preferences.recent.filter((item) => !sameRecentPage(item, page.space, page)),
    ].slice(0, MAX_RECENT),
  };
}

export function toggleFavorite(preferences: PagePreferences, space: string, page: PreferencePage): PagePreferences {
  const keys = favoriteKeysOf(space, page);
  return {
    ...preferences,
    favorites: isFavoritePage(preferences, space, page)
      ? preferences.favorites.filter((item) => !keys.includes(item))
      : [...preferences.favorites, favoriteKey(space, page)],
  };
}

/** Forgets a deleted page in both lists. */
export function forgetPage(preferences: PagePreferences, space: string, page: PreferencePage): PagePreferences {
  const keys = favoriteKeysOf(space, page);
  return {
    ...preferences,
    favorites: preferences.favorites.filter((item) => !keys.includes(item)),
    recent: preferences.recent.filter((item) => !sameRecentPage(item, space, page)),
  };
}

/**
 * Rewrites favorites saved by path by older versions to page IDs, for the pages of `space` that are listed now.
 * Keys that match no listed page are kept, so a page that is hidden for a moment is not forgotten.
 * Returns `preferences` itself when nothing changed.
 */
export function adoptFavoriteIds(
  preferences: PagePreferences,
  space: string,
  pages: readonly PreferencePage[],
): PagePreferences {
  const byLegacyKey = new Map(
    pages.filter((page) => page.id).map((page) => [pagePreferenceKey(space, page.path), favoriteKey(space, page)]),
  );
  if (!preferences.favorites.some((key) => byLegacyKey.has(key))) return preferences;
  return {
    ...preferences,
    favorites: [...new Set(preferences.favorites.map((key) => byLegacyKey.get(key) ?? key))],
  };
}

const SIDEBAR_KEY = 'nextstian:sidebar-collapsed:v1';

/** Whether the reader collapsed the desktop sidebar last time. */
export function readSidebarCollapsed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(SIDEBAR_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeSidebarCollapsed(collapsed: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    if (collapsed) window.localStorage.setItem(SIDEBAR_KEY, '1');
    else window.localStorage.removeItem(SIDEBAR_KEY);
  } catch {
    // Storage errors only mean the choice is not remembered.
  }
}

export { MAX_RECENT };
