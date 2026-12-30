'use client';

import { useState } from 'react';
import { ArrowUp, Sparkles } from 'lucide-react';

/** Opens the Ask AI drawer, which searches locally and does not generate answers. */
export function SkyAskBar({ onSubmit }: { onSubmit: (query: string) => void }) {
  const [query, setQuery] = useState('');
  return (
    <div data-sky="ask-bar" className="pointer-events-none sticky bottom-0 z-10 flex justify-center px-4 pt-10 pb-5 sm:pb-6">
      <form
        role="search"
        className="lg-float pointer-events-auto flex h-14 w-full max-w-[560px] items-center gap-2.5 ps-[18px] pe-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit(query);
          setQuery('');
        }}
      >
        <Sparkles aria-hidden className="h-[17px] w-[17px] shrink-0 text-[var(--lg-text-3)]" />
        <input
          aria-label="检索这套文档"
          className="min-w-0 flex-1 bg-transparent text-[14px] text-[var(--lg-text)] outline-none placeholder:text-[var(--lg-text-3)]"
          placeholder="搜一搜这套文档…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <button
          type="submit"
          aria-label="开始检索"
          className="grid h-9 w-9 shrink-0 cursor-pointer place-items-center rounded-full bg-[var(--lg-ink)] text-[var(--lg-ink-fg)]"
        >
          <ArrowUp className="h-[17px] w-[17px]" />
        </button>
      </form>
    </div>
  );
}
