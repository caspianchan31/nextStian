'use client';

import { useEffect, useState } from 'react';

export interface SearchHit {
  id: string;
  url: string;
  type: 'page' | 'heading' | 'text';
  text: string;
}

const plain = (value: string) => value.replace(/<\/?mark[^>]*>/g, '').replace(/[`*_#>|]+/g, ' ').trim();

/** Debounced queries against /api/search, returning hits plus loading state. */
export function useSearchState(query: string) {
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [settledQuery, setSettledQuery] = useState('');
  const trimmed = query.trim();

  useEffect(() => {
    if (!trimmed) {
      setHits([]);
      setSettledQuery('');
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch(
        `/api/search?format=notion&page=1&pageSize=20&query=${encodeURIComponent(trimmed)}`,
        { signal: controller.signal, cache: 'no-store' },
      )
        .then((response) => (response.ok ? response.json() : []))
        .then(
          (
            payload:
              | { id: string; url: string; type: SearchHit['type']; content: string }[]
              | { results?: { id: string; url: string; type: SearchHit['type']; content: string }[] },
          ) => {
            const results = Array.isArray(payload) ? payload : payload.results ?? [];
            setHits(results.map(({ content, ...rest }) => ({ ...rest, text: plain(content) })));
            setSettledQuery(trimmed);
          },
        )
        .catch(() => undefined);
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [trimmed]);

  return { hits, loading: Boolean(trimmed) && settledQuery !== trimmed };
}

/** Debounced queries against /api/search, which indexes the current content/docs. */
export function useSearch(query: string) {
  return useSearchState(query).hits;
}
