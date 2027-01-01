import { DEFAULT_SPACE_SLUG } from './spaces';

export interface TrailHit {
  type: 'page' | 'heading' | 'text';
  url: string;
  content: string;
  pageId: string;
  breadcrumbs?: string[];
}

export interface PromptPassage {
  text: string;
  citationUrl: string;
  space: string;
  spaceName: string;
}

/** Scope value for "every space the reader may read". Searches stay in the current space unless the reader picks this. */
export const ALL_SPACES = '*';

/** The `space` search filter for a scope. An empty scope means the current space. */
export function searchSpaceFilter(scope: string | undefined, current: string): string | undefined {
  if (scope === ALL_SPACES) return undefined;
  return scope || current;
}

/** Passages to hand to an AI, never from outside `space` when one is set. */
export function promptPassages(
  hits: readonly { text: string; url: string; citationUrl: string }[],
  space: string | undefined,
  nameOf: (slug: string) => string,
  limit = 6,
): PromptPassage[] {
  return hits
    .filter((hit) => space === undefined || spaceSlugOfUrl(hit.url) === space)
    .slice(0, limit)
    .map((hit) => {
      const slug = spaceSlugOfUrl(hit.url);
      return { text: hit.text, citationUrl: hit.citationUrl, space: slug, spaceName: nameOf(slug) };
    });
}

/** Search and reader URLs are space-qualified: `/docs/<space>/<path>`. */
export function spaceSlugOfUrl(url: string): string {
  return url.split(/[?#]/)[0].split('/')[2] || DEFAULT_SPACE_SLUG;
}

/** The remembered space, unless the loaded list shows it is no longer readable. */
export function resolveCurrentSpace(remembered: string, spaces: readonly { slug: string }[]): string {
  if (spaces.length === 0 || spaces.some((space) => space.slug === remembered)) return remembered;
  return spaces.some((space) => space.slug === DEFAULT_SPACE_SLUG) ? DEFAULT_SPACE_SLUG : spaces[0].slug;
}

export function llmsIndexPath(space: string): string {
  return space === DEFAULT_SPACE_SLUG ? '/llms.txt' : `/llms.txt?space=${encodeURIComponent(space)}`;
}

function decodedPagePath(url: string): string {
  const path = url.split(/[?#]/)[0].split('/').slice(3).join('/');
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

export function pageHitsById<T extends TrailHit>(hits: readonly T[]): Map<string, T> {
  return new Map(hits.filter((hit) => hit.type === 'page').map((hit) => [hit.pageId, hit]));
}

export interface PageResult<H extends TrailHit> {
  url: string;
  /** Title from the title match, empty when only the full-text search found the page. */
  title: string;
  page?: H;
  sections: H[];
}

const pageKey = (url: string) => {
  const path = url.split(/[?#]/)[0];
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
};

/**
 * One entry per page: title matches first, then pages in the order the search ranked them.
 * Matching headings and passages go under their page instead of being listed as pages again.
 */
export function groupResultsByPage<H extends TrailHit>(
  titleMatches: readonly { url: string; title: string }[],
  hits: readonly H[],
): PageResult<H>[] {
  const groups = new Map<string, PageResult<H>>();
  for (const doc of titleMatches) {
    if (!groups.has(pageKey(doc.url))) groups.set(pageKey(doc.url), { url: doc.url, title: doc.title, sections: [] });
  }
  for (const hit of hits) {
    const key = pageKey(hit.url);
    const group = groups.get(key) ?? { url: hit.url.split('#')[0], title: '', sections: [] };
    groups.set(key, group);
    if (hit.type !== 'page') group.sections.push(hit);
    else group.page ??= hit;
  }
  return [...groups.values()];
}

/** Title of a page found only through one of its sections. */
export function pageTitleFromUrl(url: string): string {
  return decodedPagePath(url).split('/').at(-1) || decodedPagePath(url);
}

/** The search shortcut as this device writes it: ⌘K on Apple systems, Ctrl K elsewhere. */
export function searchShortcutLabel(platform: string): string {
  return /mac|iphone|ipad|ipod/i.test(platform) ? '⌘K' : 'Ctrl K';
}

/** Readable "space / folder / page" line under a search result. */
export function hitTrail(hit: TrailHit, page: TrailHit | undefined, spaceName: string): string {
  // The first breadcrumb is the page tree root, which the space name already stands for.
  const trail = [spaceName, ...(page?.breadcrumbs?.slice(1) ?? [])];
  if (hit.type !== 'page') trail.push(page?.content ?? decodedPagePath(hit.url));
  return trail.filter((part, index) => part && part !== trail[index - 1]).join(' / ');
}

export function buildAskPrompt(question: string, origin: string, passages: readonly PromptPassage[]): string {
  const spaces = new Map(passages.map((passage) => [passage.space, passage.spaceName]));
  const lines = passages.map(
    (passage) => `- [${passage.spaceName}] ${passage.text} (${origin}${passage.citationUrl})`,
  );
  const indexes = [...spaces].map(([space, name]) => `全文索引（${name}）：${origin}${llmsIndexPath(space)}`);
  return `请根据以下文档片段回答问题：${question}\n\n${lines.join('\n')}\n\n${indexes.join('\n')}`;
}
