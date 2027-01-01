/**
 * How the rest of the app tells realtime rooms about writes and access changes. The running rooms
 * are found through `globalThis`, because Next.js loads route handlers and instrumentation.ts as
 * separate module graphs. Importing this file pulls in no realtime code, and while realtime is off
 * (or no page has a room) every call passes straight through.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** What lib/realtime/rooms.ts registers while it runs. */
export interface RealtimeHooks {
  /** Page IDs that currently have a room, opened or only handed to a page load. */
  livePages(): string[];
  /** Saves the rooms of these pages, runs the write, then updates or rebuilds the rooms. */
  externalWrite<T>(pageIds: readonly string[], write: () => Promise<T>): Promise<T>;
  /** Saves the rooms of these pages now. */
  flushPages(pageIds: readonly string[]): Promise<void>;
  /** A write in this space committed; rooms whose page moved on catch up in the background. */
  pagesChanged(spaceId: string): void;
  /** Rechecks every connection in the space, or in every space. */
  accessChanged(spaceId?: string): Promise<void>;
}

interface HookGlobals {
  __nextstianRealtimeHooks?: RealtimeHooks;
  /** Pages whose room lock the current async call already holds, shared across module graphs. */
  __nextstianRealtimeHeld?: AsyncLocalStorage<ReadonlySet<string>>;
}

const hookGlobals = globalThis as typeof globalThis & HookGlobals;

function heldStore(): AsyncLocalStorage<ReadonlySet<string>> {
  hookGlobals.__nextstianRealtimeHeld ??= new AsyncLocalStorage();
  return hookGlobals.__nextstianRealtimeHeld;
}

export function registerRealtimeHooks(hooks: RealtimeHooks): void {
  hookGlobals.__nextstianRealtimeHooks = hooks;
}

export function unregisterRealtimeHooks(hooks: RealtimeHooks): void {
  if (hookGlobals.__nextstianRealtimeHooks === hooks) hookGlobals.__nextstianRealtimeHooks = undefined;
}

/** Pages the current call holds; a nested write to them must not wait for their lock again. */
export function heldPages(): ReadonlySet<string> {
  return heldStore().getStore() ?? new Set();
}

/** Runs `task` as the holder of these pages' room locks. */
export function holdingPages<T>(pageIds: readonly string[], task: () => Promise<T>): Promise<T> {
  const held = new Set([...heldPages(), ...pageIds]);
  return heldStore().run(held, task);
}

/** Page IDs with a room that the current call does not hold yet; empty while realtime is off. */
export function liveRoomPages(): string[] {
  const hooks = hookGlobals.__nextstianRealtimeHooks;
  if (!hooks) return [];
  const held = heldPages();
  return hooks.livePages().filter((pageId) => !held.has(pageId));
}

/**
 * Wraps a write that does not come from a room: MCP, REST, source saves, restores, proposals,
 * imports, moves and deletes. `targets` is only called when some page has a room.
 */
export async function withRealtimeWrite<T>(
  targets: (livePages: readonly string[]) => Promise<readonly string[]>,
  write: () => Promise<T>,
): Promise<T> {
  const hooks = hookGlobals.__nextstianRealtimeHooks;
  const live = liveRoomPages();
  if (!hooks || live.length === 0) return write();
  const pageIds = (await targets(live)).filter((pageId) => live.includes(pageId));
  if (pageIds.length === 0) return write();
  return hooks.externalWrite(pageIds, write);
}

/** Saves the rooms of the target pages first, such as before revisions are listed. */
export async function flushRealtimePages(
  targets: (livePages: readonly string[]) => Promise<readonly string[]>,
): Promise<void> {
  const hooks = hookGlobals.__nextstianRealtimeHooks;
  const live = liveRoomPages();
  if (!hooks || live.length === 0) return;
  const pageIds = (await targets(live)).filter((pageId) => live.includes(pageId));
  if (pageIds.length) await hooks.flushPages(pageIds).catch(() => undefined);
}

/** Called after any document write in a space commits. Never throws and never waits for a room. */
export function realtimePagesChanged(spaceId: string): void {
  try {
    hookGlobals.__nextstianRealtimeHooks?.pagesChanged(spaceId);
  } catch {
    /* Rooms catch up on their next save, which sees the new version. */
  }
}

/**
 * Called after a change that can take away access commits: roles, memberships, page permissions,
 * users, sessions, keys. Never throws; the 30 second sweep is the fallback.
 */
export async function realtimeAccessChanged(spaceId?: string): Promise<void> {
  try {
    await hookGlobals.__nextstianRealtimeHooks?.accessChanged(spaceId);
  } catch {
    /* The periodic sweep rechecks every connection anyway. */
  }
}
