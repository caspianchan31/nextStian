/**
 * Switch-off drill for realtime collaboration against a running site, in two phases around a
 * restart that turns NEXTSTIAN_REALTIME off.
 *
 *   export NEXTSTIAN_LOAD_PASSWORD=...
 *   # 1. Switch on: creates a temporary page, joins its room and keeps typing. Leave it running.
 *   npm run realtime:drill -- --phase on --url https://docs.example.com --email admin@example.com --state drill.json
 *   # 2. While it types, remove NEXTSTIAN_REALTIME and restart the site. Phase on notices the
 *   #    connection drop, writes what the server confirmed to --state and exits.
 *   # 3. Switch off: checks nothing confirmed was lost, realtime is gone, single-user saving and
 *   #    MCP read and write work, then deletes the page and the temporary API key.
 *   npm run realtime:drill -- --phase off --url https://docs.example.com --email admin@example.com --state drill.json
 *
 * Exit code 0 when every check passes, 2 when one fails, 1 when the script itself fails.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createSite, fail as failWith, leaveRoom, parseSiteUrl, sleep, typeInto, type Session } from './realtime-site';

const fail = (message: string): never => failWith('realtime-drill', message);

const { values } = parseArgs({
  options: {
    phase: { type: 'string' },
    url: { type: 'string' },
    email: { type: 'string' },
    space: { type: 'string', default: 'main' },
    state: { type: 'string' },
    /* Phase on gives up waiting for the restart after this many seconds. */
    wait: { type: 'string', default: '600' },
  },
});

const base = parseSiteUrl('realtime-drill', values.url);
if (values.phase !== 'on' && values.phase !== 'off') fail('--phase must be "on" or "off"');
if (!values.email) fail('--email is required');
if (!values.state) fail('--state <file> is required');
const password = process.env.NEXTSTIAN_LOAD_PASSWORD ?? '';
if (!password) fail('set the password in NEXTSTIAN_LOAD_PASSWORD');
const waitMs = Number(values.wait) * 1000;
if (!Number.isInteger(waitMs) || waitMs < 10_000) fail('--wait must be at least 10 seconds');

const site = createSite(base);
const { call, json } = site;

interface DrillState {
  runId: string;
  space: string;
  path: string;
  docId: string;
  versionBefore: number;
  typed: number;
  /** Markers the server acknowledged before the connection dropped; none may be lost. */
  confirmed: number[];
  dropReason: string | null;
}

const markerOf = (id: number) => ` drl${id}q`;
const MARKER = /drl(\d+)q/g;
const docQuery = (state: Pick<DrillState, 'space' | 'path'>) =>
  `space=${encodeURIComponent(state.space)}&path=${encodeURIComponent(state.path)}`;

