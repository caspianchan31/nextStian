/**
 * End-to-end production verification over real HTTP and Streamable HTTP MCP.
 * Requires `npm run build` first.
 *
 * Launches `next start` against an isolated temporary `NEXTSTIAN_DATA_DIR` (PGlite)
 * or `DATABASE_URL` (PostgreSQL in CI) on a free loopback port, then validates:
 *   1. Anti-hijack initial setup & blocked public registration
 *   2. Invite-only user onboarding (single-use tokens & role enforcement)
 *   3. /docs/main routing, auto-seeded starter docs, .md / llms.txt / search / stats, Cache-Control & 404 isolation
 *   4. Web editor save, optimistic locking, real user actor attribution & rollback
 *   5. Admin ZIP export / import roundtrip & Zip-Slip rejection
 *   6. DB-backed API keys, all 16 MCP tools (including reorder_tree expectedVersion), & concurrent write races
 *   7. Instant API key revocation (401)
 *   8. Zero secret / credential leakage in server stdout/stderr
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

const project = process.cwd();

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      probe.close(() => resolve(port));
    });
  });

const tempDataDir = await mkdtemp(path.join(os.tmpdir(), 'nextstian-verify-v02-'));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;

const authSecret = `verify-secret-${randomBytes(24).toString('hex')}`;
const setupToken = `verify-setup-${randomBytes(18).toString('hex')}`;
const ownerPassword = `OwnerPass!${randomBytes(8).toString('hex')}`;
const memberPassword = `MemberPass!${randomBytes(8).toString('hex')}`;

const nextBin = createRequire(import.meta.url).resolve('next/dist/bin/next');
const serverEnv = {
  ...process.env,
  NODE_ENV: 'production',
  NEXT_TELEMETRY_DISABLED: '1',
  NEXTSTIAN_DATA_DIR: tempDataDir,
  BETTER_AUTH_SECRET: authSecret,
  BETTER_AUTH_URL: base,
  NEXTSTIAN_SETUP_TOKEN: setupToken,
};
// Ensure starter docs auto-seed runs cleanly
delete serverEnv.NEXTSTIAN_SKIP_STARTER_SEED;
delete serverEnv.NEXTSTIAN_PGLITE_DATA_DIR;

const server = spawn(
  process.execPath,
  [nextBin, 'start', '--hostname', '127.0.0.1', '--port', String(port)],
  { cwd: project, env: serverEnv },
);

let serverLog = '';
server.stdout.on('data', (chunk) => {
  serverLog += chunk.toString();
});
server.stderr.on('data', (chunk) => {
  serverLog += chunk.toString();
});

let passed = 0;
async function check(name, task) {
  await task();
  passed += 1;
  console.log(`  ok  ${name}`);
}

function extractCookies(headers) {
  const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  if (list.length > 0) {
    return list.map((entry) => entry.split(';')[0]).join('; ');
  }
  const single = headers.get('set-cookie');
  return single ? single.split(';')[0] : '';
}

async function jsonReq(urlPath, { method = 'GET', body, cookie = '', headers = {} } = {}) {
  const reqHeaders = {
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(cookie ? { Cookie: cookie } : {}),
    ...headers,
  };
  const response = await fetch(base + urlPath, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: response.status, body: json, text, headers: response.headers };
}

/** fetch() cannot override the Host header; use node:http directly. */
const statusWithHost = (urlPath, host) =>
  new Promise((resolve, reject) => {
    httpRequest({ host: '127.0.0.1', port, path: urlPath, headers: { Host: host } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    })
      .on('error', reject)
      .end();
  });

const issuedTokens = [];
const secretStringsToScan = [authSecret, setupToken, ownerPassword, memberPassword];
const mcpClients = [];

