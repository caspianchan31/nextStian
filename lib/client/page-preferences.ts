'use client';

export interface RecentPagePreference {
  space: string;
  path: string;
  name: string;
  url: string;
  visitedAt: number;
}

export interface PagePreferences {
  recent: RecentPagePreference[];
  favorites: string[];
  folders: Record<string, boolean>;
}

const STORAGE_KEY = 'nextstian:page-preferences:v1';
const MAX_RECENT = 8;

export function pagePreferenceKey(space: string, path: string): string {
  return `${space.trim().toLowerCase()}:${path}`;
}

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
                typeof item.visitedAt === 'number',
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
  const key = pagePreferenceKey(page.space, page.path);
  return {
    ...preferences,
    recent: [
      { ...page, visitedAt: Date.now() },
      ...preferences.recent.filter((item) => pagePreferenceKey(item.space, item.path) !== key),
    ].slice(0, MAX_RECENT),
  };
}

export function toggleFavorite(preferences: PagePreferences, space: string, path: string): PagePreferences {
  const key = pagePreferenceKey(space, path);
  const exists = preferences.favorites.includes(key);
  return {
    ...preferences,
    favorites: exists
      ? preferences.favorites.filter((item) => item !== key)
      : [...preferences.favorites, key],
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
