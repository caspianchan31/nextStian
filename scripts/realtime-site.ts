/**
 * What scripts/realtime-load.ts and scripts/realtime-drill.ts share: signing in to a running site
 * over HTTP, and joining a page's realtime room the way the block editor does.
 */
import { HocuspocusProvider } from '@hocuspocus/provider';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { FIELD, INJECTED, INJECTED_ACK } from '../lib/realtime/protocol';

export interface Session {
  cookie: string;
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function fail(script: string, message: string): never {
  console.error(`${script}: ${message}`);
  process.exit(1);
}

export function parseSiteUrl(script: string, value: string | undefined): URL {
  if (!value) fail(script, '--url is required');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail(script, '--url is not a URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') fail(script, '--url must be http or https');
  return url;
}

export function cookieOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((line) => line.split(';', 1)[0])
    .filter((pair) => !pair.endsWith('='))
    .join('; ');
}

/** A browser sends its cookie and Origin with the upgrade; the built-in WebSocket cannot. */
function socketWith(headers: Record<string, string>) {
  return class extends WebSocket {
    constructor(address: string | URL, protocols?: string | string[]) {
      super(address, protocols, { headers });
      this.on('error', () => undefined);
    }
  };
}

export interface RoomConnection {
  provider: HocuspocusProvider;
  ydoc: Y.Doc;
  ready: boolean;
  /** Why the server closed or refused the connection, once it did. */
  closed: string | null;
  /** Set whenever the connection drops, with or without a reason. */
  dropped: boolean;
  unsynced: number;
}

export function createSite(base: URL) {
  const origin = base.origin;

  async function call(session: Session | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(new URL(path, origin), {
        method,
        headers: {
          Origin: origin,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(session ? { Cookie: session.cookie } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
      });
      if (response.status !== 429 || attempt >= 5) return response;
      const wait = Math.min(Number(response.headers.get('retry-after')) || 10, 90);
      await response.arrayBuffer();
      console.log(`  rate limited on ${method} ${path.split('?', 1)[0]}, waiting ${wait}s`);
      await sleep(wait * 1000);
    }
  }

  async function json<T>(session: Session | null, method: string, path: string, body?: unknown): Promise<T> {
    const response = await call(session, method, path, body);
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path.split('?', 1)[0]} → ${response.status} ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : {}) as T;
  }

  async function signIn(email: string, password: string): Promise<Session> {
    const response = await call(null, 'POST', '/api/admin/session', { email, password });
    if (!response.ok) throw new Error(`sign in failed: ${response.status} ${(await response.text()).slice(0, 200)}`);
    const cookie = cookieOf(response);
    if (!cookie) throw new Error('sign in returned no session cookie');
    return { cookie };
  }

  /**
   * Asks for the page's room as the editor does, connects and waits until the room is ready for
   * typing: synced, and the first injected version confirmed.
   */
  async function joinRoom(session: Session, documentId: string): Promise<RoomConnection> {
    const answer = await json<{ room: string | null; path?: string }>(session, 'POST', '/api/admin/doc/realtime', { documentId });
    if (!answer.room || !answer.path) throw new Error('no room handed out (switch off, or the realtime entry is not running)');
    const ydoc = new Y.Doc();
    const scheme = base.protocol === 'https:' ? 'wss' : 'ws';
    let synced = false;
    let injected = false;
    const connection: RoomConnection = { ydoc, ready: false, closed: null, dropped: false, unsynced: 0, provider: null! };
    connection.provider = new HocuspocusProvider({
      url: `${scheme}://${base.host}${answer.path}`,
      name: answer.room,
      document: ydoc,
      WebSocketPolyfill: socketWith({ cookie: session.cookie, origin }),
      onSynced: ({ state }) => {
        synced = state;
        connection.ready = synced && injected;
      },
      onStateless: ({ payload }) => {
        const [kind, id] = payload.split(':');
        if (kind !== INJECTED) return;
        connection.provider.sendStateless(`${INJECTED_ACK}:${id}`);
        injected = true;
        connection.ready = synced && injected;
      },
      onAuthenticationFailed: ({ reason }) => {
        connection.closed = `refused: ${reason}`;
      },
      onClose: ({ event }) => {
        connection.dropped = true;
        connection.ready = false;
        if (event.reason) connection.closed = event.reason;
      },
      onUnsyncedChanges: ({ number }) => {
        connection.unsynced = number;
      },
    });
    const started = Date.now();
    while (!connection.ready) {
      if (connection.closed || connection.dropped) {
        leaveRoom(connection);
        throw new Error(`connection closed: ${connection.closed ?? 'dropped'}`);
      }
      if (Date.now() - started > 15_000) {
        leaveRoom(connection);
        throw new Error('connection did not sync within 15 s');
      }
      await sleep(20);
    }
    return connection;
  }

  return { origin, call, json, signIn, joinRoom };
}

export function leaveRoom(connection: RoomConnection) {
  connection.provider.destroy();
  connection.ydoc.destroy();
}

/** Types at the end of one of the page's top level paragraphs, the way the editor binding does. */
export function typeInto(connection: RoomConnection, paragraphIndex: number, text: string): boolean {
  const paragraphs = connection.ydoc
    .getXmlFragment(FIELD)
    .toArray()
    .filter((item): item is Y.XmlElement => item instanceof Y.XmlElement && item.nodeName === 'paragraph');
  if (!paragraphs.length) return false;
  const paragraph = paragraphs[paragraphIndex % paragraphs.length];
  const last = paragraph.get(paragraph.length - 1);
  connection.ydoc.transact(() => {
    if (last instanceof Y.XmlText) last.insert(last.length, text);
    else paragraph.insert(paragraph.length, [new Y.XmlText(text)]);
  });
  return true;
}