async function issueMcpClient(ownerCookie, name, scopes, pathPrefixes) {
  const res = await jsonReq('/api/admin/keys', {
    method: 'POST',
    cookie: ownerCookie,
    body: { name, scopes, pathPrefixes },
  });
  assert.equal(res.status, 200, `issueKey ${name} failed: ${res.text}`);
  const { token, key } = res.body;
  assert.ok(token.startsWith('sk_doc_'), 'token format');
  issuedTokens.push(token);
  secretStringsToScan.push(token);

  const client = new Client({ name: `verify-${name}`, version: '0.2.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/api/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  mcpClients.push(client);

  const call = async (tool, args = {}) => {
    const result = await client.callTool({ name: tool, arguments: args });
    const raw = result.content?.[0]?.text ?? '';
    let data = raw;
    try {
      data = JSON.parse(raw);
    } catch {}
    return { isError: Boolean(result.isError), data };
  };

  const ok = async (tool, args = {}) => {
    const resTool = await call(tool, args);
    assert.equal(resTool.isError, false, `${tool} failed: ${JSON.stringify(resTool.data)}`);
    return resTool.data;
  };

  const denied = async (tool, args = {}, code) => {
    const resTool = await call(tool, args);
    assert.equal(resTool.isError, true, `${tool} should have failed: ${JSON.stringify(resTool.data)}`);
    if (code) assert.equal(resTool.data?.error, code, `${tool} expected ${code}, got ${JSON.stringify(resTool.data)}`);
    return resTool.data;
  };

  return { token, key, client, call, ok, denied };
}

try {
  // Wait for production server readiness
  for (let attempt = 0; ; attempt += 1) {
    const ready = await fetch(`${base}/api/auth/setup`).then((r) => r.ok, () => false);
    if (ready) break;
    assert.ok(attempt < 150 && server.exitCode === null, `server did not start:\n${serverLog}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  let ownerCookie = '';
  let ownerUser = null;
  let memberCookie = '';
  let inviteToken = '';

  // -------------------------------------------------------------------------
  // 1. Hijack-proof initial setup & blocked public registration
  // -------------------------------------------------------------------------
  await check('anti-hijack initial setup blocks bad tokens, public sign-up, and second setup', async () => {
    const stateBefore = await jsonReq('/api/auth/setup');
    assert.equal(stateBefore.status, 200);
    assert.equal(stateBefore.body.needsSetup, true);
    assert.equal(stateBefore.body.setupTokenConfigured, true);

    // Foreign Host & Cross-Origin rejected
    assert.equal(await statusWithHost('/llms.txt', `evil.example:${port}`), 403);
    assert.equal(await statusWithHost('/api/mcp', `evil.example:${port}`), 403);
    const crossOrigin = await jsonReq('/api/auth/setup', {
      method: 'POST',
      headers: { Origin: 'http://evil.example' },
      body: { setupToken, email: 'owner@example.com', name: 'Alice Owner', password: ownerPassword },
    });
    assert.equal(crossOrigin.status, 403);

    // Wrong setup token rejected
    const badToken = await jsonReq('/api/auth/setup', {
      method: 'POST',
      body: {
        setupToken: 'wrong-token-000000000000',
        email: 'owner@example.com',
        name: 'Alice Owner',
        password: ownerPassword,
      },
    });
    assert.equal(badToken.status, 403);

    // Direct public sign-up disabled
    const publicSignUp = await jsonReq('/api/auth/sign-up/email', {
      method: 'POST',
      body: { email: 'intruder@example.com', name: 'Intruder', password: ownerPassword },
    });
    assert.equal(publicSignUp.status, 403);

    // Valid setup token creates Owner and signs in
    const created = await jsonReq('/api/auth/setup', {
      method: 'POST',
      body: {
        setupToken,
        email: 'owner@example.com',
        name: 'Alice Owner',
        password: ownerPassword,
      },
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.body.user.role, 'owner');
    assert.equal(created.body.user.name, 'Alice Owner');
    ownerUser = created.body.user;
    ownerCookie = extractCookies(created.headers);
    assert.ok(ownerCookie.length > 0, 'owner session cookie should be set');

    // Second setup permanently locked
    const secondSetup = await jsonReq('/api/auth/setup', {
      method: 'POST',
      body: {
        setupToken,
        email: 'second@example.com',
        name: 'Second Owner',
        password: ownerPassword,
      },
    });
    assert.ok(secondSetup.status === 403 || secondSetup.status === 409, `unexpected status ${secondSetup.status}`);

    // Session endpoint reflects live Owner with private, no-store
    const session = await jsonReq('/api/admin/session', { cookie: ownerCookie });
    assert.equal(session.status, 200);
    assert.equal(session.body.signedIn, true);
    assert.equal(session.body.user.id, ownerUser.id);
    assert.equal(session.body.user.role, 'owner');
    assert.match(session.headers.get('cache-control') ?? '', /private/i);
    assert.match(session.headers.get('cache-control') ?? '', /no-store/i);
  });

  // -------------------------------------------------------------------------
  // 2. Invite-only onboarding end-to-end
  // -------------------------------------------------------------------------
  await check('invite-only onboarding works once and enforces role boundaries', async () => {
    const created = await jsonReq('/api/admin/invitations', {
      method: 'POST',
      cookie: ownerCookie,
      body: { email: 'bob@example.com', role: 'member', expiresInDays: 7 },
    });
    assert.equal(created.status, 200, created.text);
    inviteToken = created.body.token;
    assert.ok(typeof inviteToken === 'string' && inviteToken.length >= 16);
    secretStringsToScan.push(inviteToken);

    const inspected = await jsonReq(`/api/auth/invite?token=${encodeURIComponent(inviteToken)}`);
    assert.equal(inspected.status, 200, inspected.text);
    assert.equal(inspected.body.email, 'bob@example.com');

    const accepted = await jsonReq('/api/auth/invite', {
      method: 'POST',
      body: {
        token: inviteToken,
        email: 'bob@example.com',
        name: 'Bob Member',
        password: memberPassword,
      },
    });
    assert.equal(accepted.status, 201, accepted.text);
    assert.equal(accepted.body.user.role, 'member');
    memberCookie = extractCookies(accepted.headers);
    assert.ok(memberCookie.length > 0, 'member session cookie should be set');

    // Reusing the same token must fail
    const reused = await jsonReq('/api/auth/invite', {
      method: 'POST',
      body: {
        token: inviteToken,
        email: 'bob2@example.com',
        name: 'Bob Replay',
        password: memberPassword,
      },
    });
    assert.ok(reused.status >= 400 && reused.status < 500, `expected 4xx on token reuse, got ${reused.status}`);

    // Member cannot access admin-only endpoints
    const memberInvites = await jsonReq('/api/admin/invitations', { cookie: memberCookie });
    assert.equal(memberInvites.status, 403);
  });

  // -------------------------------------------------------------------------
  // 3. Routes, starter auto-seed, Cache-Control & unauthorized space 404
  // -------------------------------------------------------------------------
  await check('docs/main routes, .md, llms.txt, search, stats, Cache-Control, and 404 isolation work', async () => {
    // /docs redirects to /docs/main
    const rootDocs = await fetch(`${base}/docs`, { redirect: 'manual' });
    assert.ok(rootDocs.status === 307 || rootDocs.status === 308, `expected redirect on /docs, got ${rootDocs.status}`);
    assert.match(rootDocs.headers.get('location') ?? '', /\/docs\/main$/);

    // /docs/mcp/overview redirects to /docs/main/mcp/overview
    const legacyDoc = await fetch(`${base}/docs/mcp/overview`, { redirect: 'manual' });
    assert.ok(legacyDoc.status === 307 || legacyDoc.status === 308);
    assert.match(legacyDoc.headers.get('location') ?? '', /\/docs\/main\/mcp\/overview$/);

    // Canonical /docs/main & /docs/main/mcp/overview render starter docs seeded automatically
    const mainPage = await fetch(`${base}/docs/main`);
    assert.equal(mainPage.status, 200);
    const mainHtml = await mainPage.text();
    assert.ok(mainHtml.includes('NextStian'), 'starter index page should render');

    const overviewPage = await fetch(`${base}/docs/main/mcp/overview`);
    assert.equal(overviewPage.status, 200);
    assert.ok((await overviewPage.text()).includes('MCP'));

    // .md & Accept: text/markdown negotiation
    const mdRoute = await fetch(`${base}/docs/main/mcp/overview.md`);
    assert.equal(mdRoute.status, 200);
    assert.ok((await mdRoute.text()).includes('MCP'));

    const negotiated = await fetch(`${base}/docs/main/mcp/overview`, {
      headers: { Accept: 'text/markdown' },
    });
    assert.equal(negotiated.status, 200);
    assert.match(negotiated.headers.get('content-type') ?? '', /text\/markdown/i);

    // llms.txt, llms-full.txt, search, stats (public & authenticated Cache-Control)
    for (const urlPath of ['/llms.txt', '/llms-full.txt', '/api/search?query=MCP', '/api/stats']) {
      const pubRes = await fetch(`${base}${urlPath}`);
      assert.equal(pubRes.status, 200, `${urlPath} public failed`);
      const authRes = await fetch(`${base}${urlPath}`, { headers: { Cookie: ownerCookie } });
      assert.equal(authRes.status, 200, `${urlPath} auth failed`);
      const cc = authRes.headers.get('cache-control') ?? '';
      assert.match(cc, /private/i, `${urlPath} missing private Cache-Control: ${cc}`);
      assert.match(cc, /no-store/i, `${urlPath} missing no-store Cache-Control: ${cc}`);
    }

    // Unknown / unauthorized private space returns 404 (never leaks existence)
    const missingSpacePage = await fetch(`${base}/docs/private-vault/index`);
    assert.equal(missingSpacePage.status, 404);
    const missingSpaceStats = await fetch(`${base}/api/stats?space=private-vault`);
    assert.equal(missingSpaceStats.status, 404);

    // Core UI views render cleanly
    for (const viewUrl of ['/docs/main', '/edit', '/playground', '/keys', '/login', '/setup']) {
      const res = await fetch(`${base}${viewUrl}`);
      assert.equal(res.status, 200, `view ${viewUrl} returned ${res.status}`);
    }
  });

  // -------------------------------------------------------------------------
  // 4. Web editor save, optimistic lock, real user actor attribution & rollback
  // -------------------------------------------------------------------------
  await check('web save & rollback attribute revisions to real logged-in user (never Web 管理员)', async () => {
    const unauthDoc = await jsonReq('/api/admin/doc?path=index');
    assert.equal(unauthDoc.status, 401);

    const read = await jsonReq('/api/admin/doc?path=index', { cookie: ownerCookie });
    assert.equal(read.status, 200, read.text);
    const originalVersion = read.body.version;
    const webMarker = `web-edit-${randomBytes(4).toString('hex')}`;
    const updatedContent = `${read.body.content.trimEnd()}\n\n## Web Edit Verification\n\n${webMarker}\n`;

    const saved = await jsonReq('/api/admin/doc', {
      method: 'PUT',
      cookie: ownerCookie,
      body: { path: 'index', content: updatedContent, expectedVersion: originalVersion },
    });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.version, originalVersion + 1);

    // Stale expectedVersion rejected with 409
    const conflict = await jsonReq('/api/admin/doc', {
      method: 'PUT',
      cookie: ownerCookie,
      body: { path: 'index', content: updatedContent, expectedVersion: originalVersion },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, 'version_conflict');

    // Revision history records real Owner identity
    const history = await jsonReq('/api/admin/revisions?path=index', { cookie: ownerCookie });
    assert.equal(history.status, 200, history.text);
    const latestRev = history.body.revisions[0];
    assert.equal(latestRev.actor.type, 'user');
    assert.equal(latestRev.actor.id, ownerUser.id);
    assert.equal(latestRev.actor.name, 'Alice Owner');
    assert.notEqual(latestRev.actor.name, 'Web 管理员');

    // Roll back to original version
    const rolled = await jsonReq('/api/admin/revisions', {
      method: 'POST',
      cookie: ownerCookie,
      body: { path: 'index', version: originalVersion, expectedVersion: saved.body.version },
    });
    assert.equal(rolled.status, 200, rolled.text);
    assert.equal(rolled.body.version, originalVersion + 2);
    const llmsAfter = await (await fetch(`${base}/llms-full.txt`)).text();
    assert.ok(!llmsAfter.includes(webMarker), 'rollback should remove web marker');
  });

  // -------------------------------------------------------------------------
  // 5. Admin ZIP export & import roundtrip + Zip-Slip rejection
  // -------------------------------------------------------------------------
  await check('admin ZIP export/import roundtrip succeeds and Zip-Slip payload is rejected with 400', async () => {
    // Non-admin member denied
    const memberExport = await fetch(`${base}/api/admin/export?space=main`, {
      headers: { Cookie: memberCookie },
    });
    assert.equal(memberExport.status, 403);

    // Owner exports ZIP
    const exportRes = await fetch(`${base}/api/admin/export?space=main`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(exportRes.status, 200);
    assert.match(exportRes.headers.get('content-type') ?? '', /application\/zip/i);
    assert.match(exportRes.headers.get('cache-control') ?? '', /private, no-store/i);
    const exportedBytes = new Uint8Array(await exportRes.arrayBuffer());
    const entries = unzipSync(exportedBytes);
    assert.ok('index.mdx' in entries, 'exported ZIP should contain index.mdx');
    assert.ok('meta.json' in entries, 'exported ZIP should contain meta.json');

    // Zip-Slip malicious archive rejected with 400
    const maliciousZip = zipSync({
      '../escape.mdx': strToU8('---\ntitle: Escape\n---\n\nevil'),
    });
    const badForm = new FormData();
    badForm.set('file', new Blob([maliciousZip], { type: 'application/zip' }), 'evil.zip');
    badForm.set('space', 'main');
    badForm.set('mode', 'merge');
    const badImport = await fetch(`${base}/api/admin/import`, {
      method: 'POST',
      headers: { Cookie: ownerCookie },
      body: badForm,
    });
    assert.equal(badImport.status, 400, `expected 400 on Zip-Slip, got ${badImport.status}`);

    // Roundtrip re-import of exported ZIP via multipart/form-data
    const roundtripForm = new FormData();
    roundtripForm.set('file', new Blob([exportedBytes], { type: 'application/zip' }), 'backup.zip');
    roundtripForm.set('space', 'main');
    roundtripForm.set('mode', 'merge');
    const goodImport = await fetch(`${base}/api/admin/import`, {
      method: 'POST',
      headers: { Cookie: ownerCookie },
      body: roundtripForm,
    });
    assert.equal(goodImport.status, 200, await goodImport.clone().text());
    const importBody = await goodImport.json();
    assert.equal(importBody.errors.length, 0);
    assert.ok(importBody.importedDocs >= 1);

    // Export again and verify exact content match on index.mdx
    const exportAgain = await fetch(`${base}/api/admin/export?space=main`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(exportAgain.status, 200);
    const entriesAgain = unzipSync(new Uint8Array(await exportAgain.arrayBuffer()));
    assert.equal(strFromU8(entriesAgain['index.mdx']), strFromU8(entries['index.mdx']));
  });

  // -------------------------------------------------------------------------
  // 6. DB-backed API keys, all 16 MCP tools, reorder_tree lock & concurrent races
  // -------------------------------------------------------------------------
  await check('MCP rejects unauthenticated and unknown Bearer tokens with 401', async () => {
    const rpcBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    assert.equal((await fetch(`${base}/api/mcp`, { method: 'POST', headers, body: rpcBody })).status, 401);
    assert.equal(
      (
        await fetch(`${base}/api/mcp`, {
          method: 'POST',
          headers: { ...headers, Authorization: `Bearer sk_doc_${'x'.repeat(43)}` },
          body: rpcBody,
        })
      ).status,
      401,
    );
  });

  const reader = await issueMcpClient(ownerCookie, 'verify-reader', ['read'], ['content/docs/*']);
  const writer = await issueMcpClient(ownerCookie, 'verify-writer', ['read', 'write'], ['content/docs/mcp/*']);
  const boss = await issueMcpClient(ownerCookie, 'verify-boss', ['admin'], ['content/docs/*']);
  const gardener = await issueMcpClient(ownerCookie, 'verify-gardener', ['read', 'tree'], ['content/docs/sandbox/*']);
  const cleaner = await issueMcpClient(ownerCookie, 'verify-cleaner', ['read', 'delete'], ['content/docs/sandbox/*']);

  await check('API keys list never exposes raw token or keyHash', async () => {
    const listed = await jsonReq('/api/admin/keys', { cookie: ownerCookie });
    assert.equal(listed.status, 200);
    const serialized = JSON.stringify(listed.body);
    assert.ok(!serialized.includes('keyHash'));
    for (const tok of issuedTokens) {
      assert.ok(!serialized.includes(tok));
    }
  });

  await check('MCP exposes and executes all 16 tools including reorder_tree optimistic locking', async () => {
    const { tools } = await boss.client.listTools();
    assert.equal(tools.length, 16, `expected 16 tools, got ${tools.length}: ${tools.map((t) => t.name).join(',')}`);

    // 1. list_pages & 2. get_page
    const pagesListing = await reader.ok('list_pages');
    assert.ok(String(pagesListing).includes('/docs/main/mcp/overview'));
    const pageData = await reader.ok('get_page', { url: '/docs/main/mcp/overview' });
    assert.ok(String(pageData).includes('MCP'));

    // 3. get_tree (prefix filtered)
    const writerTree = (await writer.ok('get_tree')).tree;
    assert.deepEqual(
      writerTree.map((n) => n.name),
      ['mcp'],
    );

    // 4. get_doc_outline, 5. read_doc, 6. read_section, 7. search_docs
    const outline = await writer.ok('get_doc_outline', { path: 'mcp/overview' });
    assert.ok(Array.isArray(outline.outline) && outline.outline.length > 0);
    const targetHeading = outline.outline[0].title;
    const readFull = await writer.ok('read_doc', { path: 'mcp/overview' });
    assert.equal(readFull.version, outline.version);
    const section = await writer.ok('read_section', { path: 'mcp/overview', heading: targetHeading });
    assert.equal(section.version, outline.version);
    const searchRes = await reader.ok('search_docs', { query: 'MCP' });
    assert.ok(searchRes.hits.length > 0);

    // Scope & prefix enforcement + unsafe MDX rejected
    await writer.denied('read_doc', { path: 'index' }, 'forbidden');
    await reader.denied('create_doc', { path: 'sandbox/nope', title: 'No', content: 'x' }, 'forbidden');
    await boss.denied(
      'create_doc',
      { path: 'sandbox/unsafe', title: 'Bad', content: '<script>alert(1)</script>' },
      'invalid_content',
    );

    // 8. create_doc
    const created1 = await boss.ok('create_doc', {
      path: 'sandbox/alpha',
      title: 'Alpha Doc',
      content: '## Section One\n\ninitial alpha body',
    });
    await boss.ok('create_doc', {
      path: 'sandbox/beta',
      title: 'Beta Doc',
      content: '## Section Beta\n\ninitial beta body',
    });
    assert.equal(created1.version, 1);

    // 9. patch_section
    const patched = await boss.ok('patch_section', {
      path: 'sandbox/alpha',
      heading: 'Section One',
      content: 'patched alpha line',
      mode: 'append',
      expectedVersion: created1.version,
    });
    assert.equal(patched.version, 2);

    // 10. replace_doc
    const replaced = await boss.ok('replace_doc', {
      path: 'sandbox/alpha',
      content: '---\ntitle: Alpha Doc\n---\n\n## Section One\n\nreplaced full body\n',
      expectedVersion: patched.version,
      summary: 'verify replace_doc',
    });
    assert.equal(replaced.version, 3);

    // 11. update_frontmatter
    const fmUpdated = await boss.ok('update_frontmatter', {
      path: 'sandbox/alpha',
      set: { description: 'Updated via MCP' },
      expectedVersion: replaced.version,
    });
    assert.equal(fmUpdated.version, 4);

    // 12. move_doc
    const moved = await gardener.ok('move_doc', {
      from: 'sandbox/alpha',
      to: 'sandbox/alpha-moved',
      expectedVersion: fmUpdated.version,
    });
    assert.equal(moved.path, 'sandbox/alpha-moved.mdx');

    // 13. reorder_tree (with expectedVersion optimistic lock)
    const reordered1 = await gardener.ok('reorder_tree', {
      folder: 'sandbox',
      pages: ['beta', 'alpha-moved'],
    });
    assert.ok(Number.isSafeInteger(reordered1.version), 'reorder_tree should return version');
    const reordered2 = await gardener.ok('reorder_tree', {
      folder: 'sandbox',
      pages: ['alpha-moved', 'beta'],
      expectedVersion: reordered1.version,
    });
    assert.equal(reordered2.version, reordered1.version + 1);
    await gardener.denied(
      'reorder_tree',
      { folder: 'sandbox', pages: ['beta', 'alpha-moved'], expectedVersion: reordered1.version },
      'version_conflict',
    );

    // 14. delete_doc, 15. list_revisions, 16. restore_revision
    const deleted = await cleaner.ok('delete_doc', { path: 'sandbox/alpha-moved' });
    assert.equal(deleted.deleted, true);
    const revs = await boss.ok('list_revisions', { path: 'sandbox/alpha-moved' });
    assert.equal(revs.deleted, true);
    assert.ok(revs.revisions.length >= 5);
    assert.equal(revs.revisions[0].actor.type, 'api_key');

    const restored = await boss.ok('restore_revision', {
      path: 'sandbox/alpha-moved',
      version: 3,
      expectedVersion: revs.currentVersion,
    });
    assert.equal(restored.version, revs.currentVersion + 1);
  });

  await check('concurrent patch_section & replace_doc writes allow exactly 1 winner and return version_conflict with currentVersion', async () => {
    const raceDoc = await boss.ok('create_doc', {
      path: 'sandbox/race',
      title: 'Race Target',
      content: '## Race Section\n\nbase content',
    });

    // 3 concurrent patch_section calls with identical expectedVersion
    const patchResults = await Promise.all(
      ['patch-a', 'patch-b', 'patch-c'].map((marker) =>
        boss.call('patch_section', {
          path: 'sandbox/race',
          heading: 'Race Section',
          content: marker,
          mode: 'append',
          expectedVersion: raceDoc.version,
        }),
      ),
    );
    const patchWins = patchResults.filter((r) => !r.isError);
    const patchLosses = patchResults.filter((r) => r.isError);
    assert.equal(patchWins.length, 1, `expected 1 patch winner, got ${JSON.stringify(patchResults)}`);
    assert.equal(patchLosses.length, 2);
    for (const loss of patchLosses) {
      assert.equal(loss.data.error, 'version_conflict');
      assert.equal(loss.data.currentVersion, patchWins[0].data.version);
    }

    // 3 concurrent replace_doc calls with identical expectedVersion
    const nextVersion = patchWins[0].data.version;
    const replaceResults = await Promise.all(
      ['replace-a', 'replace-b', 'replace-c'].map((marker) =>
        boss.call('replace_doc', {
          path: 'sandbox/race',
          content: `---\ntitle: Race Target\n---\n\n## Race Section\n\n${marker}\n`,
          expectedVersion: nextVersion,
        }),
      ),
    );
    const replaceWins = replaceResults.filter((r) => !r.isError);
    const replaceLosses = replaceResults.filter((r) => r.isError);
    assert.equal(replaceWins.length, 1, `expected 1 replace winner, got ${JSON.stringify(replaceResults)}`);
    assert.equal(replaceLosses.length, 2);
    for (const loss of replaceLosses) {
      assert.equal(loss.data.error, 'version_conflict');
      assert.equal(loss.data.currentVersion, replaceWins[0].data.version);
    }
  });

  // -------------------------------------------------------------------------
  // 7. Instant API key revocation -> 401
  // -------------------------------------------------------------------------
  await check('revoking an API key immediately returns 401 on /api/mcp', async () => {
    const rev = await jsonReq('/api/admin/keys', {
      method: 'DELETE',
      cookie: ownerCookie,
      body: { id: reader.key.id },
    });
    assert.equal(rev.status, 200, rev.text);

    const probe = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${reader.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' }),
    });
    assert.equal(probe.status, 401);
  });

  // -------------------------------------------------------------------------
  // 8. Zero secret leakage in captured server stdout/stderr
  // -------------------------------------------------------------------------
  await check('server stdout/stderr contains zero passwords, secrets, setup tokens, invite tokens, or API keys', async () => {
    for (const secret of secretStringsToScan) {
      assert.ok(!serverLog.includes(secret), 'Detected leaked secret in server logs!');
    }
  });

  console.log(`\nAll ${passed} v0.2 end-to-end checks passed!`);
} catch (error) {
  console.error(`\nFAILED after ${passed} checks:`, error);
  console.error('--- SERVER LOG TAIL ---');
  console.error(serverLog.slice(-4000));
  process.exitCode = 1;
} finally {
  await Promise.allSettled(mcpClients.map((client) => client.close()));
  if (server.exitCode === null) {
    server.kill();
    await Promise.race([
      new Promise((resolve) => server.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ]);
    if (server.exitCode === null) {
      server.kill('SIGKILL');
    }
  }
  await rm(tempDataDir, { recursive: true, force: true }).catch(() => undefined);
}
