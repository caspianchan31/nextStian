import type { DocSummary } from '../docs/service';
import { highlightRanges } from '../search/highlight';
import { citationUrl, type IndexedHit, type IndexedPage } from '../search/query';
import { parseSearchQuery } from '../search/tokenize';
import { describeFailure, runWithTimeout } from './run';
import type { SearchProvider, SearchProviderPage } from './types';

export const SEARCH_PROVIDER_TIMEOUT_MS = 3_000;

const ANCHOR_PATTERN = /^[\p{L}\p{M}\p{N}_-]{1,200}$/u;

/**
 * Asks the provider to rank the readable pages. `readable` (keyed by page ID) is the permission
 * filter, and all display text comes from it. Resolves to `null` when the provider declines or
 * fails, so the caller uses the built-in search.
 */
export async function queryProvider(
  provider: SearchProvider,
  query: string,
  readable: ReadonlyMap<string, IndexedPage>,
  summaries: ReadonlyMap<string, Pick<DocSummary, 'spaceSlug' | 'version'>>,
  limit: number,
): Promise<IndexedHit[] | null> {
  if (readable.size === 0) return [];
  try {
    const pages: SearchProviderPage[] = [...readable].map(([pageId, page]) => {
      const summary = summaries.get(page.url)!;
      return { pageId, spaceSlug: summary.spaceSlug, url: page.url, title: page.title, version: summary.version };
    });
    const results = await runWithTimeout(SEARCH_PROVIDER_TIMEOUT_MS, (signal) =>
      provider.search({ query, limit, pages, signal }),
    );
    if (!Array.isArray(results)) return null;

    const needles = parseSearchQuery(query)?.needles ?? [];
    const hits: IndexedHit[] = [];
    const seen = new Set<string>();
    for (const { pageId, anchor } of results) {
      if (hits.length >= limit) break;
      const page = readable.get(pageId);
      if (!page || seen.has(pageId)) continue;
      seen.add(pageId);
      const target = typeof anchor === 'string' && ANCHOR_PATTERN.test(anchor) ? anchor : undefined;
      const { version } = summaries.get(page.url)!;
      hits.push({
        id: page.url,
        type: 'page',
        content: page.title,
        url: target ? `${page.url}#${target}` : page.url,
        breadcrumbs: page.breadcrumbs,
        pageId,
        version,
        citationUrl: citationUrl(pageId, version, target),
        highlights: highlightRanges(page.title, needles),
      });
    }
    return hits;
  } catch (error) {
    console.error(`[extensions] search provider "${provider.id}" failed: ${describeFailure(error)}`);
    return null;
  }
}
