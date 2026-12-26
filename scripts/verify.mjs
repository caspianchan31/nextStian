/**
 * End to end check over real HTTP and MCP. Needs `npm run build` first.
 * Runs a production server against a temporary copy of content/docs, so the
 * workspace content and its API keys are never touched.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const project = process.cwd();
const freePort = () =>
  new Promise((resolve) => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

const root = await mkdtemp(path.join(os.tmpdir(), 'nextstian-verify-'));
await cp(path.join(project, 'content'), path.join(root, 'content'), { recursive: true });
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const adminKey = randomBytes(24).toString('base64url');
const next = createRequire(import.meta.url).resolve('next/dist/bin/next');
const server = spawn(process.execPath, [next, 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
  cwd: project,
  env: { ...process.env, NEXTSTIAN_ROOT: root, NEXTSTIAN_ADMIN_KEY: adminKey, NEXT_TELEMETRY_DISABLED: '1' },
});
let log = '';
server.stdout.on('data', (chunk) => (log += chunk));
server.stderr.on('data', (chunk) => (log += chunk));

let passed = 0;
async function check(name, task) {
  await task();
  passed++;
  console.log(`  ok  ${name}`);
}

const text = async (url, init) => (await fetch(base + url, init)).text();
let cookie = '';
async function admin(url, method = 'GET', body, headers = {}) {
  const response = await fetch(base + url, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Cookie: cookie, ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json(), headers: response.headers };
}
/** fetch() does not allow overriding Host, so this goes through node:http. */
const statusWithHost = (url, host) =>
  new Promise((resolve, reject) => {
    httpRequest({ host: '127.0.0.1', port, path: url, headers: { Host: host } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    })
      .on('error', reject)
      .end();
  });

