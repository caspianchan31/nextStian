'use client';

import { createElement, useEffect, useState, type ReactNode } from 'react';

export interface SearchHit {
  id: string;
  url: string;
  type: 'page' | 'heading' | 'text';
  content: string;
  text: string;
  breadcrumbs?: string[];
  pageId: string;
  version: number;
  citationUrl: string;
  highlights: [number, number][];
}

export type UpdatedRange = '7d' | '30d' | '365d';
export type ContentType = 'openapi' | 'mermaid' | 'math' | 'code' | 'text';

export interface SearchFilters {
  space?: string;
  ancestor?: string;
  author?: string;
  updated?: UpdatedRange;
  contentType?: string;
}

export interface SearchFacets {
  space: { value: string; label: string; count: number }[];
  ancestor: { value: string; label: string; space: string; count: number }[];
  author?: { value: string; label: string; count: number }[];
  updated: { value: UpdatedRange; count: number }[];
  contentType: { value: ContentType; count: number }[];
  complete: boolean;
}

const WORD_BEFORE = /[\p{L}\p{N}]\0*$/u;
const WORD_AFTER = /^\0*[\p{L}\p{N}]/u;

/** Blanks markup with NULs so that highlight offsets into the raw content stay valid. Underscores inside words, as in `batch_write`, are kept. */
const mask = (value: string) =>
  value
    .replace(/<\/?mark[^>]*>/g, (tag) => '\0'.repeat(tag.length))
    .replace(/[`*_#>|]+/g, (run, offset: number, text: string) =>
      /^_+$/.test(run) &&
      WORD_BEFORE.test(text.slice(0, offset)) &&
      WORD_AFTER.test(text.slice(offset + run.length))
        ? run
        : ' ' + '\0'.repeat(run.length - 1),
    );
const unmask = (value: string) => value.replaceAll('\0', '');
/** Search result text with Markdown emphasis, code and heading markers removed. */
export const plain = (value: string) => unmask(mask(value)).trim();

/** A result link that also marks the query in the page it opens. */
export function highlightUrl(url: string, query: string): string {
  const [path, anchor] = url.split('#');
  return `${path}?highlight=${encodeURIComponent(query.trim())}${anchor ? `#${anchor}` : ''}`;
}

/** Plain-text nodes with <mark> around matches, starting at most `lead` characters before the first one. */
export function highlighted({ content, highlights }: SearchHit, lead: number): ReactNode[] {
  const masked = mask(content);
  const first = highlights[0]?.[0] ?? 0;
  let cursor = first > lead ? first - lead : 0;
  if (/[\uDC00-\uDFFF]/.test(masked.charAt(cursor))) cursor -= 1;
  const nodes: ReactNode[] = cursor > 0 ? ['…'] : [];
  for (const [start, end] of highlights) {
    nodes.push(unmask(masked.slice(cursor, start)));
    nodes.push(
      createElement(
        'mark',
        { key: start, className: 'rounded-[3px] bg-[var(--lg-amber-soft)] font-semibold text-inherit' },
        unmask(masked.slice(start, end)),
      ),
    );
    cursor = end;
  }
  nodes.push(unmask(masked.slice(cursor)));
  return nodes;
}

const EMPTY: { key: string; hits: SearchHit[]; facets?: SearchFacets; failed: boolean } = {
  key: '',
  hits: [],
  failed: false,
};

/** Debounced queries against /api/search, returning hits, facets and request state. */
export function useSearchState(query: string, filters: SearchFilters = {}, withFacets = false) {
  const [result, setResult] = useState(EMPTY);
  const trimmed = query.trim();
  const { updated } = filters;
  const params = new URLSearchParams({ format: 'notion', page: '1', pageSize: '20', query: trimmed });
  for (const name of ['space', 'ancestor', 'author', 'contentType'] as const) {
    const value = filters[name];
    if (value) params.set(name, value);
  }
  if (withFacets) params.set('facets', '1');
  const request = trimmed ? params.toString() : '';
  const key = `${request}|${updated ?? ''}`;

  useEffect(() => {
    if (!request) {
      setResult(EMPTY);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const settled = `${request}|${updated ?? ''}`;
      const since = updated
        ? `&updatedAfter=${encodeURIComponent(new Date(Date.now() - Number.parseInt(updated, 10) * 86_400_000).toISOString())}`
        : '';
      fetch(`/api/search?${request}${since}`, { signal: controller.signal, cache: 'no-store' })
        .then((response) => {
          if (!response.ok) throw new Error(`search failed: ${response.status}`);
          return response.json();
        })
        .then((payload: { results: Omit<SearchHit, 'text'>[]; facets?: SearchFacets }) => {
          if (controller.signal.aborted) return;
          setResult({
            key: settled,
            hits: payload.results.map((hit) => ({ ...hit, text: plain(hit.content) })),
            facets: payload.facets,
            failed: false,
          });
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setResult((previous) => ({ key: settled, hits: [], facets: previous.facets, failed: true }));
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request, updated]);

  const loading = Boolean(trimmed) && result.key !== key;
  return {
    hits: trimmed ? result.hits : [],
    facets: trimmed ? result.facets : undefined,
    loading,
    failed: Boolean(trimmed) && !loading && result.failed,
  };
}
