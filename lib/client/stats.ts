'use client';

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { DEFAULT_SPACE_SLUG } from './spaces';

export interface Stats {
  signature: string;
  spaceVersion?: number;
  tools: number;
  calls: number;
  keys: number;
  revisions: number;
  pendingProposals?: number;
  docs: { path: string; url: string; title: string; heading?: string; version: number; actor: string }[];
}

interface SpaceStatsChannel {
  current: Stats | null;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | null;
}

const channels = new Map<string, SpaceStatsChannel>();

function normalizeSpace(spaceSlug?: string): string {
  const trimmed = spaceSlug?.trim().toLowerCase();
  return trimmed || DEFAULT_SPACE_SLUG;
}

function getChannel(spaceSlug: string): SpaceStatsChannel {
  let channel = channels.get(spaceSlug);
  if (!channel) {
    channel = { current: null, listeners: new Set(), timer: null };
    channels.set(spaceSlug, channel);
  }
  return channel;
}

async function fetchStatsForSpace(spaceSlug: string) {
  const url =
    spaceSlug === DEFAULT_SPACE_SLUG
      ? '/api/stats'
      : `/api/stats?space=${encodeURIComponent(spaceSlug)}`;
  const response = await fetch(url, { cache: 'no-store' }).catch(() => null);
  if (!response?.ok) return;
  const data = (await response.json()) as Stats;
  const channel = getChannel(spaceSlug);
  channel.current = data;
  channel.listeners.forEach((listener) => listener());
}

/**
 * Refreshes live stats for a specific space, or for all currently active channels if omitted.
 */
export async function refreshStats(spaceSlug?: string) {
  if (spaceSlug !== undefined) {
    await fetchStatsForSpace(normalizeSpace(spaceSlug));
    return;
  }
  const activeSpaces = Array.from(channels.entries())
    .filter(([, channel]) => channel.listeners.size > 0)
    .map(([slug]) => slug);
  if (activeSpaces.length === 0) {
    await fetchStatsForSpace(DEFAULT_SPACE_SLUG);
    return;
  }
  await Promise.all(activeSpaces.map((slug) => fetchStatsForSpace(slug)));
}

/** One shared per-space poller for every component that shows live numbers. */
export function useStats(spaceSlug?: string) {
  const key = normalizeSpace(spaceSlug);

  const subscribe = useCallback(
    (listener: () => void) => {
      const channel = getChannel(key);
      channel.listeners.add(listener);
      channel.timer ??= setInterval(() => {
        if (!document.hidden) void fetchStatsForSpace(key);
      }, 4000);
      return () => {
        channel.listeners.delete(listener);
        if (channel.listeners.size === 0 && channel.timer) {
          clearInterval(channel.timer);
          channel.timer = null;
        }
      };
    },
    [key],
  );

  const getSnapshot = useCallback(() => getChannel(key).current, [key]);

  const stats = useSyncExternalStore(subscribe, getSnapshot, () => null);

  useEffect(() => {
    if (!getChannel(key).current) {
      void fetchStatsForSpace(key);
    }
  }, [key]);

  return stats;
}
