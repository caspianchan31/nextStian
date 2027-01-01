/**
 * Load test for realtime collaboration against a running site with NEXTSTIAN_REALTIME=1.
 *
 * Signs in with an owner or admin account, creates temporary editor accounts and pages, opens
 * several realtime connections per account and page, and has every connection type for a while.
 * Records how long edits take to reach the other connections, server memory from
 * /api/admin/metrics, how long the reading page takes to render, and whether every edit ended up
 * in the saved page. Temporary pages and accounts are removed at the end, also after Ctrl+C.
 *
 *   NEXTSTIAN_LOAD_PASSWORD=... npm run realtime:load -- --url https://docs.example.com --email admin@example.com
 *
 * See docs/guides/realtime.md for the options and how to read the report.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import * as Y from 'yjs';
import { FIELD } from '../lib/realtime/protocol';
import { cookieOf, createSite, fail as failWith, leaveRoom, parseSiteUrl, sleep, typeInto, type RoomConnection, type Session } from './realtime-site';

const fail = (message: string): never => failWith('realtime-load', message);

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    email: { type: 'string' },
    space: { type: 'string', default: 'main' },
    pages: { type: 'string', default: '5' },
    users: { type: 'string', default: '4' },
    tabs: { type: 'string', default: '2' },
    duration: { type: 'string', default: '60' },
    interval: { type: 'string', default: '1000' },
    out: { type: 'string' },
    keep: { type: 'boolean', default: false },
    cleanup: { type: 'string' },
  },
});

function count(name: 'pages' | 'users' | 'tabs' | 'duration' | 'interval', min: number, max: number): number {
  const value = Number(values[name]);
  if (!Number.isInteger(value) || value < min || value > max) fail(`--${name} must be a whole number from ${min} to ${max}`);
  return value;
}

const base = parseSiteUrl('realtime-load', values.url);
if (!values.email) fail('--email is required');
const password = process.env.NEXTSTIAN_LOAD_PASSWORD ?? '';
if (!password) fail('set the password in NEXTSTIAN_LOAD_PASSWORD');
const space = values.space!;
const pages = count('pages', 1, 50);
const users = count('users', 1, 20);
const tabs = count('tabs', 1, 8);
const durationMs = count('duration', 5, 3600) * 1000;
const intervalMs = count('interval', 50, 60_000);
/* Defaults in lib/realtime/config.ts; going over them tests refusals, not load. */
if (!values.cleanup && pages * tabs > 16) fail('--pages × --tabs is over the 16 connections one user may hold');
if (!values.cleanup && users * tabs > 32) fail('--users × --tabs is over the 32 connections one page may hold');

const runId = values.cleanup ?? `rtload-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
if (!/^rtload-[a-z0-9]+-[a-f0-9]+$/.test(runId)) fail('--cleanup takes a run id such as rtload-mabc123-1f2e3d');
const pagePath = (index: number) => `${runId}-${index}.mdx`;
const docQuery = (index: number) => `space=${encodeURIComponent(space)}&path=${encodeURIComponent(pagePath(index))}`;
const readUrl = (index: number) => `/docs/${encodeURIComponent(space)}/${runId}-${index}`;
const userEmail = (index: number) => `${runId}-${index}@example.com`;
const site = createSite(base);
const { call, json } = site;

/* ---------- Measurements ---------- */

function summary(list: number[]) {
  const sorted = Float64Array.from(list).sort();
  const at = (p: number) =>
    sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]) : null;
  return { n: sorted.length, p50: at(50), p95: at(95), p99: at(99), max: at(100) };
}

const mib = (bytes: number | null) => (bytes === null ? null : Math.round((bytes / 1024 / 1024) * 10) / 10);

interface MemorySample {
  rssMiB: number | null;
  heapUsedMiB: number | null;
}

async function memory(admin: Session): Promise<MemorySample | null> {
  const response = await call(admin, 'GET', '/api/admin/metrics').catch(() => null);
  if (!response?.ok) return null;
  const text = await response.text();
  const gauge = (name: string) => {
    const match = new RegExp(`^${name} (\\S+)$`, 'm').exec(text);
    return match ? Number(match[1]) : null;
  };
  return {
    rssMiB: mib(gauge('nextstian_process_resident_memory_bytes')),
    heapUsedMiB: mib(gauge('nextstian_nodejs_heap_used_bytes')),
  };
}

/** Full response time of the reading page, which the server renders on each request. */
async function renderMs(session: Session, index: number): Promise<number | null> {
  const started = performance.now();
  const response = await call(session, 'GET', readUrl(index)).catch(() => null);
  if (!response) return null;
  await response.arrayBuffer();
  return response.ok ? performance.now() - started : null;
}

/* ---------- Realtime connections ---------- */

const MARKER = /ldt(\d+)x/g;

interface Connection {
  id: number;
  page: number;
  room: RoomConnection;
}

interface Edit {
  page: number;
  sentAt: number;
  waiting: Set<number>;
}

const edits = new Map<number, Edit>();
const delivery: number[] = [];
const connections: Connection[] = [];
let nextEdit = 0;

async function connect(session: Session, documentId: string, page: number): Promise<void> {
  const room = await site.joinRoom(session, documentId);
  const connection: Connection = { id: connections.length, page, room };
  connections.push(connection);
  room.ydoc.getXmlFragment(FIELD).observeDeep((events, transaction) => {
    if (transaction.local) return;
    for (const event of events) {
      if (!(event.target instanceof Y.XmlText)) continue;
      for (const part of event.delta) {
        if (typeof part.insert !== 'string') continue;
        for (const match of part.insert.matchAll(MARKER)) {
          const edit = edits.get(Number(match[1]));
          if (edit?.waiting.delete(connection.id)) delivery.push(performance.now() - edit.sentAt);
        }
      }
    }
  });
}

function type(connection: Connection) {
  const id = nextEdit++;
  const waiting = new Set(
    connections
      .filter((other) => other.page === connection.page && other !== connection && other.room.ready && !other.room.closed)
      .map((other) => other.id),
  );
  edits.set(id, { page: connection.page, sentAt: performance.now(), waiting });
  if (!typeInto(connection.room, connection.id + id, ` ldt${id}x`)) edits.delete(id);
}

/* ---------- Clean up ---------- */

const created = { pages: new Set<number>(), users: new Set<string>(), invitations: new Set<string>() };

async function cleanup(admin: Session) {
  for (const connection of connections) leaveRoom(connection.room);
  connections.length = 0;
  let pagesRemoved = 0;
  let usersRemoved = 0;
  for (const index of [...created.pages]) {
    const response = await call(admin, 'DELETE', `/api/admin/doc?${docQuery(index)}`);
    await response.arrayBuffer();
    if (response.ok || response.status === 404) {
      pagesRemoved++;
      created.pages.delete(index);
    } else console.error(`  could not delete ${pagePath(index)}: ${response.status}`);
  }
  for (const id of [...created.invitations]) {
    const response = await call(admin, 'DELETE', '/api/admin/invitations', { id }).catch(() => null);
    await response?.arrayBuffer();
    created.invitations.delete(id);
  }
  for (const id of [...created.users]) {
    const response = await call(admin, 'DELETE', '/api/admin/users', { id });
    await response.arrayBuffer();
    if (response.ok || response.status === 404) {
      usersRemoved++;
      created.users.delete(id);
    } else console.error(`  could not remove account ${id}: ${response.status}`);
  }
  console.log(`cleaned up ${runId}: ${pagesRemoved} pages deleted (kept in the space's deleted list), ${usersRemoved} accounts removed`);
}

