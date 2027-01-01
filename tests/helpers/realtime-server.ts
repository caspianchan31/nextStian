/** Serves lib/realtime over a local HTTP server the way server.mjs does, with real sign-in cookies. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hashPassword } from 'better-auth/crypto';
import WebSocket from 'ws';
import { getAuth } from '@/lib/auth/better-auth';
import type { UserPrincipal } from '@/lib/auth/types';
import { ensureDbReady, schema } from '@/lib/db';
import { createUpgradeHandler } from '@/lib/realtime/entry';
import { REALTIME_PATH } from '@/lib/realtime/protocol';
import { startRealtime, type Realtime, type RealtimeOptions } from '@/lib/realtime/rooms';

export interface RealtimeServer {
  readonly realtime: Realtime;
  /** The realtime WebSocket URL. */
  url: string;
  /** The page origin a browser on this server sends. */
  origin: string;
  /** Stops the rooms and starts fresh ones on the same port, like a process restart. */
  restart(options?: { crash?: boolean }): Promise<void>;
  stop(options?: { crash?: boolean }): Promise<void>;
  /** The server side of this user's latest socket, to hold back what the server reads from it. */
  socketOf(userId: string): WebSocket | undefined;
}

export async function serveRealtime(options: RealtimeOptions = {}): Promise<RealtimeServer> {
  const sockets = new Map<string, WebSocket>();
  const started = async () => {
    const next = await startRealtime(options);
    const accept = next.accept.bind(next);
    next.accept = (socket, request, identity) => {
      sockets.set(identity.principal.userId, socket);
      accept(socket, request, identity);
    };
    return next;
  };
  let realtime = await started();
  let upgrade = createUpgradeHandler(realtime);
  const http = createServer((_request, response) => {
    response.statusCode = 404;
    response.end();
  });
  http.on('upgrade', (request, socket, head) => void upgrade(request, socket, head));
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;
  return {
    get realtime() {
      return realtime;
    },
    url: `ws://127.0.0.1:${port}${REALTIME_PATH}`,
    origin: `http://127.0.0.1:${port}`,
    async restart(stopOptions) {
      await realtime.stop(stopOptions);
      realtime = await started();
      upgrade = createUpgradeHandler(realtime);
    },
    async stop(stopOptions) {
      await realtime.stop(stopOptions);
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
    socketOf: (userId) => sockets.get(userId),
  };
}

const PASSWORD = 'realtime-test-password';

/** Gives an existing user a password and signs in through Better Auth; returns the Cookie header. */
export async function signIn(user: UserPrincipal): Promise<string> {
  const db = await ensureDbReady();
  await db
    .insert(schema.account)
    .values({
      id: `account-${user.userId}`,
      accountId: user.userId,
      providerId: 'credential',
      userId: user.userId,
      password: await hashPassword(PASSWORD),
    })
    .onConflictDoNothing();
  const headers = new Headers({ host: '127.0.0.1:3000' });
  const auth = await getAuth(headers);
  const response = await auth.api.signInEmail({ body: { email: user.email, password: PASSWORD }, headers, asResponse: true });
  const cookie = response.headers
    .getSetCookie()
    .map((value) => value.split(';', 1)[0])
    .join('; ');
  if (!cookie.includes('session_token=')) throw new Error(`sign in failed for ${user.email}: ${response.status}`);
  return cookie;
}

/** A `ws` client class that sends these headers, as a browser sends its cookie and Origin. */
export function socketWith(headers: Record<string, string>): new (address: string | URL, protocols?: string | string[]) => WebSocket {
  return class extends WebSocket {
    constructor(address: string | URL, protocols?: string | string[]) {
      super(address, protocols, { headers });
      /* A browser socket closed while connecting fails quietly; `ws` emits an error instead. */
      this.on('error', () => undefined);
    }

    /* A browser drops messages that arrive after `close()`; `ws` still delivers them. */
    override emit(event: string | symbol, ...args: unknown[]): boolean {
      if (event === 'message' && this.readyState !== WebSocket.OPEN) return false;
      return super.emit(event, ...args);
    }
  };
}

/** Opens a raw upgrade and reports the HTTP status of a refusal, or 101 when it was accepted. */
export function upgradeStatus(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers });
    socket.once('open', () => {
      socket.terminate();
      resolve(101);
    });
    socket.once('unexpected-response', (_request, response) => {
      resolve(response.statusCode ?? 0);
      socket.terminate();
    });
    socket.on('error', (error) => reject(error));
  });
}
