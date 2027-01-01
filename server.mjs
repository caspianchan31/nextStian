/**
 * Start entry used only when realtime collaboration is switched on (NEXTSTIAN_REALTIME=1).
 * It serves the Next.js app like `next start` / `next dev` and hands WebSocket upgrades on the
 * realtime path to the collaboration module, which instrumentation.ts starts inside the Next.js
 * server. See docs/planning/2027-01-01-realtime-collab-plan.md.
 */
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    dev: { type: 'boolean', default: false },
    hostname: { type: 'string', short: 'H', default: '127.0.0.1' },
    port: { type: 'string', short: 'p', default: process.env.PORT || '3000' },
  },
});

const dev = values.dev;
const hostname = values.hostname;
const port = Number.parseInt(values.port, 10);
process.env.NODE_ENV ??= dev ? 'development' : 'production';

/* Same value as REALTIME_PATH in lib/realtime/protocol.ts; this file runs without a compiler. */
const REALTIME_PATH = '/api/realtime';
const SHUTDOWN_GRACE_MS = 8_000;

/* Lets instrumentation.ts know upgrades can reach it; `next start` never sets this. */
globalThis.__nextstianRealtimeEntry = true;

const { default: next } = await import('next');
const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();
await app.prepare();
const nextUpgrade = app.getUpgradeHandler();

function refuse(socket, status) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n`);
}

const server = createServer((req, res) => {
  void handle(req, res);
});

/*
 * Next.js attaches its own upgrade listener on the first request. It leaves paths that match no
 * route alone, so the realtime path must never become a Next.js route.
 */
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => socket.destroy());
  const pathname = (req.url ?? '/').split('?', 1)[0];
  if (pathname !== REALTIME_PATH) {
    /* Until that first request, forward upgrades such as dev HMR to Next.js here. */
    if (server.listenerCount('upgrade') === 1) void nextUpgrade(req, socket, head);
    return;
  }
  const bridge = globalThis.__nextstianRealtimeUpgrade;
  if (typeof bridge !== 'function') {
    refuse(socket, process.env.NEXTSTIAN_REALTIME?.trim() === '1' ? '503 Service Unavailable' : '404 Not Found');
    return;
  }
  bridge(req, socket, head);
});

server.listen(port, hostname, () => {
  console.log(`> Ready on http://${hostname}:${port} (${dev ? 'development' : 'production'}, realtime entry)`);
});

/* `next start` exits on these signals by itself; here rooms get to save first. */
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  server.close();
  const stop = globalThis.__nextstianRealtimeStop;
  const grace = new Promise((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS).unref());
  await Promise.race([Promise.resolve(stop?.()).catch((error) => console.error('[realtime] stop_failed', error?.message ?? error)), grace]);
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
