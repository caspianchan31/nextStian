'use client';

import type { ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { useHighlightQuery } from 'fumadocs-core/search/client';

/** Marks the terms of `?highlight=` in the page, styled by `::highlight(fd-search)`. */
export function HighlightTerms({ className, children }: { className?: string; children: ReactNode }) {
  const ref = useHighlightQuery((useSearchParams().get('highlight') ?? '').slice(0, 200));
  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
}
