/**
 * State shared through `globalThis` between server.mjs, instrumentation.ts and route handlers,
 * which Next.js loads as separate module graphs. Importing this file pulls in no realtime code.
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { UserPrincipal } from '@/lib/auth/types';
import { isRealtimeEnabled } from './config';

export interface RealtimeGlobals {
  /** Set by server.mjs before Next.js starts; `next start` and `next dev` cannot take upgrades. */
  __nextstianRealtimeEntry?: boolean;
  /** Called by server.mjs for upgrades on the realtime path. */
  __nextstianRealtimeUpgrade?: (request: IncomingMessage, socket: Duplex, head: Buffer) => void;
  /** Called by server.mjs on shutdown, so rooms save before the process exits. */
  __nextstianRealtimeStop?: () => Promise<void>;
  /** Called by the page route that hands a room name to the block editor. */
  __nextstianRealtimeJoin?: (principal: UserPrincipal, pageId: string) => Promise<string | null>;
}

export const realtimeGlobals = globalThis as typeof globalThis & RealtimeGlobals;

/** Reported by the readiness check only while the switch is on; it never fails readiness. */
export function realtimeHealth(): 'ok' | 'unavailable' | undefined {
  if (!isRealtimeEnabled()) return undefined;
  return realtimeGlobals.__nextstianRealtimeUpgrade ? 'ok' : 'unavailable';
}
