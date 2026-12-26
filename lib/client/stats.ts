'use client';

import { useEffect, useSyncExternalStore } from 'react';

export interface Stats {
  signature: string;
  spaceVersion?: number;
  tools: number;
  calls: number;
  keys: number;
  revisions: number;
  docs: { path: string; url: string; title: string; heading?: string; version: number; actor: string }[];
}

let current: Stats | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

export async function refreshStats() {
  const response = await fetch('/api/stats', { cache: 'no-store' }).catch(() => null);
  if (!response?.ok) return;
  current = (await response.json()) as Stats;
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  timer ??= setInterval(() => {
    if (!document.hidden) void refreshStats();
  }, 4000);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/** One shared poller for every component that shows live numbers. */
export function useStats() {
  const stats = useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
  useEffect(() => {
    if (!current) void refreshStats();
  }, []);
  return stats;
}