async function phaseOn(admin: Session) {
  const health = await json<{ realtime?: string }>(null, 'GET', '/api/health/ready');
  if (health.realtime !== 'ok') fail(`readiness reports realtime ${JSON.stringify(health.realtime ?? 'missing')}; switch it on first`);
  const runId = `rtdrill-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const space = values.space!;
  const path = `${runId}.mdx`;
  await json(admin, 'POST', '/api/admin/doc', { space, path, title: 'Realtime switch-off drill', content: '第一段。\n\n第二段。' });
  const doc = await json<{ docId: string; version: number }>(admin, 'GET', `/api/admin/doc?${docQuery({ space, path })}`);
  const state: DrillState = { runId, space, path, docId: doc.docId, versionBefore: doc.version, typed: 0, confirmed: [], dropReason: null };
  writeFileSync(values.state!, `${JSON.stringify(state, null, 2)}\n`);

  const room = await site.joinRoom(admin, doc.docId);
  console.log(`typing into ${space}/${path}; switch realtime off and restart the site now`);
  const pending: number[] = [];
  const started = Date.now();
  while (!room.dropped && Date.now() - started < waitMs) {
    /* No unsynced changes: the server has taken everything typed so far. */
    if (room.unsynced === 0 && pending.length) state.confirmed.push(...pending.splice(0));
    const id = state.typed++;
    if (typeInto(room, id, markerOf(id))) pending.push(id);
    await sleep(300);
  }
  state.dropReason = room.closed ?? (room.dropped ? 'dropped' : null);
  leaveRoom(room);
  writeFileSync(values.state!, `${JSON.stringify(state, null, 2)}\n`);
  if (!room.dropped) fail(`no restart within ${waitMs / 1000}s; state is in ${values.state}`);
  console.log(`connection dropped (${state.dropReason}); ${state.typed} typed, ${state.confirmed.length} confirmed by the server`);
}

/** Calls one MCP tool over Streamable HTTP with a bearer token and returns its parsed result. */
async function mcpTool(token: string, name: string, args: Record<string, unknown>) {
  const response = await call(null, 'POST', '/api/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, {
    Accept: 'application/json, text/event-stream',
    Authorization: `Bearer ${token}`,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`MCP ${name} → ${response.status} ${text.slice(0, 200)}`);
  const payload = response.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .pop() ?? '{}'
    : text;
  const message = JSON.parse(payload) as { result?: { isError?: boolean; content?: { text?: string }[] }; error?: { message: string } };
  if (message.error) throw new Error(`MCP ${name} → ${message.error.message}`);
  const raw = message.result?.content?.[0]?.text ?? '';
  let data: unknown = raw;
  try {
    data = JSON.parse(raw);
  } catch {
    /* Plain text result. */
  }
  return { isError: Boolean(message.result?.isError), data };
}

async function phaseOff(admin: Session) {
  const state = JSON.parse(readFileSync(values.state!, 'utf8')) as DrillState;
  const checks: { check: string; ok: boolean; detail?: string }[] = [];
  const check = (name: string, ok: boolean, detail?: string) => {
    checks.push({ check: name, ok, ...(detail ? { detail } : {}) });
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  };
  let keyId: string | null = null;
  try {
    const health = await json<Record<string, unknown>>(null, 'GET', '/api/health/ready');
    check('readiness has no realtime field', !('realtime' in health), JSON.stringify(health.realtime));
    const join = await json<{ room: string | null }>(admin, 'POST', '/api/admin/doc/realtime', { documentId: state.docId });
    check('the editor is handed no room', join.room === null);

    const saved = await json<{ content: string; version: number }>(admin, 'GET', `/api/admin/doc?${docQuery(state)}`);
    const kept = new Set([...saved.content.matchAll(MARKER)].map((match) => Number(match[1])));
    const lost = state.confirmed.filter((id) => !kept.has(id));
    check(
      'everything the server confirmed before the restart is saved',
      state.confirmed.length > 0 && lost.length === 0,
      `${state.typed} typed, ${state.confirmed.length} confirmed, ${kept.size} saved, ${lost.length} lost`,
    );
    check('the room saved at least once', saved.version > state.versionBefore, `v${state.versionBefore} → v${saved.version}`);

    const single = `${saved.content.trimEnd()}\n\n单人保存的段落。\n`;
    const put = await call(admin, 'PUT', '/api/admin/doc', {
      space: state.space,
      path: state.path,
      content: single,
      expectedVersion: saved.version,
      editor: 'blocks',
      autosave: true,
    });
    check('single-user autosave at the read version', put.ok, `${put.status}`);
    await put.arrayBuffer();
    const stale = await call(admin, 'PUT', '/api/admin/doc', {
      space: state.space,
      path: state.path,
      content: `${single}\n过期版本。\n`,
      expectedVersion: saved.version,
      editor: 'blocks',
      autosave: true,
    });
    check('a save at an old version is a conflict', stale.status === 409, `${stale.status}`);
    await stale.arrayBuffer();

    const issued = await json<{ token: string; key: { id: string } }>(admin, 'POST', '/api/admin/keys', {
      name: `${state.runId} drill`,
      scopes: ['read', 'write'],
      pathPrefixes: [state.runId],
      spaceSlugs: [state.space],
      writeMode: 'direct',
    });
    keyId = issued.key.id;
    const read = await mcpTool(issued.token, 'read_doc', { path: state.path, space: state.space });
    const readDoc = read.data as { content?: string; version?: number };
    check('MCP read_doc sees the single-user save', !read.isError && Boolean(readDoc.content?.includes('单人保存的段落。')), `v${readDoc.version}`);
    const write = await mcpTool(issued.token, 'replace_doc', {
      path: state.path,
      space: state.space,
      content: `${(readDoc.content ?? '').trimEnd()}\n\nMCP 写入的段落。\n`,
      expectedVersion: readDoc.version,
    });
    check('MCP replace_doc writes at the read version', !write.isError, write.isError ? String(JSON.stringify(write.data)).slice(0, 200) : undefined);
    const after = await json<{ content: string }>(admin, 'GET', `/api/admin/doc?${docQuery(state)}`);
    check(
      'the page keeps the drill typing, the single-user save and the MCP write',
      after.content.includes('单人保存的段落。') && after.content.includes('MCP 写入的段落。') && state.confirmed.every((id) => after.content.includes(markerOf(id).trim())),
    );
  } finally {
    if (keyId) await call(admin, 'DELETE', '/api/admin/keys', { id: keyId }).then((response) => response.arrayBuffer(), () => undefined);
    const removed = await call(admin, 'DELETE', `/api/admin/doc?${docQuery(state)}`).catch(() => null);
    await removed?.arrayBuffer();
    console.log(`cleaned up ${state.runId}: page ${removed?.ok ? 'deleted' : 'not deleted'}, API key ${keyId ? 'revoked' : 'not issued'}`);
  }
  console.log(JSON.stringify({ runId: state.runId, checks }, null, 2));
  if (checks.some((entry) => !entry.ok)) process.exitCode = 2;
}

async function main() {
  const admin = await site.signIn(values.email!, password);
  if (values.phase === 'on') await phaseOn(admin);
  else await phaseOff(admin);
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (error) => {
    console.error(`realtime-drill: ${(error as Error).message}`);
    process.exit(1);
  },
);