async function cleanupOnly(admin: Session) {
  for (let index = 0; index < pages; index++) created.pages.add(index);
  const list = await json<{ users: { id: string; email: string }[] }>(admin, 'GET', '/api/admin/users');
  for (const user of list.users) if (user.email.startsWith(`${runId}-`)) created.users.add(user.id);
  await cleanup(admin);
}

/* ---------- Run ---------- */

const PARAGRAPHS = Array.from({ length: 12 }, (_, index) => `第 ${index + 1} 段，实时协作压测用。`).join('\n\n');

async function main() {
  const admin = await site.signIn(values.email!, password);
  if (values.cleanup) return cleanupOnly(admin);

  const health = await json<{ realtime?: string }>(null, 'GET', '/api/health/ready');
  if (health.realtime !== 'ok') fail(`readiness reports realtime ${JSON.stringify(health.realtime ?? 'missing')}; switch it on first`);

  let stopping = false;
  process.on('SIGINT', () => {
    if (stopping) process.exit(130);
    stopping = true;
    console.log('\ninterrupted, cleaning up…');
    void (values.keep ? Promise.resolve() : cleanup(admin)).finally(() => process.exit(130));
  });

  const connectionsWanted = pages * users * tabs;
  const report: Record<string, unknown> = {
    runId,
    url: site.origin,
    startedAt: new Date().toISOString(),
    settings: { pages, users, tabs, connections: connectionsWanted, durationMs, intervalMs },
  };
  try {
    console.log(`run ${runId}: ${pages} pages, ${users} temporary accounts, ${connectionsWanted} connections`);
    const documents: string[] = [];
    for (let index = 0; index < pages; index++) {
      await json(admin, 'POST', '/api/admin/doc', { space, path: pagePath(index), title: `Realtime load ${index + 1}`, content: PARAGRAPHS });
      created.pages.add(index);
      documents.push((await json<{ docId: string }>(admin, 'GET', `/api/admin/doc?${docQuery(index)}`)).docId);
    }
    const sessions: Session[] = [];
    for (let index = 0; index < users; index++) {
      const invitation = await json<{ token: string; invitation: { id: string } }>(admin, 'POST', '/api/admin/invitations', {
        email: userEmail(index),
        role: 'member',
        spaceRole: 'editor',
        expiresInDays: 1,
      });
      created.invitations.add(invitation.invitation.id);
      const response = await call(null, 'POST', '/api/auth/invite', {
        action: 'accept',
        token: invitation.token,
        email: userEmail(index),
        name: `Load ${index + 1}`,
        password: `Load-${randomBytes(18).toString('base64url')}`,
      });
      const body = (await response.json().catch(() => ({}))) as { user?: { id: string } };
      if (!response.ok || !body.user) throw new Error(`accepting invitation ${index + 1} → ${response.status}`);
      created.invitations.delete(invitation.invitation.id);
      created.users.add(body.user.id);
      sessions.push({ cookie: cookieOf(response) });
    }
    if (space !== 'main') console.log('  note: invitations grant the main space only; add the accounts to this space by hand');

    for (let index = 0; index < pages; index++) await renderMs(admin, index);
    const baselineRender: number[] = [];
    for (let round = 0; round < 10; round++) {
      const ms = await renderMs(admin, round % pages);
      if (ms !== null) baselineRender.push(ms);
    }
    const before = await memory(admin);
    if (!before) console.log('  note: /api/admin/metrics is not readable with this account; memory is not recorded');

    const connectMs: number[] = [];
    const failures: string[] = [];
    const jobs: Array<() => Promise<void>> = [];
    for (let user = 0; user < users; user++) {
      for (let page = 0; page < pages; page++) {
        for (let tab = 0; tab < tabs; tab++) {
          jobs.push(async () => {
            const started = performance.now();
            try {
              await connect(sessions[user], documents[page], page);
              connectMs.push(performance.now() - started);
            } catch (error) {
              failures.push((error as Error).message);
            }
          });
        }
      }
    }
    for (let start = 0; start < jobs.length; start += 8) await Promise.all(jobs.slice(start, start + 8).map((job) => job()));
    const connected = await memory(admin);
    console.log(`  ${connectMs.length} connected, ${failures.length} failed; typing for ${durationMs / 1000}s`);

    const memorySamples: MemorySample[] = [before, connected].filter((sample): sample is MemorySample => sample !== null);
    const loadRender: number[] = [];
    const started = Date.now();
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const connection of connections) {
      const tick = () => {
        if (Date.now() - started >= durationMs || connection.room.closed) return;
        type(connection);
        timers[connection.id] = setTimeout(tick, intervalMs * (0.5 + Math.random()));
      };
      timers[connection.id] = setTimeout(tick, Math.random() * intervalMs);
    }
    let round = 0;
    while (Date.now() - started < durationMs) {
      const ms = await renderMs(admin, round % pages);
      if (ms !== null) loadRender.push(ms);
      if (++round % 3 === 0) {
        const sample = await memory(admin);
        if (sample) memorySamples.push(sample);
      }
      await sleep(2000);
    }
    timers.forEach((timer) => clearTimeout(timer));
    const typedAt = Date.now();
    await sleep(3000);
    const missed = [...edits.values()].reduce((sum, edit) => sum + edit.waiting.size, 0);

    /* The room saves about 2 s after typing stops; every marker sent must end up in the saved page. */
    const sentPerPage = Array.from({ length: pages }, () => new Set<number>());
    for (const [id, edit] of edits) sentPerPage[edit.page].add(id);
    let lost = 0;
    let savedAfterMs: number | null = null;
    for (;;) {
      lost = 0;
      for (let index = 0; index < pages; index++) {
        const doc = await json<{ content: string }>(admin, 'GET', `/api/admin/doc?${docQuery(index)}`);
        const saved = new Set([...doc.content.matchAll(MARKER)].map((match) => Number(match[1])));
        for (const id of sentPerPage[index]) if (!saved.has(id)) lost++;
      }
      if (lost === 0) {
        savedAfterMs = Date.now() - typedAt;
        break;
      }
      if (Date.now() - typedAt > 30_000) break;
      await sleep(1000);
    }
    const closedDuringRun = connections.filter((connection) => connection.room.closed).map((connection) => connection.room.closed);
    const peak = memorySamples.reduce<MemorySample | null>(
      (top, sample) => (!top || (sample.rssMiB ?? 0) > (top.rssMiB ?? 0) ? sample : top),
      null,
    );

    let afterCleanup: MemorySample | null = null;
    if (!values.keep) {
      await cleanup(admin);
      await sleep(5000);
      afterCleanup = await memory(admin);
    }

    Object.assign(report, {
      connect: { ok: connectMs.length, failed: failures.length, failures: [...new Set(failures)], ms: summary(connectMs) },
      edits: { sent: edits.size, deliveries: delivery.length, missedDeliveries: missed, latencyMs: summary(delivery) },
      saved: { markersLost: lost, allSavedAfterMs: savedAfterMs },
      closedDuringRun,
      renderMs: { baseline: summary(baselineRender), underLoad: summary(loadRender) },
      memoryMiB: { before, connected, peak, afterCleanup },
      finishedAt: new Date().toISOString(),
    });
    console.log(JSON.stringify(report, null, 2));
    if (values.out) writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`);
    if (lost > 0 || failures.length > 0 || missed > 0) process.exitCode = 2;
  } finally {
    if (values.keep) console.log(`kept ${runId}; remove it later with --cleanup ${runId} --pages ${pages}`);
    else if (created.pages.size || created.users.size || created.invitations.size) await cleanup(admin);
  }
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (error) => {
    console.error(`realtime-load: ${(error as Error).message}`);
    process.exit(1);
  },
);
