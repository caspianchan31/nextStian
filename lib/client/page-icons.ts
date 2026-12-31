'use client';

import { useSyncExternalStore } from 'react';
import { collectPageIcons, type PageTreeNode } from './page-tree';

const EMPTY: ReadonlyMap<string, string> = new Map();
let icons = EMPTY;
const listeners = new Set<() => void>();

/** Called by the app shell with the trees it shows, so search results outside it use the same icons. */
export function publishPageIcons(trees: Record<string, PageTreeNode[]>) {
  icons = collectPageIcons(trees);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Page icons keyed by page link. Look them up with `pageIconFor`. */
export function usePageIcons(): ReadonlyMap<string, string> {
  return useSyncExternalStore(subscribe, () => icons, () => EMPTY);
}
