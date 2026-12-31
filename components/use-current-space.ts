'use client';

import { useCallback, useEffect, useState } from 'react';
import { resolveCurrentSpace } from '@/lib/client/search-display';
import { fetchSpaces, useRememberedSpace, type SpaceNavItem } from '@/lib/client/spaces';

/** The space the reader is in, for panels mounted outside the app shell. */
export function useCurrentSpace(open: boolean) {
  const remembered = useRememberedSpace();
  const [spaces, setSpaces] = useState<SpaceNavItem[]>([]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetchSpaces()
      .then((list) => {
        if (!cancelled) setSpaces(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [open]);

  const nameOf = useCallback(
    (slug: string) => spaces.find((space) => space.slug === slug)?.name ?? slug,
    [spaces],
  );
  const slug = resolveCurrentSpace(remembered, spaces);
  const current = spaces.find((space) => space.slug === slug);
  return { slug, name: nameOf(slug), nameOf, canManage: current?.canManage ?? false, spaces };
}