const tokens = [];
const clients = [];
async function issue(name, scopes, pathPrefixes) {
  const { status, body } = await admin('/api/admin/keys', 'POST', { name, scopes, pathPrefixes });
  assert.equal(status, 200, body.message);
  tokens.push(body.token);
  const client = new Client({ name: 'verify', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${body.token}` } },
    }),
  );
  clients.push(client);
  const call = async (tool, args = {}) => {
    const result = await client.callTool({ name: tool, arguments: args });
    const raw = result.content[0].text;
    let data = raw;
    try {
      data = JSON.parse(raw);
    } catch {}
    return { isError: Boolean(result.isError), data };
  };
  const ok = async (tool, args) => {
    const result = await call(tool, args);
    assert.equal(result.isError, false, `${tool}: ${JSON.stringify(result.data)}`);
    return result.data;
  };
  const denied = async (tool, args, code) => {
    const result = await call(tool, args);
    assert.equal(result.isError, true, `${tool} should have been rejected: ${JSON.stringify(result.data)}`);
    if (code) assert.equal(result.data.error, code, JSON.stringify(result.data));
    return result.data;
  };
  return { token: body.token, key: body.key, client, call, ok, denied };
}

try {
  for (let attempt = 0; ; attempt++) {
    if (await fetch(`${base}/api/admin/session`).then((r) => r.ok, () => false)) break;
    assert.ok(attempt < 100 && server.exitCode === null, `server did not start:\n${log}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  await check('MCP rejects a missing or unknown key with 401', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    assert.equal((await fetch(`${base}/api/mcp`, { method: 'POST', headers, body })).status, 401);
    const bad = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: { ...headers, Authorization: `Bearer sk_doc_${'x'.repeat(43)}` },
      body,
    });
    assert.equal(bad.status, 401);
  });

  await check('management APIs need an admin session; foreign Host and Origin are refused', async () => {
    for (const url of ['/api/admin/keys', '/api/admin/doc', '/api/admin/revisions?path=index']) {
      assert.equal((await admin(url)).status, 401, url);
    }
    assert.equal((await admin('/api/admin/doc', 'PUT', { path: 'index', content: 'x', expectedVersion: 1 })).status, 401);
    assert.equal((await admin('/api/admin/session', 'POST', { key: 'wrong-wrong-wrong-wrong' })).status, 401);
    assert.equal((await admin('/api/admin/session', 'POST', { key: adminKey }, { Origin: 'http://evil.example' })).status, 403);
    assert.equal(await statusWithHost('/llms.txt', `evil.example:${port}`), 403);
    assert.equal(await statusWithHost('/api/mcp', `evil.example:${port}`), 403);
    const login = await admin('/api/admin/session', 'POST', { key: adminKey });
    assert.equal(login.status, 200);
    const setCookie = login.headers.get('set-cookie');
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=strict/i);
    cookie = setCookie.split(';')[0];
  });

  const reader = await issue('reader', ['read'], ['content/docs/*']);
  const writer = await issue('writer-mcp', ['read', 'write'], ['content/docs/mcp/*']);
  const boss = await issue('boss', ['admin'], ['content/docs/*']);
  const gardener = await issue('gardener', ['read', 'tree'], ['content/docs/sandbox/*']);
  const cleaner = await issue('cleaner', ['read', 'delete'], ['content/docs/sandbox/*']);

  await check('only key hashes are stored', async () => {
    const stored = await readFile(path.join(root, '.nextstian', 'api-keys.json'), 'utf8');
    for (const token of tokens) assert.ok(!stored.includes(token));
    assert.match(stored, /"hash": "[0-9a-f]{64}"/);
    assert.ok(!JSON.stringify((await admin('/api/admin/keys')).body).includes('"hash"'));
  });

  await check('tools/list exposes 16 tools', async () => {
    const { tools } = await boss.client.listTools();
    assert.equal(tools.length, 16, tools.map((tool) => tool.name).join(','));
  });

  await check('a 2025-era client can initialize and call a tool over raw JSON-RPC', async () => {
    const rpc = async (method, params) => {
      const response = await fetch(`${base}/api/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${reader.token}`,
          'MCP-Protocol-Version': '2025-06-18',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      assert.equal(response.status, 200);
      const raw = await response.text();
      return JSON.parse(raw.startsWith('{') ? raw : raw.split('\n').find((line) => line.startsWith('data:')).slice(5)).result;
    };
    const hello = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'raw', version: '1.0.0' },
    });
    assert.equal(hello.protocolVersion, '2025-06-18');
    assert.equal(hello.serverInfo.name, 'nextstian');
    const tree = await rpc('tools/call', { name: 'get_tree', arguments: {} });
    assert.match(tree.content[0].text, /overview/);
  });

  await check('get_tree follows each key prefix', async () => {
    const names = async (key) => (await key.ok('get_tree')).tree.map((node) => node.name);
    assert.deepEqual(await names(reader), ['index', 'mcp', 'ai', 'architecture']);
    assert.deepEqual(await names(writer), ['mcp']);
  });

  const heading = '章节级乐观锁 Patch';
  let version;
  await check('read_section returns one section and its version', async () => {
    const section = await writer.ok('read_section', { path: 'mcp/overview', heading });
    assert.match(section.content, /expectedVersion/);
    assert.ok(!section.content.includes('接入示例'));
    version = section.version;
  });

  await check('reads outside the prefix are refused, including fumadocs tools and search', async () => {
    await writer.denied('read_doc', { path: 'index' }, 'forbidden');
    await writer.denied('get_page', { url: '/docs' });
    const listing = await writer.ok('list_pages');
    assert.ok(listing.includes('/docs/mcp/overview') && !listing.includes('/docs/architecture'), listing);
    const { hits } = await writer.ok('search_docs', { query: '回滚' });
    assert.ok(hits.every((hit) => hit.path.startsWith('mcp/')), JSON.stringify(hits));
    assert.ok((await reader.ok('search_docs', { query: '回滚' })).hits.some((hit) => hit.path.startsWith('architecture/')));
  });

  await check('writes without the scope or outside the prefix are refused', async () => {
    const patch = { path: 'mcp/overview', heading, content: 'nope', expectedVersion: version };
    await reader.denied('patch_section', patch, 'forbidden');
    await writer.denied('patch_section', { ...patch, path: 'index' }, 'forbidden');
    await writer.denied('delete_doc', { path: 'mcp/overview' }, 'forbidden');
    await writer.denied('move_doc', { from: 'mcp/overview', to: 'mcp/moved' }, 'forbidden');
    await writer.denied('restore_revision', { path: 'mcp/overview', version: 1 }, 'forbidden');
    await writer.denied('create_doc', { path: 'mcp/../escape', title: 'x', content: 'x' }, 'bad_request');
    await boss.denied('read_doc', { path: '../../package.json' }, 'bad_request');
    await boss.denied('read_doc', { path: 'MCP/overview' });
  });

  const marker = `verify-marker-${randomBytes(4).toString('hex')}`;
  await check('patch_section writes, then page, llms.txt, .md, negotiation and search show it', async () => {
    const before = await readFile(path.join(root, 'content/docs/mcp/overview.mdx'), 'utf8');
    assert.ok(!(await text('/llms-full.txt')).includes(marker));
    const result = await writer.ok('patch_section', {
      path: 'mcp/overview', heading, content: `${marker} 写入验证。`, mode: 'append', expectedVersion: version,
    });
    assert.equal(result.version, version + 1);
    const file = await readFile(path.join(root, 'content/docs/mcp/overview.mdx'), 'utf8');
    assert.ok(file.includes(marker) && file.startsWith(before.slice(0, before.indexOf(heading))));
    assert.ok((await text('/docs/mcp/overview')).includes(marker), 'rendered page');
    assert.ok((await text('/llms-full.txt')).includes(marker), 'llms-full.txt');
    assert.ok((await text('/docs/mcp/overview.md')).includes(marker), '.md route');
    const negotiated = await fetch(`${base}/docs/mcp/overview`, { headers: { Accept: 'text/markdown' } });
    assert.match(negotiated.headers.get('content-type'), /text\/markdown/);
    assert.ok((await negotiated.text()).startsWith('# MCP 协议接入'));
    assert.ok((await text(`/api/search?query=${marker}`)).includes('/docs/mcp/overview'), 'search index');
  });

  await check('a stale expectedVersion is rejected and nothing is written', async () => {
    const before = await readFile(path.join(root, 'content/docs/mcp/overview.mdx'), 'utf8');
    const error = await writer.denied(
      'patch_section', { path: 'mcp/overview', heading, content: 'stale', expectedVersion: version }, 'version_conflict',
    );
    assert.equal(error.currentVersion, version + 1);
    assert.ok(error.outline.some((item) => item.title === heading));
    assert.equal(await readFile(path.join(root, 'content/docs/mcp/overview.mdx'), 'utf8'), before);
  });

  await check('of two concurrent patches at one version exactly one wins', async () => {
    const results = await Promise.all(
      ['race-a', 'race-b'].map((content) =>
        writer.call('patch_section', { path: 'mcp/overview', heading, content, mode: 'append', expectedVersion: version + 1 }),
      ),
    );
    assert.deepEqual(results.map((result) => result.isError).sort(), [false, true]);
  });

  await check('a patch that would swallow later sections is rejected', async () => {
    await writer.denied(
      'patch_section',
      { path: 'mcp/overview', heading, content: '```bash\nnever closed', expectedVersion: version + 2 },
      'invalid_content',
    );
  });

  await check('restore_revision brings the old content back as a new version', async () => {
    const result = await boss.ok('restore_revision', { path: 'mcp/overview', version });
    assert.equal(result.version, version + 3);
    assert.ok(!(await text('/llms-full.txt')).includes(marker));
    assert.ok(!(await text('/docs/mcp/overview')).includes(marker));
    const { revisions } = await writer.ok('list_revisions', { path: 'mcp/overview' });
    assert.equal(revisions[0].action, 'restore');
    assert.equal(revisions[0].restoredFrom, version);
    assert.equal(revisions[1].actor.type, 'agent');
    assert.equal(revisions[1].actor.name, 'writer-mcp');
  });

  await check('unsafe MDX is rejected', async () => {
    for (const content of [
      'import x from "y"',
      '{process.env}',
      '<script>alert(1)</script>',
      '<Callout title={1}>x</Callout>',
      '[x](javascript:alert(1))',
    ]) {
      await boss.denied('create_doc', { path: 'sandbox/bad', title: 'bad', content }, 'invalid_content');
    }
  });

  await check('create, frontmatter, move, reorder, delete and undelete', async () => {
    await boss.ok('create_doc', { path: 'sandbox/draft', title: 'Draft Page', content: '## Body\n\nhello' });
    await boss.ok('create_doc', { path: 'sandbox/other', title: 'Other Page', content: 'x' });
    await boss.denied('create_doc', { path: 'sandbox/draft', title: 'again', content: 'x' }, 'already_exists');
    assert.ok((await text('/llms.txt')).includes('Draft Page'));
    await boss.ok('update_frontmatter', { path: 'sandbox/draft', set: { title: 'Renamed Page' } });
    assert.ok((await text('/llms.txt')).includes('Renamed Page'));
    await gardener.ok('move_doc', { from: 'sandbox/draft', to: 'sandbox/final' });
    await gardener.denied('move_doc', { from: 'sandbox/final', to: 'mcp/stolen' }, 'forbidden');
    await gardener.ok('reorder_tree', { folder: 'sandbox', pages: ['other', 'final'] });
    const tree = (await gardener.ok('get_tree')).tree[0];
    assert.deepEqual(tree.children.map((node) => node.name), ['other', 'final']);
    await gardener.denied('reorder_tree', { folder: 'mcp', pages: ['tools'] }, 'forbidden');
    const revisions = path.join(root, '.nextstian', 'revisions');
    const manifest = JSON.parse(await readFile(path.join(revisions, 'manifest.json'), 'utf8'));
    const [metaId, meta] = Object.entries(manifest).find(([, entry]) => entry.path === 'sandbox/meta.json');
    assert.equal(meta.lastActor.name, 'gardener');
    assert.equal((await readdir(path.join(revisions, metaId))).length, meta.version);
    await cleaner.ok('delete_doc', { path: 'sandbox/final' });
    assert.ok(!(await text('/llms.txt')).includes('Renamed Page'));
    assert.equal((await fetch(`${base}/docs/sandbox/final.md`)).status, 404);
    const history = await boss.ok('list_revisions', { path: 'sandbox/final' });
    assert.equal(history.deleted, true);
    await boss.ok('restore_revision', { path: 'sandbox/final', version: history.currentVersion });
    assert.ok((await text('/llms.txt')).includes('Renamed Page'));
    await boss.ok('delete_doc', { path: 'sandbox/other' });
    const deletedPaths = async () => (await admin('/api/admin/doc')).body.deleted.map((entry) => entry.path);
    assert.deepEqual(await deletedPaths(), ['sandbox/other.mdx']);
    await boss.ok('create_doc', { path: 'sandbox/other', title: 'Other again', content: 'x' });
    assert.deepEqual(await deletedPaths(), []);
    await rm(path.join(root, 'content/docs/sandbox/other.mdx'));
    const made = await boss.ok('create_doc', { path: 'sandbox/other', title: 'Other once more', content: 'y' });
    assert.equal((await boss.ok('read_doc', { path: 'sandbox/other' })).version, made.version);
  });

  await check('every allow listed component, images, tables and code render', async () => {
    const content = [
      '## Kit',
      '<Callout title="c">\n\ncallout-body\n\n</Callout>',
      '<Cards>\n  <Card title="card-title" href="/docs" />\n</Cards>',
      '<Steps>\n<Step>\n\nstep-body\n\n</Step>\n</Steps>',
      '<Tabs>\n<Tab value="first-tab">\n\ntab-body\n\n</Tab>\n</Tabs>',
      '<Accordions type="multiple">\n<Accordion title="fold-title">\n\nfold-body\n\n</Accordion>\n</Accordions>',
      '![picture](https://example.com/a.png)',
      '| h |\n| - |\n| cell-body |',
      '```unknownlang\ncode-body\n```',
      'footnote[^1]\n\n[^1]: note-body',
    ].join('\n\n');
    await boss.ok('create_doc', { path: 'sandbox/kit', title: 'Kit', content });
    const response = await fetch(`${base}/docs/sandbox/kit`);
    const html = await response.text();
    assert.equal(response.status, 200);
    for (const part of ['callout-body', 'card-title', 'step-body', 'first-tab', 'fold-title', 'a.png', 'cell-body', 'code-body', 'note-body']) {
      assert.ok(html.includes(part), part);
    }
    assert.ok(!html.includes('这个页面无法显示') && !html.includes('这篇文档无法解析'));
  });

  await check('web save uses the same lock and is recorded as a human edit', async () => {
    const { body: doc } = await admin('/api/admin/doc?path=index');
    const content = `${doc.content}\n## 网页保存\n\nweb-save-marker\n`;
    const saved = await admin('/api/admin/doc', 'PUT', { path: 'index', content, expectedVersion: doc.version });
    assert.equal(saved.status, 200, saved.body.message);
    const conflict = await admin('/api/admin/doc', 'PUT', { path: 'index', content, expectedVersion: doc.version });
    assert.equal(conflict.status, 409);
    assert.ok((await text('/llms-full.txt')).includes('web-save-marker'));
    const { body: history } = await admin('/api/admin/revisions?path=index');
    assert.equal(history.revisions[0].actor.type, 'human');
    const rolled = await admin('/api/admin/revisions', 'POST', { path: 'index', version: doc.version, expectedVersion: saved.body.version });
    assert.equal(rolled.status, 200, rolled.body.message);
    assert.ok(!(await text('/llms-full.txt')).includes('web-save-marker'));
  });

  await check('the four views respond', async () => {
    for (const url of ['/docs', '/edit', '/playground', '/keys']) {
      assert.equal((await fetch(base + url)).status, 200, url);
    }
  });

  await check('a revoked key stops working at once', async () => {
    assert.equal((await admin('/api/admin/keys', 'DELETE', { id: reader.key.id })).status, 200);
    await assert.rejects(reader.client.listTools());
  });

  await check('the server log holds no key or admin secret', async () => {
    assert.ok(!log.includes(adminKey));
    for (const token of tokens) assert.ok(!log.includes(token));
  });

  console.log(`\n${passed} checks passed`);
} catch (error) {
  console.error(`\nFAILED after ${passed} checks:`, error);
  console.error(log.slice(-3000));
  process.exitCode = 1;
} finally {
  await Promise.allSettled(clients.map((client) => client.close()));
  server.kill();
  await new Promise((resolve) => (server.exitCode === null ? server.once('exit', resolve) : resolve()));
  await rm(root, { recursive: true, force: true });
}
