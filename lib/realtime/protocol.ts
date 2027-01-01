/**
 * Names shared by the realtime server and its clients. Keep this file free of server imports so
 * the browser side can use it too.
 */

/** The only path the realtime entry accepts WebSocket upgrades on. It must never be a Next.js route. */
export const REALTIME_PATH = '/api/realtime';

/** The Yjs fragment that holds the block editor document. */
export const FIELD = 'default';
/**
 * A Yjs map only the server writes, once per injected version. A version that only deletes adds
 * nothing to the server's clock; this entry does, so a client's state vector shows what it saw.
 */
export const INJECTION_FIELD = 'nextstian-injections';

/** Close and refusal reasons a client sees. */
export const CLOSE_REVOKED = 'permission-revoked';
export const CLOSE_REBUILT = 'room-rebuilt';
/** The page was deleted; nothing in the room is saved any more. */
export const CLOSE_DELETED = 'page-deleted';
export const DENY_STALE = 'stale-generation';
export const DENY_UNAUTHENTICATED = 'unauthenticated';
export const DENY_FORBIDDEN = 'forbidden';
export const DENY_SOURCE_ONLY = 'source-mode-only';
export const DENY_FULL = 'room-full';

/** Sent after the server writes a new version into a room; the client echoes it once applied. */
export const INJECTED = 'injected';
export const INJECTED_ACK = 'injected-ack';
