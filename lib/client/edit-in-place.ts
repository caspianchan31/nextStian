'use client';

import { useSyncExternalStore } from 'react';

interface DocStamp {
  path: string;
  version: number;
  title: string;
}

/* Pages open in the editor on the reading page, as `space/path`, and how many editors hold each. */
const editing = new Map<string, number>();
/* The version this tab last wrote to each page, as `space/path`. */
const written = new Map<string, number>();
const listeners = new Set<() => void>();

const keyOf = (space: string, path: string) => `${space.trim().toLowerCase()}/${path}`;

/** Marks a page as being edited on the reading page until the returned function is called. */
export function editInPlace(space: string, path: string): () => void {
  const key = keyOf(space, path);
  editing.set(key, (editing.get(key) ?? 0) + 1);
  listeners.forEach((listener) => listener());
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (editing.get(key) ?? 1) - 1;
    if (left > 0) editing.set(key, left);
    else editing.delete(key);
    listeners.forEach((listener) => listener());
  };
}

/** Records a save made from this tab, so it is not announced back as someone else's change. */
export function noteOwnWrite(space: string, path: string, version: number) {
  written.set(keyOf(space, path), version);
}

/**
 * Whether every page that changed between two stats snapshots was this tab's own save, or is open in
 * place, where the editor tells about changes itself. An unexplained or empty difference is not.
 */
export function onlyOwnChanges(space: string, before: readonly DocStamp[], after: readonly DocStamp[]): boolean {
  const old = new Map(before.map((doc) => [doc.path, doc]));
  const changed: { path: string; version?: number }[] = [];
  for (const doc of after) {
    const was = old.get(doc.path);
    old.delete(doc.path);
    if (!was || was.version !== doc.version || was.title !== doc.title) changed.push(doc);
  }
  for (const path of old.keys()) changed.push({ path });
  return (
    changed.length > 0 &&
    changed.every(({ path, version }) => {
      const key = keyOf(space, path);
      return editing.has(key) || (version !== undefined && written.get(key) === version);
    })
  );
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Whether any page is open in the editor on the reading page. */
export function useEditingInPlace(): boolean {
  return useSyncExternalStore(subscribe, () => editing.size > 0, () => false);
}
