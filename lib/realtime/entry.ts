/**
 * The one way into a realtime room. Every check that does not need a page runs here, on the
 * plain HTTP upgrade request, before any WebSocket is opened: path, Host and Origin, the signed-in
 * cookie, and the per-user socket limit. Page access is checked again per room in rooms.ts.
 */
import type { IncomingMessage } from 'node:http';
import { STATUS_CODES } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import { assertTrustedRequest } from '@/lib/auth/network';
import { REALTIME_PATH } from './protocol';
import { sessionUser, type Realtime } from './rooms';

export type UpgradeHandler = (request: IncomingMessage, socket: Duplex, head: Buffer) => Promise<void>;

/** What a room needs to look the session up again; everything else in the request is dropped. */
const SESSION_HEADERS = ['cookie', 'host', 'x-forwarded-host', 'x-forwarded-proto'];

function headersOf(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}

function refuse(socket: Duplex, status: number) {
  if (socket.writable) {
    const body = STATUS_CODES[status] ?? 'Error';
    socket.write(
      `HTTP/1.1 ${status} ${body}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n` +
        `Content-Length: ${Buffer.byteLength(body)}\r\nCache-Control: no-store\r\n\r\n${body}`,
    );
  }
  socket.destroy();
}

export function createUpgradeHandler(realtime: Realtime): UpgradeHandler {
  const server = new WebSocketServer({
    noServer: true,
    maxPayload: realtime.limits.maxMessageBytes,
    perMessageDeflate: false,
  });
  const socketsByUser = new Map<string, number>();

  return async (request, socket, head) => {
    socket.on('error', () => socket.destroy());
    try {
      const pathname = (request.url ?? '/').split('?', 1)[0];
      if (pathname !== REALTIME_PATH || request.method !== 'GET') return refuse(socket, 404);

      const headers = headersOf(request);
      /* A browser always sends Origin on a WebSocket; it must match the host, like any write. */
      if (!headers.get('origin')) return refuse(socket, 403);
      try {
        assertTrustedRequest(headers);
      } catch {
        return refuse(socket, 403);
      }
      /* API keys, OAuth tokens and MCP clients never join a room. */
      if (headers.has('authorization')) return refuse(socket, 403);

      const principal = await sessionUser(headers);
      if (!principal) return refuse(socket, 401);

      const userId = principal.userId;
      const open = socketsByUser.get(userId) ?? 0;
      if (open >= realtime.limits.maxConnectionsPerUser) return refuse(socket, 429);
      socketsByUser.set(userId, open + 1);
      socket.once('close', () => {
        const left = (socketsByUser.get(userId) ?? 1) - 1;
        if (left > 0) socketsByUser.set(userId, left);
        else socketsByUser.delete(userId);
      });

      const session = new Headers();
      for (const name of SESSION_HEADERS) {
        const value = headers.get(name);
        if (value) session.set(name, value);
      }
      server.handleUpgrade(request, socket, head, (websocket) => {
        realtime.accept(websocket, request, { principal, session });
      });
    } catch {
      refuse(socket, 500);
    }
  };
}
