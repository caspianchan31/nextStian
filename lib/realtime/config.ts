/** Realtime collaboration is off unless this is exactly `1`. */
export function isRealtimeEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.NEXTSTIAN_REALTIME?.trim() === '1';
}

export interface RealtimeLimits {
  /** Largest single WebSocket message, checked before authentication. */
  maxMessageBytes: number;
  /** Updates a room may take in before it is saved and rebuilt from the saved version. */
  maxRoomBytes: number;
  /** Open connections to one page. */
  maxConnectionsPerPage: number;
  /** Open sockets, and page connections across all pages, of one user. */
  maxConnectionsPerUser: number;
  /** Pages held in memory at once. */
  maxRooms: number;
  /** A socket that has not joined a page by then is closed. */
  authenticationTimeoutMs: number;
  /** A socket that sends nothing for this long is closed. */
  idleTimeoutMs: number;
  /** How long an empty room stays in memory, so a short network drop does not rebuild it. */
  roomIdleMs: number;
  /** How long a room handed to a page load waits for its first connection. */
  joinTtlMs: number;
}

/*
 * Page size is capped by the block editor limits in lib/editor/document.ts. These numbers are a
 * starting point; the load test before release decides the final ones.
 */
export const DEFAULT_REALTIME_LIMITS: RealtimeLimits = {
  maxMessageBytes: 1024 * 1024,
  maxRoomBytes: 8 * 1024 * 1024,
  maxConnectionsPerPage: 32,
  maxConnectionsPerUser: 16,
  maxRooms: 200,
  authenticationTimeoutMs: 10_000,
  idleTimeoutMs: 60_000,
  roomIdleMs: 30_000,
  joinTtlMs: 5 * 60_000,
};
