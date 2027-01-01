/**
 * End-to-end production verification over real HTTP and Streamable HTTP MCP.
 * Requires `npm run build` first.
 *
 * Launches `next start` against an isolated temporary `NEXTSTIAN_DATA_DIR` (PGlite)
 * or `DATABASE_URL` (PostgreSQL in CI) on a free loopback port, then validates:
 *   1. Anti-hijack initial setup (>=24 char token) & blocked public registration
 *   2. Invite-only user onboarding (GET 405, POST JSON verify/accept, single-use & role boundaries)
 *   3. Member disable lifecycle (immediate invalidation of old session, API keys, and re-login)
 *   4. /docs/main routing, auto-seeded starter docs, .md / llms.txt / search / stats, Cache-Control & uniform 404 isolation
 *   5. Web editor save, optimistic locking, real user actor attribution & rollback
 *   6. Admin ZIP export / import roundtrip + Zip-Slip, empty replace, bad meta.json, and forged-header Zip Bomb rejection
 *   7. DB-backed API keys, /api/mcp Cache-Control: private, no-store, all 16 MCP tools, same-stem .md/.mdx conflict, & concurrent write races
 *   8. Instant API key revocation (401)
 *   9. Login rate limiting (429) immune to X-Forwarded-For spoofing
 *  10. Zero secret / SQL params leakage in server stdout/stderr
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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

/**
 * Builds a forged-header ZIP bomb: >2 MiB highly-compressible payload whose
 * local file header and central directory uncompressed size fields are forged down to 16 bytes.
 */
function buildForgedHeaderZipBomb() {
  const payload = `---\ntitle: Bomb\n---\n\n${'A'.repeat(2 * 1024 * 1024 + 4096)}`;
  const rawZip = zipSync({ 'bomb.mdx': strToU8(payload) }, { level: 9 });
  const patched = new Uint8Array(rawZip);
  const view = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);

  // Patch Local File Header (PK\x03\x04): uncompressed size at offset +22
  if (view.getUint32(0, true) === 0x04034b50) {
    view.setUint32(22, 16, true);
  }
  // Patch Central Directory Header (PK\x01\x02): uncompressed size at offset +24
  for (let i = 0; i <= patched.length - 46; i += 1) {
    if (view.getUint32(i, true) === 0x02014b50) {
      view.setUint32(i + 24, 16, true);
    }
  }
  return patched;
}

/**
 * Builds a valid >10 MiB (~11.3 MiB) uncompressed (STORE) ZIP archive composed of
 * 50 valid .mdx files (~225 KiB each, under validate.ts's 256 KiB per-doc limit)
 * to prove production `next start` accepts >10 MiB uploads to POST /api/admin/import.
 */
function buildOver10MiBValidZip() {
  const line = `${'x'.repeat(99)}\n`;
  const bodyBlock = line.repeat(2250); // ~225 KiB (< 256 KiB validate.ts doc limit)
  const files = {};
  for (let i = 1; i <= 50; i += 1) {
    const num = String(i).padStart(2, '0');
    files[`large-upload/doc-${num}.mdx`] = strToU8(
      `---\ntitle: Large Upload Doc ${num}\n---\n\n\`\`\`text\n${bodyBlock}\`\`\`\n`,
    );
  }
  const zipBytes = zipSync(files, { level: 0 });
  assert.ok(
    zipBytes.byteLength > 10 * 1024 * 1024 && zipBytes.byteLength < 25 * 1024 * 1024,
    `expected 10-25 MiB ZIP, got ${zipBytes.byteLength} bytes`,
  );
  return zipBytes;
}

const tempDataDir = await mkdtemp(path.join(os.tmpdir(), 'nextstian-verify-v02-'));
const port = await freePort();
const base = `http://127.0.0.1:${port}`;

const authSecret = `verify-secret-${randomBytes(24).toString('hex')}`;
const setupToken = `verify-setup-${randomBytes(18).toString('hex')}`; // >24 chars
const ownerPassword = `OwnerPass!${randomBytes(8).toString('hex')}`;
const memberPassword = `MemberPass!${randomBytes(8).toString('hex')}`;
const memberResetPassword = `MemberReset!${randomBytes(8).toString('hex')}`;
const metricsToken = `verify-metrics-${randomBytes(24).toString('hex')}`;

// Receives the outbox check's webhooks. While `holdWebhooks` is true it never answers.
const receivedWebhooks = [];
let holdWebhooks = true;
const webhookReceiver = createHttpServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    receivedWebhooks.push({ headers: request.headers, body: Buffer.concat(chunks).toString('utf8') });
    if (!holdWebhooks) response.writeHead(204).end();
  });
});
await new Promise((resolve) => webhookReceiver.listen(0, '127.0.0.1', resolve));

const nextBin = createRequire(import.meta.url).resolve('next/dist/bin/next');
const webhookPreload = pathToFileURL(path.join(project, 'scripts', 'verify-webhook-preload.mjs')).href;
const serverEnv = {
  ...process.env,
  NODE_ENV: 'production',
  NEXT_TELEMETRY_DISABLED: '1',
  NEXTSTIAN_DATA_DIR: tempDataDir,
  BETTER_AUTH_SECRET: authSecret,
  BETTER_AUTH_URL: base,
  NEXTSTIAN_SETUP_TOKEN: setupToken,
  NEXTSTIAN_METRICS_TOKEN: metricsToken,
  NEXTSTIAN_VERIFY_WEBHOOK_RECEIVER: `http://127.0.0.1:${webhookReceiver.address().port}`,
  NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${webhookPreload}`.trim(),
};
delete serverEnv.NEXTSTIAN_SKIP_STARTER_SEED;
delete serverEnv.NEXTSTIAN_PGLITE_DATA_DIR;
delete serverEnv.NEXTSTIAN_ASSETS_DIR;
delete serverEnv.NEXTSTIAN_S3_BUCKET;
delete serverEnv.NEXTSTIAN_TRUST_PROXY;

let serverLog = '';
function startServer() {
  const child = spawn(
    process.execPath,
    [nextBin, 'start', '--hostname', '127.0.0.1', '--port', String(port)],
    { cwd: project, env: serverEnv },
  );
  child.stdout.on('data', (chunk) => {
    serverLog += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    serverLog += chunk.toString();
  });
  return child;
}
let server = startServer();

async function waitForServer() {
  for (let attempt = 0; ; attempt += 1) {
    const ready = await fetch(`${base}/api/auth/setup`).then((r) => r.ok, () => false);
    if (ready) return;
    assert.ok(attempt < 150 && server.exitCode === null, `server did not start:\n${serverLog}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function waitFor(label, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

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
const secretStringsToScan = [authSecret, setupToken, ownerPassword, memberPassword, memberResetPassword];
const mcpClients = [];

async function issueMcpClient(sessionCookie, name, scopes, pathPrefixes, spaceIds, writeMode) {
  const res = await jsonReq('/api/admin/keys', {
    method: 'POST',
    cookie: sessionCookie,
    body: {
      name,
      scopes,
      pathPrefixes,
      ...(spaceIds ? { spaceIds } : {}),
      ...(writeMode ? { writeMode } : {}),
    },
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
  await waitForServer();

  let ownerCookie = '';
  let ownerUser = null;
  let memberCookie = '';
  let memberUser = null;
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
        setupToken: 'wrong-token-0000000000000000',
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
  // 2. Invite-only onboarding (POST JSON body only; GET 405)
  // -------------------------------------------------------------------------
  await check('invite-only onboarding rejects GET query tokens, verifies via POST JSON, works once, and enforces roles', async () => {
    const created = await jsonReq('/api/admin/invitations', {
      method: 'POST',
      cookie: ownerCookie,
      body: { email: 'bob@example.com', role: 'member', expiresInDays: 7 },
    });
    assert.equal(created.status, 200, created.text);
    inviteToken = created.body.token;
    assert.ok(typeof inviteToken === 'string' && inviteToken.length >= 16);
    secretStringsToScan.push(inviteToken);

    // GET with token in query string is rejected with 405
    const legacyGet = await jsonReq(`/api/auth/invite?token=${encodeURIComponent(inviteToken)}`);
    assert.equal(legacyGet.status, 405, `expected 405 on GET /api/auth/invite, got ${legacyGet.status}`);

    // POST verify via JSON body succeeds
    const inspected = await jsonReq('/api/auth/invite', {
      method: 'POST',
      body: { action: 'verify', token: inviteToken },
    });
    assert.equal(inspected.status, 200, inspected.text);
    assert.equal(inspected.body.email, 'bob@example.com');

    // POST accept creates member and returns session cookie
    const accepted = await jsonReq('/api/auth/invite', {
      method: 'POST',
      body: {
        action: 'accept',
        token: inviteToken,
        email: 'bob@example.com',
        name: 'Bob Member',
        password: memberPassword,
      },
    });
    assert.equal(accepted.status, 201, accepted.text);
    assert.equal(accepted.body.user.role, 'member');
    memberUser = accepted.body.user;
    memberCookie = extractCookies(accepted.headers);
    assert.ok(memberCookie.length > 0, 'member session cookie should be set');

    // Reusing the same token must fail
    const reused = await jsonReq('/api/auth/invite', {
      method: 'POST',
      body: {
        action: 'accept',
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
  // 3. Disabling a member immediately invalidates old session & API keys
  // -------------------------------------------------------------------------
  await check('disabling a member immediately revokes existing session cookies, API keys, and re-login', async () => {
    // Member issues a personal API key while active
    const memberKeyRes = await jsonReq('/api/admin/keys', {
      method: 'POST',
      cookie: memberCookie,
      body: { name: 'bob-personal-key', scopes: ['read'], pathPrefixes: ['content/docs/*'] },
    });
    assert.equal(memberKeyRes.status, 200, memberKeyRes.text);
    const memberToken = memberKeyRes.body.token;
    issuedTokens.push(memberToken);
    secretStringsToScan.push(memberToken);

    // Key works before disabling
    const rpcList = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const mcpBefore = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${memberToken}`,
      },
      body: rpcList,
    });
    assert.equal(mcpBefore.status, 200);
    assert.match(mcpBefore.headers.get('cache-control') ?? '', /private/i);
    assert.match(mcpBefore.headers.get('cache-control') ?? '', /no-store/i);

    // Non-admin member cannot export ZIP
    const memberExport = await fetch(`${base}/api/admin/export?space=main`, {
      headers: { Cookie: memberCookie },
    });
    assert.equal(memberExport.status, 403);

    // Owner disables Bob Member
    const disabled = await jsonReq('/api/admin/users', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { id: memberUser.id, action: 'disable' },
    });
    assert.equal(disabled.status, 200, disabled.text);
    assert.ok(disabled.body.user.disabledAt, 'disabledAt should be set');

    // Bob's old session cookie is immediately invalidated
    const sessionAfter = await jsonReq('/api/admin/session', { cookie: memberCookie });
    assert.equal(sessionAfter.status, 200);
    assert.equal(sessionAfter.body.signedIn, false);

    const docAfter = await jsonReq('/api/admin/doc?path=index', { cookie: memberCookie });
    assert.equal(docAfter.status, 401);

    // Bob's API key is immediately invalidated (401)
    const mcpAfter = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${memberToken}`,
      },
      body: rpcList,
    });
    assert.equal(mcpAfter.status, 401);

    // Bob cannot sign back in while disabled
    const relogin = await jsonReq('/api/admin/session', {
      method: 'POST',
      body: { email: 'bob@example.com', password: memberPassword },
    });
    assert.equal(relogin.status, 403);

    // Owner re-enables Bob; Bob signs in and issues a new key; Owner resets Bob's password -> old key & session immediately 401
    const reenabled = await jsonReq('/api/admin/users', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { id: memberUser.id, action: 'enable' },
    });
    assert.equal(reenabled.status, 200, reenabled.text);

    const bobLogin2 = await jsonReq('/api/admin/session', {
      method: 'POST',
      body: { email: 'bob@example.com', password: memberPassword },
    });
    assert.equal(bobLogin2.status, 200, bobLogin2.text);
    const bobCookie2 = extractCookies(bobLogin2.headers);
    assert.ok(bobCookie2.length > 0);

    const bobKey2Res = await jsonReq('/api/admin/keys', {
      method: 'POST',
      cookie: bobCookie2,
      body: { name: 'bob-pre-reset-key', scopes: ['read'], pathPrefixes: ['content/docs/*'] },
    });
    assert.equal(bobKey2Res.status, 200, bobKey2Res.text);
    const bobToken2 = bobKey2Res.body.token;
    issuedTokens.push(bobToken2);
    secretStringsToScan.push(bobToken2);

    const mcpBeforeReset = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${bobToken2}`,
      },
      body: rpcList,
    });
    assert.equal(mcpBeforeReset.status, 200);

    const resetRes = await jsonReq('/api/admin/users', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { id: memberUser.id, action: 'reset-password', password: memberResetPassword },
    });
    assert.equal(resetRes.status, 200, resetRes.text);

    // Old session and old API key are immediately revoked after password reset
    const bobSessionPostReset = await jsonReq('/api/admin/session', { cookie: bobCookie2 });
    assert.equal(bobSessionPostReset.status, 200);
    assert.equal(bobSessionPostReset.body.signedIn, false);

    const mcpPostReset = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${bobToken2}`,
      },
      body: rpcList,
    });
    assert.equal(mcpPostReset.status, 401);

    // New password works cleanly
    const bobLogin3 = await jsonReq('/api/admin/session', {
      method: 'POST',
      body: { email: 'bob@example.com', password: memberResetPassword },
    });
    assert.equal(bobLogin3.status, 200, bobLogin3.text);
    memberCookie = extractCookies(bobLogin3.headers);
    assert.ok(memberCookie.length > 0, 'bob post-reset session cookie should be set');
  });

  // -------------------------------------------------------------------------
  // 4. Routes, starter auto-seed, Cache-Control & uniform 404 isolation
  // -------------------------------------------------------------------------
  await check('docs/main routes, .md, llms.txt, search, stats, Cache-Control, and uniform 404 isolation work', async () => {
    const rootDocs = await fetch(`${base}/docs`, { redirect: 'manual' });
    assert.ok(rootDocs.status === 307 || rootDocs.status === 308, `expected redirect on /docs, got ${rootDocs.status}`);
    assert.match(rootDocs.headers.get('location') ?? '', /\/docs\/main$/);

    const legacyDoc = await fetch(`${base}/docs/mcp/overview`, { redirect: 'manual' });
    assert.ok(legacyDoc.status === 307 || legacyDoc.status === 308);
    assert.match(legacyDoc.headers.get('location') ?? '', /\/docs\/main\/mcp\/overview$/);

    const mainPage = await fetch(`${base}/docs/main`);
    assert.equal(mainPage.status, 200);
    assert.ok((await mainPage.text()).includes('NextStian'), 'starter index page should render');

    const overviewPage = await fetch(`${base}/docs/main/mcp/overview`);
    assert.equal(overviewPage.status, 200);
    assert.ok((await overviewPage.text()).includes('MCP'));

    const mdRoute = await fetch(`${base}/docs/main/mcp/overview.md`);
    assert.equal(mdRoute.status, 200);
    assert.ok((await mdRoute.text()).includes('MCP'));

    const negotiated = await fetch(`${base}/docs/main/mcp/overview`, {
      headers: { Accept: 'text/markdown' },
    });
    assert.equal(negotiated.status, 200);
    assert.match(negotiated.headers.get('content-type') ?? '', /text\/markdown/i);

    for (const urlPath of ['/llms.txt', '/llms-full.txt', '/api/search?query=MCP', '/api/stats']) {
      const pubRes = await fetch(`${base}${urlPath}`);
      assert.equal(pubRes.status, 200, `${urlPath} public failed`);
      const authRes = await fetch(`${base}${urlPath}`, { headers: { Cookie: ownerCookie } });
      assert.equal(authRes.status, 200, `${urlPath} auth failed`);
      const cc = authRes.headers.get('cache-control') ?? '';
      assert.match(cc, /private/i, `${urlPath} missing private Cache-Control: ${cc}`);
      assert.match(cc, /no-store/i, `${urlPath} missing no-store Cache-Control: ${cc}`);
    }

    // Private space "vault" and non-existent space "no-such-space" return identical 404 status
    const vaultPage = await fetch(`${base}/docs/vault/index`, { redirect: 'manual' });
    const missingPage = await fetch(`${base}/docs/no-such-space/index`, { redirect: 'manual' });
    assert.equal(vaultPage.status, 404);
    assert.equal(missingPage.status, 404);

    const vaultStats = await fetch(`${base}/api/stats?space=vault`);
    const missingStats = await fetch(`${base}/api/stats?space=no-such-space`);
    assert.equal(vaultStats.status, 404);
    assert.equal(missingStats.status, 404);

    for (const viewUrl of ['/docs/main', '/edit', '/playground', '/keys', '/login', '/setup']) {
      const res = await fetch(`${base}${viewUrl}`);
      assert.equal(res.status, 200, `view ${viewUrl} returned ${res.status}`);
    }
  });

  // -------------------------------------------------------------------------
  // 5. Web editor save, optimistic lock, real user actor attribution & rollback
  // -------------------------------------------------------------------------
  await check('web save & rollback attribute revisions to real logged-in user (never Web 管理员)', async () => {
    const unauthDoc = await jsonReq('/api/admin/doc?path=index');
    assert.equal(unauthDoc.status, 401);

    const read = await jsonReq('/api/admin/doc?space=main&path=index.mdx', { cookie: ownerCookie });
    assert.equal(read.status, 200, read.text);
    const originalVersion = read.body.version;
    const webMarker = `web-edit-${randomBytes(4).toString('hex')}`;
    const updatedContent = `${read.body.content.trimEnd()}\n\n## Web Edit Verification\n\n${webMarker}\n`;

    const saved = await jsonReq('/api/admin/doc', {
      method: 'PUT',
      cookie: ownerCookie,
      body: { space: 'main', path: 'index.mdx', content: updatedContent, expectedVersion: originalVersion },
    });
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.body.version, originalVersion + 1);

    const conflict = await jsonReq('/api/admin/doc', {
      method: 'PUT',
      cookie: ownerCookie,
      body: { space: 'main', path: 'index.mdx', content: updatedContent, expectedVersion: originalVersion },
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, 'version_conflict');

    const history = await jsonReq('/api/admin/revisions?space=main&path=index.mdx', { cookie: ownerCookie });
    assert.equal(history.status, 200, history.text);
    const latestRev = history.body.revisions[0];
    assert.equal(latestRev.actor.type, 'user');
    assert.equal(latestRev.actor.id, ownerUser.id);
    assert.equal(latestRev.actor.name, 'Alice Owner');
    assert.notEqual(latestRev.actor.name, 'Web 管理员');

    const rolled = await jsonReq('/api/admin/revisions', {
      method: 'POST',
      cookie: ownerCookie,
      body: { space: 'main', path: 'index.mdx', version: originalVersion, expectedVersion: saved.body.version },
    });
    assert.equal(rolled.status, 200, rolled.text);
    assert.equal(rolled.body.version, originalVersion + 2);
    const llmsAfter = await (await fetch(`${base}/llms-full.txt`)).text();
    assert.ok(!llmsAfter.includes(webMarker), 'rollback should remove web marker');

    // Explicit space + pure relative path for nested main doc (`?space=main&path=mcp/overview.mdx`)
    const readOverview = await jsonReq('/api/admin/doc?space=main&path=mcp%2Foverview.mdx', {
      cookie: ownerCookie,
    });
    assert.equal(readOverview.status, 200, readOverview.text);
    assert.equal(readOverview.body.path, 'mcp/overview.mdx');
    const overviewSave = await jsonReq('/api/admin/doc', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {
        space: 'main',
        path: 'mcp/overview.mdx',
        content: `${readOverview.body.content.trimEnd()}\n\nverify-overview-edit\n`,
        expectedVersion: readOverview.body.version,
      },
    });
    assert.equal(overviewSave.status, 200, overviewSave.text);
    const overviewRevs = await jsonReq('/api/admin/revisions?space=main&path=mcp%2Foverview.mdx', {
      cookie: ownerCookie,
    });
    assert.equal(overviewRevs.status, 200, overviewRevs.text);
    assert.ok(overviewRevs.body.revisions.length >= 2);
    const overviewRollback = await jsonReq('/api/admin/revisions', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        space: 'main',
        path: 'mcp/overview.mdx',
        version: readOverview.body.version,
        expectedVersion: overviewSave.body.version,
      },
    });
    assert.equal(overviewRollback.status, 200, overviewRollback.text);

    // Same-name directory inside custom space `guide`: `intro.mdx` + `guide/intro.mdx` coexist cleanly
    const guideSpaceRes = await jsonReq('/api/admin/spaces', {
      method: 'POST',
      cookie: ownerCookie,
      body: { slug: 'guide', name: 'Guide Space', visibility: 'private' },
    });
    assert.equal(guideSpaceRes.status, 201, guideSpaceRes.text);

    const createGuideRoot = await jsonReq('/api/admin/doc', {
      method: 'POST',
      cookie: ownerCookie,
      body: { space: 'guide', path: 'intro.mdx', title: 'Guide Root Intro', content: 'ROOT_V1' },
    });
    assert.equal(createGuideRoot.status, 201, createGuideRoot.text);
    const createGuideNested = await jsonReq('/api/admin/doc', {
      method: 'POST',
      cookie: ownerCookie,
      body: { space: 'guide', path: 'guide/intro.mdx', title: 'Guide Nested Intro', content: 'NESTED_V1' },
    });
    assert.equal(createGuideNested.status, 201, createGuideNested.text);

    const saveGuideRoot = await jsonReq('/api/admin/doc', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {
        space: 'guide',
        path: 'intro.mdx',
        content: '---\ntitle: Guide Root Intro\n---\n\nROOT_V2\n',
        expectedVersion: 1,
      },
    });
    assert.equal(saveGuideRoot.status, 200, saveGuideRoot.text);
    const saveGuideNested = await jsonReq('/api/admin/doc', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {
        space: 'guide',
        path: 'guide/intro.mdx',
        content: '---\ntitle: Guide Nested Intro\n---\n\nNESTED_V2\n',
        expectedVersion: 1,
      },
    });
    assert.equal(saveGuideNested.status, 200, saveGuideNested.text);

    const openGuideRoot = await jsonReq('/api/admin/doc?space=guide&path=intro.mdx', {
      cookie: ownerCookie,
    });
    const openGuideNested = await jsonReq('/api/admin/doc?space=guide&path=guide%2Fintro.mdx', {
      cookie: ownerCookie,
    });
    assert.equal(openGuideRoot.status, 200, openGuideRoot.text);
    assert.equal(openGuideNested.status, 200, openGuideNested.text);
    assert.ok(openGuideRoot.body.content.includes('ROOT_V2'));
    assert.ok(!openGuideRoot.body.content.includes('NESTED'));
    assert.ok(openGuideNested.body.content.includes('NESTED_V2'));
    assert.ok(!openGuideNested.body.content.includes('ROOT_V2'));

    const rollbackGuideNested = await jsonReq('/api/admin/revisions', {
      method: 'POST',
      cookie: ownerCookie,
      body: { space: 'guide', path: 'guide/intro.mdx', version: 1, expectedVersion: 2 },
    });
    assert.equal(rollbackGuideNested.status, 200, rollbackGuideNested.text);

    // 6 concurrent same-space document creates must all succeed with zero deadlock (PG19 FOR NO KEY UPDATE)
    const concurrentCreates = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        jsonReq('/api/admin/doc', {
          method: 'POST',
          cookie: ownerCookie,
          body: {
            space: 'guide',
            path: `batch/item-${idx + 1}.mdx`,
            title: `Batch Item ${idx + 1}`,
            content: `Concurrent item ${idx + 1}`,
          },
        }),
      ),
    );
    for (const res of concurrentCreates) {
      assert.equal(res.status, 201, `concurrent same-space create failed: ${res.text}`);
    }

    const delGuide = await jsonReq('/api/admin/spaces/guide', {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    assert.equal(delGuide.status, 200, delGuide.text);
  });

  // -------------------------------------------------------------------------
  // 6. Admin ZIP export & import roundtrip + Zip-Slip, empty replace, bad meta, forged Zip Bomb
  // -------------------------------------------------------------------------
  await check('admin ZIP export/import roundtrip succeeds and rejects Zip-Slip, empty replace, bad meta.json, and forged Zip Bomb', async () => {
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

    const uploadZip = async (bytes, filename, { mode = 'merge', confirmReplace = false } = {}) => {
      const form = new FormData();
      form.set('file', new Blob([bytes], { type: 'application/zip' }), filename);
      form.set('space', 'main');
      form.set('mode', mode);
      if (confirmReplace) form.set('confirmReplace', 'true');
      return fetch(`${base}/api/admin/import`, {
        method: 'POST',
        headers: { Cookie: ownerCookie },
        body: form,
      });
    };

    // (a) Zip-Slip rejected with 400
    const zipSlip = zipSync({ '../escape.mdx': strToU8('---\ntitle: Escape\n---\n\nevil') });
    const zipSlipRes = await uploadZip(zipSlip, 'evil.zip');
    assert.equal(zipSlipRes.status, 400);
    assert.match(zipSlipRes.headers.get('cache-control') ?? '', /private, no-store/i);

    // (b) Empty ZIP replace rejected with 400 even with confirmReplace=true
    const emptyZip = zipSync({ 'README.txt': strToU8('not a markdown doc') });
    const emptyReplaceRes = await uploadZip(emptyZip, 'empty.zip', { mode: 'replace', confirmReplace: true });
    assert.equal(emptyReplaceRes.status, 400);

    // (c) Malformed meta.json rejected with 400
    const badMetaZip = zipSync({
      'meta.json': strToU8(JSON.stringify({ pages: ['[x](javascript:alert(1))'] })),
      'index.mdx': strToU8('---\ntitle: Index\n---\n\nSafe body'),
    });
    const badMetaRes = await uploadZip(badMetaZip, 'bad-meta.zip');
    assert.equal(badMetaRes.status, 400);

    // (d) Forged-header ZIP bomb rejected with 400
    const bombZip = buildForgedHeaderZipBomb();
    const bombRes = await uploadZip(bombZip, 'bomb.zip');
    assert.equal(bombRes.status, 400);

    // (e) Valid roundtrip re-import succeeds with 0 errors
    const goodImport = await uploadZip(exportedBytes, 'backup.zip', { mode: 'merge' });
    assert.equal(goodImport.status, 200, await goodImport.clone().text());
    assert.match(goodImport.headers.get('cache-control') ?? '', /private, no-store/i);
    const importBody = await goodImport.json();
    assert.equal(importBody.errors.length, 0);
    assert.ok(importBody.importedDocs >= 1);

    const exportAgain = await fetch(`${base}/api/admin/export?space=main`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(exportAgain.status, 200);
    const entriesAgain = unzipSync(new Uint8Array(await exportAgain.arrayBuffer()));
    assert.equal(strFromU8(entriesAgain['index.mdx']), strFromU8(entries['index.mdx']));

    // (f) >10 MiB (~11.4 MiB) valid ZIP upload succeeds with 200 under production next start
    const over10MiBZip = buildOver10MiBValidZip();
    const largeImportRes = await uploadZip(over10MiBZip, 'over-10mib.zip', { mode: 'merge' });
    assert.equal(
      largeImportRes.status,
      200,
      `expected 200 on >10 MiB ZIP (${over10MiBZip.byteLength} bytes), got ${largeImportRes.status}: ${await largeImportRes.clone().text()}`,
    );
    const largeImportBody = await largeImportRes.json();
    assert.equal(largeImportBody.errors.length, 0);
    assert.equal(largeImportBody.importedDocs, 50);
  });

  // -------------------------------------------------------------------------
  // 7. DB-backed API keys, /api/mcp headers, all 16 MCP tools, stem conflicts & concurrent races
  // -------------------------------------------------------------------------
  await check('MCP rejects unauthenticated and unknown Bearer tokens with 401 and sets Cache-Control: private, no-store', async () => {
    const rpcBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    const missingRes = await fetch(`${base}/api/mcp`, { method: 'POST', headers, body: rpcBody });
    assert.equal(missingRes.status, 401);
    assert.match(missingRes.headers.get('cache-control') ?? '', /private, no-store/i);

    const badRes = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: { ...headers, Authorization: `Bearer sk_doc_${'x'.repeat(43)}` },
      body: rpcBody,
    });
    assert.equal(badRes.status, 401);
    assert.match(badRes.headers.get('cache-control') ?? '', /private, no-store/i);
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

  await check('MCP exposes and executes all 20 tools (incl. batch_write), rejects same-stem .md/.mdx conflicts, and locks reorder_tree', async () => {
    const { tools } = await boss.client.listTools();
    assert.equal(tools.length, 20, `expected 20 tools, got ${tools.length}: ${tools.map((t) => t.name).join(',')}`);
    assert.ok(tools.some((t) => t.name === 'batch_write'), 'expected batch_write in tools/list');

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
    await reader.denied('create_doc', { space: 'main', path: 'sandbox/nope', title: 'No', content: 'x' }, 'forbidden');
    await boss.denied(
      'create_doc',
      { space: 'main', path: 'sandbox/unsafe', title: 'Bad', content: '<script>alert(1)</script>' },
      'invalid_content',
    );

    // Same-stem .md / .mdx conflict rejected
    await boss.ok('create_doc', {
      space: 'main',
      path: 'sandbox/stem-clash.md',
      title: 'Stem Clash MD',
      content: '## Stem\n\nmarkdown doc',
    });
    await boss.denied(
      'create_doc',
      { space: 'main', path: 'sandbox/stem-clash.mdx', title: 'Stem Clash MDX', content: 'mdx doc' },
      'already_exists',
    );
    await boss.denied(
      'create_doc',
      { space: 'main', path: 'sandbox/Stem-Clash.MDX', title: 'Stem Clash Upper', content: 'mdx doc' },
      'already_exists',
    );

    // 8. create_doc
    const created1 = await boss.ok('create_doc', {
      space: 'main',
      path: 'sandbox/alpha',
      title: 'Alpha Doc',
      content: '## Section One\n\ninitial alpha body',
    });
    await boss.ok('create_doc', {
      space: 'main',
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

  await check('concurrent 6-way same-space MCP create_doc succeeds 6/6 with zero 409, deadlock, or 500', async () => {
    const batchResults = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        boss.call('create_doc', {
          space: 'main',
          path: `sandbox/concurrent-mcp-${idx + 1}.mdx`,
          title: `Concurrent MCP ${idx + 1}`,
          content: `## Concurrent ${idx + 1}\n\nCreated in 6-way parallel batch.`,
        }),
      ),
    );
    for (let i = 0; i < batchResults.length; i += 1) {
      assert.equal(
        batchResults[i].isError,
        false,
        `concurrent create_doc #${i + 1} failed: ${JSON.stringify(batchResults[i].data)}`,
      );
      assert.equal(batchResults[i].data.version, 1);
    }
  });

  await check('concurrent patch_section & replace_doc writes allow exactly 1 winner and return version_conflict with currentVersion', async () => {
    const raceDoc = await boss.ok('create_doc', {
      path: 'sandbox/race',
      title: 'Race Target',
      content: '## Race Section\n\nbase content',
    });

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
  // 8. Instant API key revocation -> 401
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
  // 9. Failure-only login rate limiting (429), XFF spoofing defense & clear on success
  // -------------------------------------------------------------------------
  await check('failure-only rate limiting clears on login success, triggers 429 on repeated wrong passwords (ignoring XFF), and does not lock out legitimate Owner', async () => {
    // 3 wrong passwords for Owner (< pairMax=5), then 1 valid login clears failure counter
    for (let i = 0; i < 3; i += 1) {
      const wrong = await jsonReq('/api/admin/session', {
        method: 'POST',
        body: { email: 'owner@example.com', password: 'WrongPassword123!' },
      });
      assert.equal(wrong.status, 401);
    }
    const ownerOk1 = await jsonReq('/api/admin/session', {
      method: 'POST',
      body: { email: 'owner@example.com', password: ownerPassword },
    });
    assert.equal(ownerOk1.status, 200, `owner login should succeed before pairMax: ${ownerOk1.text}`);

    // 4 more wrong passwords still return 401 (proving previous 3 failures were cleared)
    for (let i = 0; i < 4; i += 1) {
      const wrong = await jsonReq('/api/admin/session', {
        method: 'POST',
        body: { email: 'owner@example.com', password: 'WrongPassword456!' },
      });
      assert.equal(wrong.status, 401, `attempt ${i + 1} after clear should be 401, got ${wrong.status}`);
    }
    const ownerOk2 = await jsonReq('/api/admin/session', {
      method: 'POST',
      body: { email: 'owner@example.com', password: ownerPassword },
    });
    assert.equal(ownerOk2.status, 200, `owner login after 4 failures should still succeed & clear: ${ownerOk2.text}`);

    // Repeated wrong logins for an unknown target email trigger 429 even when rotating X-Forwarded-For
    const targetEmail = `ratelimit-target-${randomBytes(4).toString('hex')}@example.com`;
    let got429 = false;
    let retryAfterHeader = null;

    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const res = await jsonReq('/api/admin/session', {
        method: 'POST',
        headers: { 'X-Forwarded-For': `203.0.113.${attempt}` },
        body: { email: targetEmail, password: 'WrongPassword123!' },
      });
      if (res.status === 429) {
        got429 = true;
        retryAfterHeader = res.headers.get('retry-after');
        break;
      }
      assert.equal(res.status, 401, `expected 401 before 429 on attempt ${attempt}, got ${res.status}`);
    }

    assert.equal(got429, true, 'expected 429 Too Many Requests after repeated failed logins');
    assert.ok(retryAfterHeader && Number(retryAfterHeader) > 0, 'Retry-After header should be present');

    // Legitimate Owner is NOT locked out by the unknown-email brute-force probe
    const ownerStillWorks = await jsonReq('/api/admin/session', {
      method: 'POST',
      body: { email: 'owner@example.com', password: ownerPassword },
    });
    assert.equal(
      ownerStillWorks.status,
      200,
      `unknown-email probe must not lock out legitimate Owner: ${ownerStillWorks.text}`,
    );
  });

  // -------------------------------------------------------------------------
  // 10. v0.3 Multi-space governance lifecycle (CRUD, members RBAC, main/owner protection)
  // -------------------------------------------------------------------------
  const outsiderPassword = `OutsiderPass!${randomBytes(8).toString('hex')}`;
  const spaceAdminPassword = `SpaceAdminPass!${randomBytes(8).toString('hex')}`;
  secretStringsToScan.push(outsiderPassword, spaceAdminPassword);

  let outsiderCookie = '';
  let outsiderUser = null;
  let spaceAdminCookie = '';
  let spaceAdminUser = null;
  let engVaultSpace = null;
  let teamIntSpace = null;
  const privateMarker = `VERIFY_V03_PRIVATE_${randomBytes(6).toString('hex')}`;

  await check('v0.3 multi-space CRUD, reserved slug rejection, members RBAC, and last-owner / main protection', async () => {
    // Invite an outsider (site admin — NOT a member of eng-vault!) and a space admin (site member)
    const outsiderInv = await jsonReq('/api/admin/invitations', {
      method: 'POST',
      cookie: ownerCookie,
      body: { email: 'outsider-admin@example.com', role: 'admin', expiresInDays: 7 },
    });
    assert.equal(outsiderInv.status, 200, outsiderInv.text);
    secretStringsToScan.push(outsiderInv.body.token);
    const outsiderAcc = await jsonReq('/api/auth/invite', {
      method: 'POST',
      body: {
        action: 'accept',
        token: outsiderInv.body.token,
        email: 'outsider-admin@example.com',
        name: 'Outsider SiteAdmin',
        password: outsiderPassword,
      },
    });
    assert.equal(outsiderAcc.status, 201, outsiderAcc.text);
    outsiderUser = outsiderAcc.body.user;
    outsiderCookie = extractCookies(outsiderAcc.headers);

    const saInv = await jsonReq('/api/admin/invitations', {
      method: 'POST',
      cookie: ownerCookie,
      body: { email: 'carol@example.com', role: 'member', expiresInDays: 7 },
    });
    assert.equal(saInv.status, 200, saInv.text);
    secretStringsToScan.push(saInv.body.token);
    const saAcc = await jsonReq('/api/auth/invite', {
      method: 'POST',
      body: {
        action: 'accept',
        token: saInv.body.token,
        email: 'carol@example.com',
        name: 'Carol SpaceAdmin',
        password: spaceAdminPassword,
      },
    });
    assert.equal(saAcc.status, 201, saAcc.text);
    spaceAdminUser = saAcc.body.user;
    spaceAdminCookie = extractCookies(saAcc.headers);

    // Reject invalid & reserved slugs
    for (const badSlug of ['Bad_Slug', 'spaces', 'llms.txt', 'admin', '-dash']) {
      const badRes = await jsonReq('/api/admin/spaces', {
        method: 'POST',
        cookie: ownerCookie,
        body: { slug: badSlug, name: 'Bad Space' },
      });
      assert.equal(badRes.status, 400, `expected 400 for slug "${badSlug}", got ${badRes.status}`);
    }

    // Create private space (defaults: visibility='private', allowMcpWrite=true)
    const createPriv = await jsonReq('/api/admin/spaces', {
      method: 'POST',
      cookie: ownerCookie,
      body: { slug: 'eng-vault', name: 'Engineering Vault', description: 'Private eng docs' },
    });
    assert.equal(createPriv.status, 201, createPriv.text);
    engVaultSpace = createPriv.body.space;
    assert.equal(engVaultSpace.visibility, 'private');
    assert.equal(engVaultSpace.allowMcpWrite, true);
    assert.match(createPriv.headers.get('cache-control') ?? '', /private, no-store/i);

    // Create internal space
    const createInt = await jsonReq('/api/admin/spaces', {
      method: 'POST',
      cookie: ownerCookie,
      body: { slug: 'team-int', name: 'Team Internal', visibility: 'internal' },
    });
    assert.equal(createInt.status, 201, createInt.text);
    teamIntSpace = createInt.body.space;
    assert.equal(teamIntSpace.visibility, 'internal');

    // Add Carol as space admin & Bob as viewer on eng-vault
    const addCarol = await jsonReq('/api/admin/spaces/eng-vault/members', {
      method: 'POST',
      cookie: ownerCookie,
      body: { userId: spaceAdminUser.id, role: 'admin' },
    });
    assert.equal(addCarol.status, 201, addCarol.text);

    const addBob = await jsonReq('/api/admin/spaces/eng-vault/members', {
      method: 'POST',
      cookie: ownerCookie,
      body: { userId: memberUser.id, role: 'viewer' },
    });
    assert.equal(addBob.status, 201, addBob.text);

    // Space admin (Carol) CANNOT promote Bob to admin or demote Owner, CAN promote Bob to editor
    const carolEscalate = await jsonReq('/api/admin/spaces/eng-vault/members', {
      method: 'PATCH',
      cookie: spaceAdminCookie,
      body: { userId: memberUser.id, role: 'admin' },
    });
    assert.equal(carolEscalate.status, 403);

    const carolDemoteOwner = await jsonReq('/api/admin/spaces/eng-vault/members', {
      method: 'PATCH',
      cookie: spaceAdminCookie,
      body: { userId: ownerUser.id, role: 'viewer' },
    });
    assert.equal(carolDemoteOwner.status, 403);

    const carolSetEditor = await jsonReq('/api/admin/spaces/eng-vault/members', {
      method: 'PATCH',
      cookie: spaceAdminCookie,
      body: { userId: memberUser.id, role: 'editor' },
    });
    assert.equal(carolSetEditor.status, 200, carolSetEditor.text);

    // Last active space owner protection
    const ownerSelfDemote = await jsonReq('/api/admin/spaces/eng-vault/members', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { userId: ownerUser.id, role: 'admin' },
    });
    assert.equal(ownerSelfDemote.status, 400);

    const ownerSelfRemove = await jsonReq('/api/admin/spaces/eng-vault/members', {
      method: 'DELETE',
      cookie: ownerCookie,
      body: { userId: ownerUser.id },
    });
    assert.equal(ownerSelfRemove.status, 400);

    // Deleting default `main` space is strictly forbidden
    const delMain = await jsonReq('/api/admin/spaces/main', {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    assert.equal(delMain.status, 403);

    // Seed a classified doc in eng-vault
    const createDocRes = await jsonReq('/api/admin/doc', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        space: 'eng-vault',
        path: 'secret-note.mdx',
        title: 'Classified Verify Vault',
        content: `## Secret Procedure\n\n${privateMarker}\n`,
      },
    });
    assert.equal(createDocRes.status, 201, createDocRes.text);
  });

  // -------------------------------------------------------------------------
  // 11. v0.3 Live next start Identity × Outlet Security Matrix
  // -------------------------------------------------------------------------
  await check('v0.3 live HTTP matrix isolates private spaces (uniform 404, zero RSC/title/cache/fallback leaks, MCP allow_mcp_write & anonymous redaction)', async () => {
    // 1. Prime search cache as Owner first
    const ownerSearchRes = await jsonReq(`/api/search?query=${encodeURIComponent(privateMarker)}`, {
      cookie: ownerCookie,
    });
    assert.equal(ownerSearchRes.status, 200);
    assert.ok(ownerSearchRes.text.includes(privateMarker), 'owner search should find private doc');
    assert.match(ownerSearchRes.headers.get('cache-control') ?? '', /private, no-store/i);

    // 2. Unauthorized callers (anonymous & outsider site admin!) see uniform 404 & ZERO leakage
    for (const [label, cookie] of [
      ['anonymous', ''],
      ['outsider-site-admin', outsiderCookie],
    ]) {
      // /docs/eng-vault/secret-note vs /docs/does-not-exist-xyz/secret-note -> identical 404 + zero title/RSC leak
      const privDocPage = await fetch(`${base}/docs/eng-vault/secret-note`, {
        headers: cookie ? { Cookie: cookie } : {},
        redirect: 'manual',
      });
      const missingDocPage = await fetch(`${base}/docs/does-not-exist-xyz/secret-note`, {
        headers: cookie ? { Cookie: cookie } : {},
        redirect: 'manual',
      });
      assert.equal(privDocPage.status, 404, `${label} /docs/eng-vault/secret-note`);
      assert.equal(missingDocPage.status, 404, `${label} /docs/does-not-exist-xyz/secret-note`);
      const privHtml = await privDocPage.text();
      assert.ok(!privHtml.includes('Classified Verify Vault'), `${label} leaked private <title>`);
      assert.ok(!privHtml.includes(privateMarker), `${label} leaked private body`);
      assert.ok(!privHtml.includes('Engineering Vault'), `${label} leaked private space in RSC/layout`);

      // /spaces/eng-vault -> 404 for unauthorized
      const privSettings = await fetch(`${base}/spaces/eng-vault`, {
        headers: cookie ? { Cookie: cookie } : {},
        redirect: 'manual',
      });
      assert.equal(privSettings.status, 404, `${label} /spaces/eng-vault`);

      // .md & Accept: text/markdown -> 404
      const privMd = await fetch(`${base}/docs/eng-vault/secret-note.md`, {
        headers: cookie ? { Cookie: cookie } : {},
      });
      assert.equal(privMd.status, 404, `${label} .md`);
      const privAcceptMd = await fetch(`${base}/docs/eng-vault/secret-note`, {
        headers: { Accept: 'text/markdown', ...(cookie ? { Cookie: cookie } : {}) },
      });
      assert.equal(privAcceptMd.status, 404, `${label} Accept: text/markdown`);

      // /llms.txt & /llms-full.txt (global zero leak + ?space=eng-vault 404)
      for (const ep of ['/llms.txt', '/llms-full.txt']) {
        const gRes = await fetch(`${base}${ep}`, { headers: cookie ? { Cookie: cookie } : {} });
        assert.equal(gRes.status, 200);
        const gText = await gRes.text();
        assert.ok(!gText.includes(privateMarker), `${label} ${ep} leaked private content`);
        assert.ok(!gText.includes('Classified Verify Vault'), `${label} ${ep} leaked private title`);

        const sRes = await fetch(`${base}${ep}?space=eng-vault`, {
          headers: cookie ? { Cookie: cookie } : {},
        });
        assert.equal(sRes.status, 404, `${label} ${ep}?space=eng-vault`);
      }

      // /api/search -> 0 hits (cache isolation!) & ?space=eng-vault -> 404
      const sGlobal = await jsonReq(`/api/search?query=${encodeURIComponent(privateMarker)}`, { cookie });
      assert.equal(sGlobal.status, 200);
      assert.deepEqual(sGlobal.body, [], `${label} search leaked cached private doc`);

      const sScoped = await jsonReq(`/api/search?space=eng-vault&query=${encodeURIComponent(privateMarker)}`, { cookie });
      assert.equal(sScoped.status, 404, `${label} scoped search`);

      // /api/stats?space=eng-vault -> 404
      const statsScoped = await jsonReq('/api/stats?space=eng-vault', { cookie });
      assert.equal(statsScoped.status, 404, `${label} scoped stats`);
    }

    // 3. Anonymous actor redaction on /api/stats?space=main vs authenticated real actor name
    const anonStats = await jsonReq('/api/stats?space=main');
    assert.equal(anonStats.status, 200);
    assert.ok(!anonStats.text.includes('Alice Owner'), 'anonymous stats must redact member names');
    const authStats = await jsonReq('/api/stats?space=main', { cookie: ownerCookie });
    assert.equal(authStats.status, 200);
    assert.ok(authStats.text.includes('Alice Owner'), 'authenticated stats should show real actor name');

    // 4. Authorized member reads /docs/eng-vault/secret-note, .md, Accept: text/markdown, /spaces/eng-vault & export role matrix
    const authMd = await fetch(`${base}/docs/eng-vault/secret-note`, {
      headers: { Accept: 'text/markdown', Cookie: spaceAdminCookie },
    });
    assert.equal(authMd.status, 200);
    assert.ok((await authMd.text()).includes(privateMarker));
    assert.match(authMd.headers.get('cache-control') ?? '', /private, no-store/i);

    const authSettings = await fetch(`${base}/spaces/eng-vault`, {
      headers: { Cookie: spaceAdminCookie },
    });
    assert.equal(authSettings.status, 200);

    // Export matrix: outsider -> 404, editor (Bob) -> 403, space admin (Carol) -> 200
    assert.equal(
      (await fetch(`${base}/api/admin/export?space=eng-vault`, { headers: { Cookie: outsiderCookie } })).status,
      404,
    );
    assert.equal(
      (await fetch(`${base}/api/admin/export?space=eng-vault`, { headers: { Cookie: memberCookie } })).status,
      403,
    );
    const carolExport = await fetch(`${base}/api/admin/export?space=eng-vault`, {
      headers: { Cookie: spaceAdminCookie },
    });
    assert.equal(carolExport.status, 200);
    assert.match(carolExport.headers.get('cache-control') ?? '', /private, no-store/i);

    // 5. Space-scoped MCP client, cross-space move_doc rejection, allow_mcp_write=false kill-switch, and member removal
    const vaultKeyClient = await issueMcpClient(
      memberCookie,
      'bob-vault-writer',
      ['read', 'write', 'tree'],
      ['*'],
      [engVaultSpace.id],
    );
    const ownerDualClient = await issueMcpClient(
      ownerCookie,
      'owner-dual-space',
      ['admin'],
      ['*'],
      ['space_main', engVaultSpace.id],
    );

    // Bob's vault-only key reads & patches eng-vault, cannot read main
    const vaultRead = await vaultKeyClient.ok('read_doc', { space: 'eng-vault', path: 'secret-note.mdx' });
    assert.ok(vaultRead.content.includes(privateMarker));
    await vaultKeyClient.denied('read_doc', { space: 'main', path: 'index.mdx' }, 'not_found');

    // Cross-space move_doc rejected even for owner dual-space key
    await ownerDualClient.denied(
      'move_doc',
      { from: 'eng-vault/secret-note.mdx', to: 'main/leaked-secret.mdx' },
      'bad_request',
    );

    // Toggle allow_mcp_write = false -> MCP writes blocked, MCP reads & Web editor still succeed
    const disableMcp = await jsonReq('/api/admin/spaces/eng-vault', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { allowMcpWrite: false },
    });
    assert.equal(disableMcp.status, 200);

    await vaultKeyClient.denied(
      'patch_section',
      {
        space: 'eng-vault',
        path: 'secret-note.mdx',
        heading: 'Secret Procedure',
        content: 'blocked by mcp kill-switch',
        mode: 'append',
        expectedVersion: vaultRead.version,
      },
      'forbidden',
    );
    await vaultKeyClient.ok('read_doc', { space: 'eng-vault', path: 'secret-note.mdx' });

    const webEdit = await jsonReq('/api/admin/doc', {
      method: 'PUT',
      cookie: memberCookie,
      body: {
        space: 'eng-vault',
        path: 'secret-note.mdx',
        content: `---\ntitle: Classified Verify Vault\n---\n\n## Secret Procedure\n\n${privateMarker} web ok\n`,
        expectedVersion: vaultRead.version,
      },
    });
    assert.equal(webEdit.status, 200, webEdit.text);

    // Re-enable allow_mcp_write, then remove Bob from eng-vault -> Bob's old vault key IMMEDIATELY gets 404!
    await jsonReq('/api/admin/spaces/eng-vault', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { allowMcpWrite: true },
    });
    const removeBob = await jsonReq('/api/admin/spaces/eng-vault/members', {
      method: 'DELETE',
      cookie: ownerCookie,
      body: { userId: memberUser.id },
    });
    assert.equal(removeBob.status, 200, removeBob.text);

    await vaultKeyClient.denied('read_doc', { space: 'eng-vault', path: 'secret-note.mdx' }, 'not_found');
    const bobOldKeyLlms = await fetch(`${base}/llms.txt?space=eng-vault`, {
      headers: { Authorization: `Bearer ${vaultKeyClient.token}` },
    });
    assert.equal(bobOldKeyLlms.status, 404);

    // 6. Invalid / revoked Bearer + valid Owner Cookie NEVER falls back to Owner Cookie
    for (const authVal of [`Bearer ${reader.token}`, 'Bearer sk_doc_invalid_combo_token_9999', 'Bearer ']) {
      const comboHeaders = { Authorization: authVal, Cookie: ownerCookie };
      assert.equal(
        (await fetch(`${base}/api/admin/spaces/eng-vault`, { headers: comboHeaders })).status,
        404,
        `combo ${authVal} space get`,
      );
      assert.equal(
        (await fetch(`${base}/llms.txt?space=eng-vault`, { headers: comboHeaders })).status,
        404,
        `combo ${authVal} llms`,
      );
      assert.equal(
        (await fetch(`${base}/api/search?space=eng-vault&query=${encodeURIComponent(privateMarker)}`, { headers: comboHeaders })).status,
        404,
        `combo ${authVal} search`,
      );
      assert.equal(
        (await fetch(`${base}/api/stats?space=eng-vault`, { headers: comboHeaders })).status,
        404,
        `combo ${authVal} stats`,
      );
      assert.equal(
        (await fetch(`${base}/api/admin/export?space=eng-vault`, { headers: comboHeaders })).status,
        401,
        `combo ${authVal} export`,
      );
      const comboMcp = await fetch(`${base}/api/mcp`, {
        method: 'POST',
        headers: {
          ...comboHeaders,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'tools/list' }),
      });
      assert.equal(comboMcp.status, 401, `combo ${authVal} mcp`);
    }

    // 7. Wave R2 E2E production hardening checks:
    //    (a) Anonymous GET /api/admin/spaces omits `createdBy` & `memberCount`
    const anonSpaces = await jsonReq('/api/admin/spaces');
    assert.equal(anonSpaces.status, 200);
    assert.ok(Array.isArray(anonSpaces.body?.spaces) && anonSpaces.body.spaces.length > 0);
    for (const sp of anonSpaces.body.spaces) {
      assert.equal('createdBy' in sp, false, 'anonymous /api/admin/spaces leaked createdBy');
      assert.equal('memberCount' in sp, false, 'anonymous /api/admin/spaces leaked memberCount');
    }

    //    (b) Invalid / revoked / malformed Authorization headers emit Cache-Control: private, no-store across all read outlets
    for (const authVal of [
      `Bearer ${reader.token}`,
      'Bearer sk_doc_invalid_cache_control_probe',
      'Basic dXNlcjpwYXNz',
    ]) {
      for (const ep of [
        '/api/admin/spaces',
        '/api/stats?space=main',
        '/api/search?query=MCP',
        '/llms.txt',
        '/llms-full.txt',
      ]) {
        const res = await fetch(`${base}${ep}`, {
          headers: { Authorization: authVal, Cookie: ownerCookie },
        });
        assert.equal(res.status, 200, `badAuth ${authVal} ${ep} expected 200, got ${res.status}`);
        const cc = res.headers.get('cache-control') ?? '';
        assert.match(cc, /private/i, `badAuth ${authVal} ${ep} missing private: ${cc}`);
        assert.match(cc, /no-store/i, `badAuth ${authVal} ${ep} missing no-store: ${cc}`);
      }
    }

    //    (c) Private space MCP call does NOT increment anonymous /api/stats `calls`
    const anonCallsBefore = (await jsonReq('/api/stats?space=main')).body.calls;
    await ownerDualClient.ok('read_doc', { space: 'eng-vault', path: 'secret-note.mdx' });
    const anonCallsAfter = (await jsonReq('/api/stats?space=main')).body.calls;
    assert.equal(
      anonCallsAfter,
      anonCallsBefore,
      `private MCP call polluted anonymous main stats calls (${anonCallsBefore} -> ${anonCallsAfter})`,
    );

    //    (d) Under allow_mcp_write = false, the SAME API key is blocked (403) on BOTH MCP and REST /api/admin/doc
    const relockMcp = await jsonReq('/api/admin/spaces/eng-vault', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { allowMcpWrite: false },
    });
    assert.equal(relockMcp.status, 200);
    await ownerDualClient.denied(
      'create_doc',
      { space: 'eng-vault', path: 'mcp-blocked-r2.mdx', title: 'Blocked', content: 'No' },
      'forbidden',
    );
    const restKeyCreateBlocked = await jsonReq('/api/admin/doc', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerDualClient.token}` },
      body: { space: 'eng-vault', path: 'rest-blocked-r2.mdx', title: 'Blocked', content: 'No' },
    });
    assert.equal(restKeyCreateBlocked.status, 403, `REST API key POST should be 403, got ${restKeyCreateBlocked.status}`);
    const restKeyPutBlocked = await jsonReq('/api/admin/doc', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${ownerDualClient.token}` },
      body: {
        space: 'eng-vault',
        path: 'secret-note.mdx',
        content: '---\ntitle: Blocked\n---\n\nNo',
        expectedVersion: vaultRead.version + 1,
      },
    });
    assert.equal(restKeyPutBlocked.status, 403, `REST API key PUT should be 403, got ${restKeyPutBlocked.status}`);
    await jsonReq('/api/admin/spaces/eng-vault', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { allowMcpWrite: true },
    });

    //    (e) main-only API key writing `private-notes/salary` returns uniform 404 with 0 writes to main
    const mainDocsBeforeNoGuess = (await jsonReq('/api/stats?space=main')).body.docs.length;
    const privNotesCreate = await jsonReq('/api/admin/spaces', {
      method: 'POST',
      cookie: ownerCookie,
      body: { slug: 'private-notes', name: 'Private Notes', visibility: 'private' },
    });
    assert.equal(privNotesCreate.status, 201, privNotesCreate.text);
    const mcpPrivNotesErr = await boss.denied(
      'create_doc',
      { path: 'private-notes/salary.mdx', title: 'Salary', content: 'Secret' },
      'not_found',
    );
    const mcpGhostErr = await boss.denied(
      'create_doc',
      { path: 'does-not-exist-r2/salary.mdx', title: 'Salary', content: 'Secret' },
      'not_found',
    );
    assert.deepEqual(mcpPrivNotesErr, mcpGhostErr);
    const restPrivNotesErr = await jsonReq('/api/admin/doc', {
      method: 'POST',
      headers: { Authorization: `Bearer ${boss.token}` },
      body: { path: 'private-notes/salary.mdx', title: 'Salary', content: 'Secret' },
    });
    assert.equal(restPrivNotesErr.status, 404);
    const mainDocsAfterNoGuess = (await jsonReq('/api/stats?space=main')).body.docs.length;
    assert.equal(mainDocsAfterNoGuess, mainDocsBeforeNoGuess, 'no-guess 404 write must not write to main');

    //    (f) Site admin -> member demotion immediately loses `main` management rights (PATCH visibility & export -> 403)
    const preDemoteExport = await fetch(`${base}/api/admin/export?space=main`, {
      headers: { Cookie: outsiderCookie },
    });
    assert.equal(preDemoteExport.status, 200, 'site admin should export main before demotion');

    const demoteOutsider = await jsonReq('/api/admin/users', {
      method: 'PATCH',
      cookie: ownerCookie,
      body: { id: outsiderUser.id, action: 'role', role: 'member' },
    });
    assert.equal(demoteOutsider.status, 200, demoteOutsider.text);

    const postDemotePatchMain = await jsonReq('/api/admin/spaces/main', {
      method: 'PATCH',
      cookie: outsiderCookie,
      body: { visibility: 'internal' },
    });
    assert.equal(postDemotePatchMain.status, 403, `demoted admin PATCH main expected 403, got ${postDemotePatchMain.status}`);
    const postDemoteExportMain = await fetch(`${base}/api/admin/export?space=main`, {
      headers: { Cookie: outsiderCookie },
    });
    assert.equal(postDemoteExportMain.status, 403, `demoted admin export main expected 403, got ${postDemoteExportMain.status}`);

    // 8. Delete custom spaces & verify cleanup (key bound solely to deleted space is immediately revoked)
    const delPrivNotes = await jsonReq('/api/admin/spaces/private-notes', {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    assert.equal(delPrivNotes.status, 200, delPrivNotes.text);

    const delVault = await jsonReq('/api/admin/spaces/eng-vault', {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    assert.equal(delVault.status, 200, delVault.text);
    assert.equal(delVault.body.deleted, true);

    const deletedKeyProbe = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${vaultKeyClient.token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 78, method: 'tools/list' }),
    });
    assert.equal(deletedKeyProbe.status, 401);

    const delTeam = await jsonReq('/api/admin/spaces/team-int', {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    assert.equal(delTeam.status, 200, delTeam.text);
  });

  // -------------------------------------------------------------------------
  // 12. v0.4 E2E: AI Proposal approval workflow, stale 409 persistence & stats
  // -------------------------------------------------------------------------
  await check('v0.4 AI proposal workflow, dual-actor merge, stale 409 persistence, and /proposals page work', async () => {
    const proposeKey = await issueMcpClient(
      ownerCookie,
      'v04-propose-bot',
      ['read', 'write', 'tree', 'delete'],
      ['content/docs/*'],
      ['space_main'],
      'propose',
    );
    assert.equal(proposeKey.key.writeMode, 'propose');

    const propPath = 'v04-verify/proposal-demo.mdx';
    const createdProp = await proposeKey.ok('create_doc', {
      space: 'main',
      path: propPath,
      title: 'V04 Proposal Demo',
      content: '## Overview\n\nInitial proposed draft.\n',
    });
    assert.equal(createdProp.proposed, true, `expected proposed: true, got ${JSON.stringify(createdProp)}`);
    const prop1Id = createdProp.proposalId;
    assert.ok(typeof prop1Id === 'string' && prop1Id.length > 0, `missing proposalId in ${JSON.stringify(createdProp)}`);

    // Live doc must NOT exist yet
    await proposeKey.denied('read_doc', { space: 'main', path: propPath }, 'not_found');

    // Destructive / tree ops blocked for propose-mode keys
    await proposeKey.denied('delete_doc', { space: 'main', path: 'index.mdx' }, 'forbidden');
    await proposeKey.denied(
      'move_doc',
      { space: 'main', from: 'index.mdx', to: 'index-moved.mdx' },
      'forbidden',
    );

    // list_proposals returns the pending proposal
    const listedProps = await proposeKey.ok('list_proposals', { space: 'main', status: 'pending' });
    assert.ok(listedProps.proposals.some((p) => p.id === prop1Id), 'list_proposals missing pending proposal');

    // /api/stats exposes pendingProposals to signed-in owner and 0 to anonymous
    const ownerStats = await jsonReq('/api/stats?space=main', { cookie: ownerCookie });
    assert.equal(ownerStats.status, 200);
    assert.ok(ownerStats.body.pendingProposals >= 1, 'owner stats missing pendingProposals');
    const anonStats = await jsonReq('/api/stats?space=main');
    assert.equal(anonStats.status, 200);
    assert.equal(anonStats.body.pendingProposals, 0, 'anonymous stats must not leak pendingProposals');

    // /proposals UI route renders cleanly
    const proposalsPage = await fetch(`${base}/proposals`);
    assert.equal(proposalsPage.status, 200);

    // API key cannot approve or reject proposals (401/403)
    const keyApprove = await jsonReq(`/api/admin/proposals/${encodeURIComponent(prop1Id)}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${proposeKey.token}` },
      body: { reviewNote: 'self-approve attempt' },
    });
    assert.ok(keyApprove.status === 401 || keyApprove.status === 403, `expected 401/403, got ${keyApprove.status}`);

    // Human Owner approves -> 200, doc created at v1 with dual-actor attribution
    const approved1 = await jsonReq(`/api/admin/proposals/${encodeURIComponent(prop1Id)}/approve`, {
      method: 'POST',
      cookie: ownerCookie,
      body: { reviewNote: 'LGTM' },
    });
    assert.equal(approved1.status, 200, approved1.text);
    assert.equal(approved1.body.proposal.status, 'approved');
    assert.equal(approved1.body.document.version, 1);

    const revs = await jsonReq(`/api/admin/revisions?space=main&path=${encodeURIComponent(propPath)}`, {
      cookie: ownerCookie,
    });
    assert.equal(revs.status, 200, revs.text);
    assert.ok(revs.body.revisions[0].actor.name.includes('Alice Owner'));
    assert.ok(revs.body.revisions[0].actor.name.includes('v04-propose-bot'));

    // Submit a second proposal (patch_section at v1), then update live doc directly to v2 before approving
    const patchedProp = await proposeKey.ok('patch_section', {
      space: 'main',
      path: propPath,
      heading: 'Overview',
      content: 'Stale agent append.',
      mode: 'append',
      expectedVersion: 1,
    });
    assert.equal(patchedProp.proposed, true);
    const prop2Id = patchedProp.proposalId;
    assert.ok(typeof prop2Id === 'string' && prop2Id.length > 0, `missing proposalId in ${JSON.stringify(patchedProp)}`);

    const liveUpdate = await jsonReq('/api/admin/doc', {
      method: 'PUT',
      cookie: ownerCookie,
      body: {
        space: 'main',
        path: propPath,
        content: '---\ntitle: V04 Proposal Demo\n---\n\n## Overview\n\nLIVE_OWNER_V2_CONTENT\n',
        expectedVersion: 1,
      },
    });
    assert.equal(liveUpdate.status, 200, liveUpdate.text);
    assert.equal(liveUpdate.body.version, 2);

    // Approving stale proposal returns 409 AND persists status='stale' in DB without overwriting v2
    const staleApprove = await jsonReq(`/api/admin/proposals/${encodeURIComponent(prop2Id)}/approve`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {},
    });
    assert.equal(staleApprove.status, 409, staleApprove.text);
    assert.equal(staleApprove.body.error, 'version_conflict');
    assert.equal(staleApprove.body.proposal.status, 'stale');

    const recheckStale = await jsonReq(`/api/admin/proposals/${encodeURIComponent(prop2Id)}`, {
      cookie: ownerCookie,
    });
    assert.equal(recheckStale.status, 200, recheckStale.text);
    assert.equal(recheckStale.body.proposal.status, 'stale');

    const liveAfterStale = await jsonReq(`/api/admin/doc?space=main&path=${encodeURIComponent(propPath)}`, {
      cookie: ownerCookie,
    });
    assert.equal(liveAfterStale.status, 200);
    assert.equal(liveAfterStale.body.version, 2);
    assert.ok(liveAfterStale.body.content.includes('LIVE_OWNER_V2_CONTENT'));

    // Cleanup proposal demo doc
    const delDemo = await jsonReq('/api/admin/doc', {
      method: 'DELETE',
      cookie: ownerCookie,
      body: { space: 'main', path: propPath, expectedVersion: 2 },
    });
    assert.equal(delDemo.status, 200, delDemo.text);
  });

  // -------------------------------------------------------------------------
  // 13. v0.4 E2E: Asset media library security matrix & MCP short-lived upload
  // -------------------------------------------------------------------------
  const TINY_PNG_BYTES = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
    0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
    0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
    0xb0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
    0x44, 0xae, 0x42, 0x60, 0x82,
  ]);

  await check('v0.4 asset media library enforces magic bytes (no SVG/HTML), 404 private isolation, security headers, and MCP single-use upload', async () => {
    const createPriv = await jsonReq('/api/admin/spaces', {
      method: 'POST',
      cookie: ownerCookie,
      body: { slug: 'v04-media', name: 'V04 Private Media', visibility: 'private' },
    });
    assert.equal(createPriv.status, 201, createPriv.text);
    const privSpace = createPriv.body.space;

    const uploadMultipart = async (spaceSlug, bytes, filename, mime, cookie) => {
      const form = new FormData();
      form.set('file', new Blob([bytes], { type: mime }), filename);
      return fetch(`${base}/api/spaces/${encodeURIComponent(spaceSlug)}/assets`, {
        method: 'POST',
        headers: cookie ? { Cookie: cookie } : {},
        body: form,
      });
    };

    // Valid PNG -> 201
    const okPng = await uploadMultipart('v04-media', TINY_PNG_BYTES, 'diagram.png', 'image/png', ownerCookie);
    assert.equal(okPng.status, 201, await okPng.clone().text());
    const uploaded1 = await okPng.json();
    assert.equal(uploaded1.asset.mimeType, 'image/png');

    // Spoofed SVG as .png, raw SVG, and HTML -> rejected 400
    const svgPayload = strToU8('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const fakePng = await uploadMultipart('v04-media', svgPayload, 'spoof.png', 'image/png', ownerCookie);
    assert.equal(fakePng.status, 400, `spoofed SVG expected 400, got ${fakePng.status}`);

    const rawSvg = await uploadMultipart('v04-media', svgPayload, 'icon.svg', 'image/svg+xml', ownerCookie);
    assert.equal(rawSvg.status, 400, `raw SVG expected 400, got ${rawSvg.status}`);

    const htmlPayload = strToU8('<!doctype html><html><body><script>alert(1)</script></body></html>');
    const htmlUpload = await uploadMultipart('v04-media', htmlPayload, 'evil.html', 'text/html', ownerCookie);
    assert.equal(htmlUpload.status, 400, `HTML expected 400, got ${htmlUpload.status}`);

    const assetUrl = `/api/spaces/v04-media/assets/${encodeURIComponent(uploaded1.asset.id)}`;

    // Anonymous, non-member Bob, and invalid Bearer + Owner Cookie combo -> unified 404
    assert.equal((await fetch(`${base}${assetUrl}`)).status, 404);
    assert.equal((await fetch(`${base}${assetUrl}`, { headers: { Cookie: memberCookie } })).status, 404);
    assert.equal(
      (await fetch(`${base}${assetUrl}`, {
        headers: { Authorization: 'Bearer sk_doc_invalid_asset_probe', Cookie: ownerCookie },
      })).status,
      404,
    );

    // Owner GET returns 200 + strict security headers + exact bytes
    const ownerGet = await fetch(`${base}${assetUrl}`, { headers: { Cookie: ownerCookie } });
    assert.equal(ownerGet.status, 200);
    assert.equal(ownerGet.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(ownerGet.headers.get('content-security-policy'), "default-src 'none'; sandbox");
    assert.equal(ownerGet.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(new Uint8Array(await ownerGet.arrayBuffer()), TINY_PNG_BYTES);

    // MCP create_asset_upload -> PUT /api/assets/upload/[token] -> replay rejected -> GET bytes -> list_assets
    const mediaKey = await issueMcpClient(
      ownerCookie,
      'v04-media-bot',
      ['read', 'write'],
      ['v04-media/*'],
      [privSpace.id],
    );
    const ticket = await mediaKey.ok('create_asset_upload', {
      space: 'v04-media',
      filename: 'mcp-shot.png',
      alt: 'MCP Architecture',
    });
    assert.ok(ticket.uploadUrl.startsWith('/api/assets/upload/'));
    secretStringsToScan.push(ticket.uploadToken);

    const putTokenRes = await fetch(`${base}${ticket.uploadUrl}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: TINY_PNG_BYTES,
    });
    assert.equal(putTokenRes.status, 201, await putTokenRes.clone().text());

    // Replay same single-use token must fail (410/404/401)
    const replayRes = await fetch(`${base}${ticket.uploadUrl}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: TINY_PNG_BYTES,
    });
    assert.ok(
      replayRes.status === 410 || replayRes.status === 404 || replayRes.status === 401,
      `expected 410/404/401 on token replay, got ${replayRes.status}`,
    );

    const mcpAssetGet = await fetch(`${base}/api/spaces/v04-media/assets/${encodeURIComponent(ticket.assetId)}`, {
      headers: { Cookie: ownerCookie },
    });
    assert.equal(mcpAssetGet.status, 200);
    assert.deepEqual(new Uint8Array(await mcpAssetGet.arrayBuffer()), TINY_PNG_BYTES);

    const listedAssets = await mediaKey.ok('list_assets', { space: 'v04-media' });
    assert.ok(listedAssets.assets.some((a) => a.id === ticket.assetId), 'list_assets missing MCP uploaded asset');
    assert.ok(listedAssets.assets.some((a) => a.id === uploaded1.asset.id), 'list_assets missing multipart asset');

    // Cleanup assets and private media space
    for (const id of [uploaded1.asset.id, ticket.assetId]) {
      const delAsset = await jsonReq(`/api/spaces/v04-media/assets/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        cookie: ownerCookie,
      });
      assert.equal(delAsset.status, 200, delAsset.text);
    }
    const delPriv = await jsonReq('/api/admin/spaces/v04-media', {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    assert.equal(delPriv.status, 200, delPriv.text);
  });

  // -------------------------------------------------------------------------
  // 14. v0.4 E2E: Mermaid & KaTeX page rendering + MDX sandbox blocking
  // -------------------------------------------------------------------------
  await check('v0.4 Mermaid, KaTeX (trust: false), and native asset images render safely while blocking JS/script payloads', async () => {
    const form = new FormData();
    form.set('file', new Blob([TINY_PNG_BYTES], { type: 'image/png' }), 'arch-main.png');
    const mainUpload = await fetch(`${base}/api/spaces/main/assets`, {
      method: 'POST',
      headers: { Cookie: ownerCookie },
      body: form,
    });
    assert.equal(mainUpload.status, 201, await mainUpload.clone().text());
    const mainAsset = (await mainUpload.json()).asset;

    const renderPath = 'v04-verify/tech-render.mdx';
    const richContent = [
      '## Formula & Architecture',
      '',
      'Inline complexity $O(\\log n)$ and display probability:',
      '',
      '$$P(x) = \\frac{1}{n}$$',
      '',
      'Untrusted KaTeX link neutralized: $\\href{javascript:alert(1)}{click}$',
      '',
      '```mermaid',
      'graph LR',
      '  A[Agent] --> B[NextStian]',
      '```',
      '',
      `![arch](${mainAsset.url})`,
      '',
    ].join('\n');

    const createdDoc = await jsonReq('/api/admin/doc', {
      method: 'POST',
      cookie: ownerCookie,
      body: { space: 'main', path: renderPath, title: 'Tech Render Verify', content: richContent },
    });
    assert.equal(createdDoc.status, 201, createdDoc.text);

    const renderedRes = await fetch(`${base}/docs/main/v04-verify/tech-render`);
    assert.equal(renderedRes.status, 200);
    const html = await renderedRes.text();
    assert.ok(html.includes('katex'), 'rendered HTML missing KaTeX output');
    assert.ok(html.includes('data-mermaid-block'), 'rendered HTML missing MermaidBlock marker');
    assert.ok(html.includes('<img') && html.includes(mainAsset.url), 'rendered HTML missing native <img> asset');
    assert.ok(!/javascript:alert\(1\)/i.test(html), 'KaTeX leaked javascript: payload into HTML');

    // MDX sandbox still rejects JS expressions and raw <script> tags
    const exprRes = await jsonReq('/api/admin/doc', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        space: 'main',
        path: 'v04-verify/evil-expr.mdx',
        title: 'Evil Expr',
        content: 'Leak {process.env.SECRET}',
      },
    });
    assert.ok(exprRes.status === 400 || exprRes.status === 422, `expected 400/422 for JS expr, got ${exprRes.status}`);

    const scriptRes = await jsonReq('/api/admin/doc', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        space: 'main',
        path: 'v04-verify/evil-script.mdx',
        title: 'Evil Script',
        content: '<script>alert(1)</script>',
      },
    });
    assert.ok(scriptRes.status === 400 || scriptRes.status === 422, `expected 400/422 for <script>, got ${scriptRes.status}`);

    // Cleanup tech-render doc and main asset
    const delDoc = await jsonReq('/api/admin/doc', {
      method: 'DELETE',
      cookie: ownerCookie,
      body: { space: 'main', path: renderPath, expectedVersion: 1 },
    });
    assert.equal(delDoc.status, 200, delDoc.text);

    const delAsset = await jsonReq(`/api/spaces/main/assets/${encodeURIComponent(mainAsset.id)}`, {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    assert.equal(delAsset.status, 200, delAsset.text);
  });

  // -------------------------------------------------------------------------
  // 15. v0.4 Wave R2 E2E: 5-way concurrent approve race on same pending Proposal
  // -------------------------------------------------------------------------
  await check('v0.4 concurrent 5-way approve race allows strictly 1 winner (200), 4 conflicts (409), zero 500, and increments doc version once', async () => {
    const racePath = 'v04-verify/concurrent-approve.mdx';
    const createdTarget = await jsonReq('/api/admin/doc', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        space: 'main',
        path: racePath,
        title: 'Concurrent Approve Target',
        content: '## Race\n\nInitial version 1 body.\n',
      },
    });
    assert.equal(createdTarget.status, 201, createdTarget.text);
    assert.equal(createdTarget.body.version, 1);

    const raceProposeKey = await issueMcpClient(
      ownerCookie,
      'v04-race-propose-bot',
      ['read', 'write'],
      ['*'],
      ['space_main'],
      'propose',
    );
    const pendingProp = await raceProposeKey.ok('replace_doc', {
      space: 'main',
      path: racePath,
      content: '---\ntitle: Concurrent Approve Target\n---\n\n## Race\n\nApproved atomically once.\n',
      expectedVersion: 1,
      summary: '5-way concurrent approve race test',
    });
    assert.equal(pendingProp.proposed, true);
    const racePropId = pendingProp.proposalId;
    assert.ok(typeof racePropId === 'string' && racePropId.length > 0, `missing proposalId: ${JSON.stringify(pendingProp)}`);

    const raceResponses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        jsonReq(`/api/admin/proposals/${encodeURIComponent(racePropId)}/approve`, {
          method: 'POST',
          cookie: ownerCookie,
          body: { reviewNote: `concurrent-approve-${idx + 1}` },
        }),
      ),
    );

    const raceStatuses = raceResponses.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(
      raceStatuses,
      [200, 409, 409, 409, 409],
      `expected strictly [200, 409, 409, 409, 409] with zero 500, got ${JSON.stringify(
        raceResponses.map((r) => ({ status: r.status, body: r.body })),
      )}`,
    );

    const winner = raceResponses.find((r) => r.status === 200);
    assert.equal(winner.body.proposal.status, 'approved');
    assert.equal(winner.body.document.version, 2);

    const liveAfterRace = await jsonReq(`/api/admin/doc?space=main&path=${encodeURIComponent(racePath)}`, {
      cookie: ownerCookie,
    });
    assert.equal(liveAfterRace.status, 200, liveAfterRace.text);
    assert.equal(liveAfterRace.body.version, 2, 'target document version must increment strictly once');
    assert.ok(liveAfterRace.body.content.includes('Approved atomically once.'));

    const delRaceDoc = await jsonReq('/api/admin/doc', {
      method: 'DELETE',
      cookie: ownerCookie,
      body: { space: 'main', path: racePath, expectedVersion: 2 },
    });
    assert.equal(delRaceDoc.status, 200, delRaceDoc.text);
  });

  // -------------------------------------------------------------------------
  // 16. v0.4 Wave R2 E2E: Dual-review security boundaries, headers, Pandoc math & non-member proposals
  // -------------------------------------------------------------------------
  await check('v0.4 Wave R2 security boundaries: restricted/propose keys (403), fake token, evil.svg PNG headers, Pandoc math anchors, and non-member public proposals (403)', async () => {
    // (a) Upload a valid PNG named "evil.svg" into public space `main`
    const evilSvgForm = new FormData();
    evilSvgForm.set('file', new Blob([TINY_PNG_BYTES], { type: 'image/png' }), 'evil.svg');
    const evilSvgUpload = await fetch(`${base}/api/spaces/main/assets`, {
      method: 'POST',
      headers: { Cookie: ownerCookie },
      body: evilSvgForm,
    });
    assert.equal(evilSvgUpload.status, 201, await evilSvgUpload.clone().text());
    const evilSvgAsset = (await evilSvgUpload.json()).asset;
    assert.equal(evilSvgAsset.mimeType, 'image/png');

    // Public anonymous download must return Cache-Control: public, max-age=60, must-revalidate (no immutable)
    // and Content-Disposition normalized to .png (never .svg)
    const anonDownload = await fetch(`${base}/api/spaces/main/assets/${encodeURIComponent(evilSvgAsset.id)}`);
    assert.equal(anonDownload.status, 200);
    const anonCacheControl = anonDownload.headers.get('cache-control') ?? '';
    assert.equal(
      anonCacheControl,
      'public, max-age=60, must-revalidate',
      `unexpected public asset Cache-Control: ${anonCacheControl}`,
    );
    assert.ok(!/immutable/i.test(anonCacheControl), `Cache-Control must not include immutable: ${anonCacheControl}`);
    const disposition = anonDownload.headers.get('content-disposition') ?? '';
    assert.match(disposition, /\.png"?$/i, `Content-Disposition must end in .png: ${disposition}`);
    assert.ok(!/\.svg/i.test(disposition), `Content-Disposition must not contain .svg: ${disposition}`);
    assert.equal(anonDownload.headers.get('content-type'), 'image/png');
    assert.deepEqual(new Uint8Array(await anonDownload.arrayBuffer()), TINY_PNG_BYTES);

    // (b) Path-prefix-restricted key (`main/mcp`) -> 403 on POST assets, MCP create_asset_upload, and DELETE asset
    const prefixRestrictedKey = await issueMcpClient(
      ownerCookie,
      'v04-prefix-restricted',
      ['read', 'write', 'delete'],
      ['main/mcp/*'],
      ['space_main'],
    );
    const prefixForm = new FormData();
    prefixForm.set('file', new Blob([TINY_PNG_BYTES], { type: 'image/png' }), 'prefix-blocked.png');
    const prefixPostAsset = await fetch(`${base}/api/spaces/main/assets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${prefixRestrictedKey.token}` },
      body: prefixForm,
    });
    assert.equal(prefixPostAsset.status, 403, `prefix key POST assets expected 403, got ${prefixPostAsset.status}`);
    await prefixRestrictedKey.denied(
      'create_asset_upload',
      { space: 'main', filename: 'prefix-mcp-blocked.png' },
      'forbidden',
    );
    const prefixDeleteAsset = await fetch(
      `${base}/api/spaces/main/assets/${encodeURIComponent(evilSvgAsset.id)}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${prefixRestrictedKey.token}` },
      },
    );
    assert.equal(prefixDeleteAsset.status, 403, `prefix key DELETE asset expected 403, got ${prefixDeleteAsset.status}`);

    // (c) `propose` key -> 403 on REST POST/PUT /api/admin/doc; image uploads wait for review and stay hidden
    const proposeBoundaryKey = await issueMcpClient(
      ownerCookie,
      'v04-propose-boundary',
      ['read', 'write', 'delete'],
      ['*'],
      ['space_main'],
      'propose',
    );
    const proposeRestPost = await jsonReq('/api/admin/doc', {
      method: 'POST',
      headers: { Authorization: `Bearer ${proposeBoundaryKey.token}` },
      body: { space: 'main', path: 'v04-verify/propose-rest-post.mdx', title: 'Blocked', content: 'No' },
    });
    assert.equal(proposeRestPost.status, 403, `propose key REST POST /api/admin/doc expected 403, got ${proposeRestPost.status}`);

    const indexDoc = await jsonReq('/api/admin/doc?space=main&path=index.mdx', { cookie: ownerCookie });
    assert.equal(indexDoc.status, 200, indexDoc.text);
    const proposeRestPut = await jsonReq('/api/admin/doc', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${proposeBoundaryKey.token}` },
      body: {
        space: 'main',
        path: 'index.mdx',
        content: indexDoc.body.content,
        expectedVersion: indexDoc.body.version,
      },
    });
    assert.equal(proposeRestPut.status, 403, `propose key REST PUT /api/admin/doc expected 403, got ${proposeRestPut.status}`);

    const proposeAssetForm = new FormData();
    proposeAssetForm.set('file', new Blob([TINY_PNG_BYTES], { type: 'image/png' }), 'propose-pending.png');
    const proposePostAsset = await fetch(`${base}/api/spaces/main/assets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${proposeBoundaryKey.token}` },
      body: proposeAssetForm,
    });
    assert.equal(proposePostAsset.status, 201, `propose key POST assets expected 201, got ${proposePostAsset.status}`);
    const proposePendingAsset = (await proposePostAsset.json()).asset;
    assert.equal(proposePendingAsset.pendingReview, true, 'propose key upload should wait for review');
    const anonPendingAsset = await fetch(`${base}/api/spaces/main/assets/${encodeURIComponent(proposePendingAsset.id)}`);
    assert.equal(anonPendingAsset.status, 404, `pending asset should be hidden from visitors, got ${anonPendingAsset.status}`);
    const ownerPendingAsset = await fetch(`${base}/api/spaces/main/assets/${encodeURIComponent(proposePendingAsset.id)}`, {
      headers: { cookie: ownerCookie },
    });
    assert.equal(ownerPendingAsset.status, 200, `reviewer should see the pending asset, got ${ownerPendingAsset.status}`);
    const proposeTicket = await proposeBoundaryKey.ok('create_asset_upload', { space: 'main', filename: 'propose-mcp.png' });
    assert.equal(proposeTicket.pendingReview, true, 'propose key upload ticket should wait for review');

    // (d) Fake upload token -> 404/401
    const fakeTokenRes = await fetch(`${base}/api/assets/upload/nonexistent-fake-token`, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: TINY_PNG_BYTES,
    });
    assert.ok(
      fakeTokenRes.status === 404 || fakeTokenRes.status === 401,
      `fake upload token expected 404/401, got ${fakeTokenRes.status}`,
    );

    // Cleanup evil.svg PNG asset
    const delEvilSvg = await jsonReq(`/api/spaces/main/assets/${encodeURIComponent(evilSvgAsset.id)}`, {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    assert.equal(delEvilSvg.status, 200, delEvilSvg.text);

    // (e) Pandoc strict math ($5/$10, MDX Callout boundary, distinct heading anchor IDs for $O(n)$ vs $O(n^2)$)
    const mathAnchorPath = 'v04-verify/pandoc-math-anchors.mdx';
    const mathAnchorContent = [
      'Costs $5 and $10 in normal pricing prose.',
      '',
      'From $5 <Callout title="x">to $10</Callout> across MDX component boundaries.',
      '',
      '## 复杂度 $O(n)$',
      '',
      'Linear time $O(n)$.',
      '',
      '## 复杂度 $O(n^2)$',
      '',
      'Quadratic time $O(n^2)$.',
      '',
    ].join('\n');

    const mathDocCreate = await jsonReq('/api/admin/doc', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        space: 'main',
        path: mathAnchorPath,
        title: 'Pandoc Math & Heading Anchors',
        content: mathAnchorContent,
      },
    });
    assert.equal(mathDocCreate.status, 201, `expected 201 (never 422) for Pandoc math doc: ${mathDocCreate.text}`);

    const mathPageRes = await fetch(`${base}/docs/main/v04-verify/pandoc-math-anchors`);
    assert.equal(mathPageRes.status, 200, `expected 200 on Pandoc math page, got ${mathPageRes.status}`);
    const mathHtml = await mathPageRes.text();
    assert.ok(mathHtml.includes('$5') && mathHtml.includes('$10'), 'currency prose $5/$10 must render intact');
    assert.ok(mathHtml.includes('katex'), 'math expressions must render with KaTeX');

    const mathOutline = await boss.ok('get_doc_outline', { space: 'main', path: mathAnchorPath });
    assert.equal(mathOutline.outline.length, 2, `expected 2 headings in outline, got ${JSON.stringify(mathOutline.outline)}`);
    const [h1Id, h2Id] = mathOutline.outline.map((h) => h.id);
    assert.ok(h1Id && h2Id && h1Id !== h2Id, `math headings must produce distinct anchor IDs: ${h1Id} vs ${h2Id}`);
    assert.ok(mathHtml.includes(`id="${h1Id}"`), `rendered HTML missing heading anchor id="${h1Id}"`);
    assert.ok(mathHtml.includes(`id="${h2Id}"`), `rendered HTML missing heading anchor id="${h2Id}"`);

    const delMathDoc = await jsonReq('/api/admin/doc', {
      method: 'DELETE',
      cookie: ownerCookie,
      body: { space: 'main', path: mathAnchorPath, expectedVersion: 1 },
    });
    assert.equal(delMathDoc.status, 200, delMathDoc.text);

    // (f) Non-space-member logged-in user accessing `public` space proposals -> 403
    const removeOutsiderFromMain = await jsonReq('/api/admin/spaces/main/members', {
      method: 'DELETE',
      cookie: ownerCookie,
      body: { userId: outsiderUser.id },
    });
    assert.equal(removeOutsiderFromMain.status, 200, removeOutsiderFromMain.text);

    const nonMemberPublicProposals = await jsonReq('/api/admin/proposals?space=main', {
      cookie: outsiderCookie,
    });
    assert.equal(
      nonMemberPublicProposals.status,
      403,
      `non-member GET /api/admin/proposals?space=main expected 403, got ${nonMemberPublicProposals.status}: ${nonMemberPublicProposals.text}`,
    );
  });

  // -------------------------------------------------------------------------
  // 17. v0.5 E2E: OpenAPI + Math $i < n$, Webhooks SSRF/RBAC, MCP Resources/Prompts & atomic batch_write
  // -------------------------------------------------------------------------
  await check('v0.5 OpenAPI safe SSR rendering and inline math $i < n$ render cleanly without fallback', async () => {
    const openapiDocPath = 'v05-verify/openapi-math.mdx';
    const openapiContent = [
      '## 复杂度与接口',
      '',
      '循环边界 $i < n$ 与归并排序 $O(n \\log n)$ 均可安全渲染。',
      '',
      '```openapi',
      'openapi: 3.1.0',
      'info:',
      '  title: Verify Orders API',
      '  version: 0.5.0',
      'paths:',
      '  /api/v05/orders:',
      '    post:',
      '      summary: 创建订单',
      '      requestBody:',
      '        required: true',
      '        content:',
      '          application/json:',
      '            schema:',
      '              type: object',
      '              required: [sku]',
      '              properties:',
      '                sku:',
      '                  type: string',
      '                  description: 商品编码',
      '      responses:',
      '        "200":',
      '          description: 创建成功',
      '          content:',
      '            application/json:',
      '              example:',
      '                ok: true',
      '                orderId: ord_01',
      '```',
      '',
    ].join('\n');

    const created = await jsonReq('/api/admin/doc', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        space: 'main',
        path: openapiDocPath,
        title: 'V05 OpenAPI & Math Verify',
        content: openapiContent,
      },
    });
    assert.equal(created.status, 201, created.text);

    const pageRes = await fetch(`${base}/docs/main/v05-verify/openapi-math`);
    assert.equal(pageRes.status, 200, `expected 200 on OpenAPI page, got ${pageRes.status}`);
    const html = await pageRes.text();
    assert.ok(html.includes('/api/v05/orders'), 'rendered HTML missing OpenAPI endpoint path');
    assert.ok(html.includes('POST'), 'rendered HTML missing OpenAPI method pill');
    assert.ok(html.includes('katex'), 'rendered HTML missing KaTeX output for $i < n$');
    assert.ok(!html.includes('data-openapi-fallback="true"'), 'valid OpenAPI block must not trigger fallback');

    const cleanup = await jsonReq('/api/admin/doc', {
      method: 'DELETE',
      cookie: ownerCookie,
      body: { space: 'main', path: openapiDocPath, expectedVersion: 1 },
    });
    assert.equal(cleanup.status, 200, cleanup.text);
  });

  await check('v0.5 Outbound Webhooks SSRF blocklist (400), private-space 404 isolation, and RBAC (403)', async () => {
    const privCreate = await jsonReq('/api/admin/spaces', {
      method: 'POST',
      cookie: ownerCookie,
      body: { slug: 'v05-priv', name: 'V05 Private Lab', visibility: 'private' },
    });
    assert.equal(privCreate.status, 201, privCreate.text);

    const addEditor = await jsonReq('/api/admin/spaces/v05-priv/members', {
      method: 'POST',
      cookie: ownerCookie,
      body: { userId: memberUser.id, role: 'editor' },
    });
    assert.equal(addEditor.status, 201, addEditor.text);

    // SSRF-blocked URLs must ALL return 400
    const ssrfUrls = [
      'http://example.com/hook',
      'https://127.0.0.1/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.64.0.1/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:0:127.0.0.1]/hook',
      'https://[2001:0:4136:e378:8000:63bf:80ff:fffe]/hook',
      'https://[3fff::1]/hook',
      'https://localhost/hook',
    ];
    for (const badUrl of ssrfUrls) {
      const res = await jsonReq('/api/admin/spaces/main/webhooks', {
        method: 'POST',
        cookie: ownerCookie,
        body: { name: 'SSRF Probe', url: badUrl, events: ['doc.updated'] },
      });
      assert.equal(res.status, 400, `expected 400 for SSRF URL ${badUrl}, got ${res.status}: ${res.text}`);
    }

    // Non-member accessing private space webhooks -> 404 (zero side-channel)
    const nonMemberGet = await jsonReq('/api/admin/spaces/v05-priv/webhooks', {
      cookie: outsiderCookie,
    });
    assert.equal(nonMemberGet.status, 404, `non-member GET private webhooks expected 404, got ${nonMemberGet.status}`);
    const nonMemberPost = await jsonReq('/api/admin/spaces/v05-priv/webhooks', {
      method: 'POST',
      cookie: outsiderCookie,
      body: { name: 'Nope', url: 'https://hooks.example.com/nope', events: ['doc.updated'] },
    });
    assert.equal(nonMemberPost.status, 404, `non-member POST private webhooks expected 404, got ${nonMemberPost.status}`);

    // Space editor & API keys -> 403
    const editorGet = await jsonReq('/api/admin/spaces/v05-priv/webhooks', {
      cookie: memberCookie,
    });
    assert.equal(editorGet.status, 403, `editor GET webhooks expected 403, got ${editorGet.status}`);

    const apiKeyGet = await jsonReq('/api/admin/spaces/main/webhooks', {
      headers: { Authorization: `Bearer ${boss.token}` },
    });
    assert.equal(apiKeyGet.status, 403, `API key GET webhooks expected 403, got ${apiKeyGet.status}`);
    const apiKeyPost = await jsonReq('/api/admin/spaces/main/webhooks', {
      method: 'POST',
      headers: { Authorization: `Bearer ${boss.token}` },
      body: { name: 'Key Hook', url: 'https://hooks.example.com/k', events: ['doc.updated'] },
    });
    assert.equal(apiKeyPost.status, 403, `API key POST webhooks expected 403, got ${apiKeyPost.status}`);
  });

  await check('v0.5 MCP Resources (nextstian://) and Prompts enforce cross-space & prefix isolation', async () => {
    const v05Reader = await issueMcpClient(ownerCookie, 'v05-verify-reader', ['read'], ['content/docs/*']);
    const v05ScopedWriter = await issueMcpClient(ownerCookie, 'v05-verify-scoped-writer', ['read', 'write'], ['content/docs/mcp/*']);

    const v05SecretMarker = `V05_PRIV_RES_${randomBytes(6).toString('hex')}`;
    const seedPrivDoc = await jsonReq('/api/admin/doc', {
      method: 'POST',
      cookie: ownerCookie,
      body: {
        space: 'v05-priv',
        path: 'secret.mdx',
        title: 'V05 Classified Resource',
        content: `## Classified\n\n${v05SecretMarker}\n`,
      },
    });
    assert.equal(seedPrivDoc.status, 201, seedPrivDoc.text);

    // 1. resources/list & resources/read
    const listed = await v05Reader.client.listResources();
    const uris = listed.resources.map((r) => r.uri);
    assert.ok(uris.includes('nextstian://main/index.mdx'), `missing main/index.mdx in ${uris.join(', ')}`);
    assert.ok(!uris.some((u) => u.includes('v05-priv')), 'reader resources/list leaked private space');

    const mainRead = await v05Reader.client.readResource({ uri: 'nextstian://main/index.mdx' });
    const mainText = mainRead.contents.map((c) => ('text' in c ? c.text : '')).join('\n');
    assert.ok(mainText.includes('NextStian'), 'resources/read main/index.mdx missing content');

    // Cross-space private read & out-of-prefix read must reject without leaking content
    let privReadErr = null;
    try {
      await v05Reader.client.readResource({ uri: 'nextstian://v05-priv/secret.mdx' });
    } catch (err) {
      privReadErr = err;
    }
    assert.ok(privReadErr !== null, 'expected error reading private space resource');
    assert.ok(!String(privReadErr).includes(v05SecretMarker), 'private resource error leaked content');

    let prefixReadErr = null;
    try {
      await v05ScopedWriter.client.readResource({ uri: 'nextstian://main/index.mdx' });
    } catch (err) {
      prefixReadErr = err;
    }
    assert.ok(prefixReadErr !== null, 'expected error reading out-of-prefix resource');

    // 2. prompts/list & prompts/get
    const { prompts } = await v05Reader.client.listPrompts();
    const promptNames = prompts.map((p) => p.name);
    for (const expectedName of ['review_document', 'draft_section_patch', 'summarize_space_overview']) {
      assert.ok(promptNames.includes(expectedName), `missing prompt "${expectedName}" in ${promptNames.join(', ')}`);
    }

    const reviewPrompt = await v05Reader.client.getPrompt({
      name: 'review_document',
      arguments: { space: 'main', path: 'mcp/overview.mdx' },
    });
    const promptText = reviewPrompt.messages
      .map((m) => (m.content?.type === 'text' ? m.content.text : ''))
      .join('\n');
    assert.ok(promptText.includes('MCP'), 'review_document prompt missing document content');
    assert.ok(/v\d+/i.test(promptText), 'review_document prompt missing version info');

    let privPromptErr = null;
    try {
      await v05Reader.client.getPrompt({
        name: 'review_document',
        arguments: { space: 'v05-priv', path: 'secret.mdx' },
      });
    } catch (err) {
      privPromptErr = err;
    }
    assert.ok(privPromptErr !== null, 'expected error getting prompt for private space doc');
    assert.ok(!String(privPromptErr).includes(v05SecretMarker), 'private prompt error leaked content');

    // Clean up v05-priv space
    const delPriv = await jsonReq('/api/admin/spaces/v05-priv', {
      method: 'DELETE',
      cookie: ownerCookie,
    });
    assert.equal(delPriv.status, 200, delPriv.text);
  });

  await check('v0.5 batch_write enforces atomic rollback, direct commit, propose batching, and stale proposal reject', async () => {
    // 1. Atomic rollback: op #1 valid, op #2 unsafe MDX -> error & op #1 does NOT exist (404)
    await boss.denied(
      'batch_write',
      {
        space: 'main',
        operations: [
          {
            action: 'create',
            path: 'v05-verify/batch-rollback-probe.mdx',
            title: 'Rollback Probe',
            content: '## Safe\n\nShould be rolled back.',
          },
          {
            action: 'create',
            path: 'v05-verify/batch-bad.mdx',
            title: 'Bad MDX',
            content: 'Unsafe {process.env.SECRET}',
          },
        ],
      },
      'invalid_content',
    );
    await boss.denied(
      'read_doc',
      { space: 'main', path: 'v05-verify/batch-rollback-probe.mdx' },
      'not_found',
    );

    // 2. Direct atomic 2-op commit
    const directBatch = await boss.ok('batch_write', {
      space: 'main',
      operations: [
        {
          action: 'create',
          path: 'v05-verify/batch-ok-1.mdx',
          title: 'Batch OK 1',
          content: '## One\n\nFirst atomic doc.',
        },
        {
          action: 'create',
          path: 'v05-verify/batch-ok-2.mdx',
          title: 'Batch OK 2',
          content: '## Two\n\nSecond atomic doc.',
        },
      ],
    });
    assert.equal(directBatch.mode, 'direct');
    assert.equal(directBatch.count, 2);
    const read1 = await boss.ok('read_doc', { space: 'main', path: 'v05-verify/batch-ok-1.mdx' });
    const read2 = await boss.ok('read_doc', { space: 'main', path: 'v05-verify/batch-ok-2.mdx' });
    assert.ok(read1.content.includes('First atomic doc'));
    assert.ok(read2.content.includes('Second atomic doc'));

    // 3. Propose-mode batch_write + stale proposal reject cleanup (HTTP 200)
    const batchProposeKey = await issueMcpClient(
      ownerCookie,
      'v05-batch-propose',
      ['read', 'write'],
      ['content/docs/*'],
      ['space_main'],
      'propose',
    );
    const proposeBatch = await batchProposeKey.ok('batch_write', {
      space: 'main',
      operations: [
        {
          action: 'create',
          path: 'v05-verify/batch-prop-new.mdx',
          title: 'Proposed New Doc',
          content: '## Proposed\n\nStill pending.',
        },
        {
          action: 'replace',
          path: 'v05-verify/batch-ok-1.mdx',
          content: '---\ntitle: Batch OK 1\n---\n\n## One\n\nProposed v2 update.\n',
          expectedVersion: 1,
        },
      ],
    });
    assert.equal(proposeBatch.mode, 'propose');
    assert.equal(proposeBatch.count, 2);
    assert.equal(proposeBatch.proposalIds.length, 2);

    // Live doc must remain untouched
    await boss.denied('read_doc', { space: 'main', path: 'v05-verify/batch-prop-new.mdx' }, 'not_found');

    // Advance batch-ok-1.mdx to v2 so the 2nd proposal turns stale on approve (409), then reject stale -> 200!
    await boss.ok('replace_doc', {
      space: 'main',
      path: 'v05-verify/batch-ok-1.mdx',
      content: '---\ntitle: Batch OK 1\n---\n\n## One\n\nDirect v2 update.\n',
      expectedVersion: 1,
    });
    const staleProposalId = proposeBatch.proposalIds[1];
    const staleApprove = await jsonReq(`/api/admin/proposals/${encodeURIComponent(staleProposalId)}/approve`, {
      method: 'POST',
      cookie: ownerCookie,
      body: {},
    });
    assert.equal(staleApprove.status, 409, staleApprove.text);
    assert.equal(staleApprove.body.proposal.status, 'stale');

    const staleReject = await jsonReq(`/api/admin/proposals/${encodeURIComponent(staleProposalId)}/reject`, {
      method: 'POST',
      cookie: ownerCookie,
      body: { reviewNote: 'Cleanup stale proposal in verify' },
    });
    assert.equal(staleReject.status, 200, staleReject.text);
    assert.equal(staleReject.body.proposal.status, 'rejected');

    // Clean up v05-verify docs
    await boss.ok('delete_doc', { space: 'main', path: 'v05-verify/batch-ok-1.mdx', expectedVersion: 2 });
    await boss.ok('delete_doc', { space: 'main', path: 'v05-verify/batch-ok-2.mdx', expectedVersion: 1 });
  });

  // -------------------------------------------------------------------------
  // 18. Operational surfaces: health, audit authorization, metrics, outbox
  // -------------------------------------------------------------------------
  let auditViewerCookie = '';
  await check('health probes report live and database-ready without credentials', async () => {
    const live = await jsonReq('/api/health/live');
    assert.equal(live.status, 200, live.text);
    const ready = await jsonReq('/api/health/ready');
    assert.equal(ready.status, 200, ready.text);
    assert.equal(ready.body.status, 'ok');
  });

  await check('audit list and export are limited to space managers', async () => {
    const invite = await jsonReq('/api/admin/invitations', {
      method: 'POST',
      cookie: ownerCookie,
      body: { email: 'audit-viewer@example.com', role: 'member', expiresInDays: 7 },
    });
    assert.equal(invite.status, 200, invite.text);
    const password = `AuditViewer!${randomBytes(8).toString('hex')}`;
    secretStringsToScan.push(invite.body.token, password);
    const accepted = await jsonReq('/api/auth/invite', {
      method: 'POST',
      body: {
        action: 'accept',
        token: invite.body.token,
        email: 'audit-viewer@example.com',
        name: 'Audit Viewer',
        password,
      },
    });
    assert.equal(accepted.status, 201, accepted.text);
    auditViewerCookie = extractCookies(accepted.headers);
    for (const slug of ['ops-member', 'ops-closed']) {
      const created = await jsonReq('/api/admin/spaces', {
        method: 'POST',
        cookie: ownerCookie,
        body: { slug, name: slug },
      });
      assert.ok(created.status < 300, created.text);
    }
    const added = await jsonReq('/api/admin/spaces/ops-member/members', {
      method: 'POST',
      cookie: ownerCookie,
      body: { userId: accepted.body.user.id, role: 'viewer' },
    });
    assert.ok(added.status < 300, added.text);

    for (const suffix of ['audit', 'audit/export']) {
      const route = `/api/admin/spaces/ops-member/${suffix}`;
      assert.equal((await jsonReq(route, { cookie: ownerCookie })).status, 200, route);
      assert.equal((await jsonReq(route)).status, 401, route);
      assert.equal((await jsonReq(route, { cookie: auditViewerCookie })).status, 403, route);
      const closed = await jsonReq(`/api/admin/spaces/ops-closed/${suffix}`, { cookie: auditViewerCookie });
      assert.equal(closed.status, 404, closed.text);
    }
    const bearer = { Authorization: `Bearer ${boss.token}` };
    assert.equal((await jsonReq('/api/admin/spaces/ops-member/audit', { headers: bearer })).status, 401);
    const siteExport = await jsonReq('/api/admin/audit/export', { cookie: auditViewerCookie });
    assert.equal(siteExport.status, 403, siteExport.text);
  });

  await check('metrics need an admin session or the scrape token and expose request timings', async () => {
    assert.equal((await jsonReq('/api/admin/metrics')).status, 401);
    assert.equal((await jsonReq('/api/admin/metrics', { cookie: auditViewerCookie })).status, 403);
    const scraped = await jsonReq('/api/admin/metrics', {
      headers: { Authorization: `Bearer ${metricsToken}` },
    });
    assert.equal(scraped.status, 200, scraped.text);
    assert.match(scraped.text, /nextstian_http_request_duration_seconds_count/);
    assert.match(scraped.text, /nextstian_db_query_duration_seconds_count/);
  });

  await check('a queued webhook survives a server restart and the built-in worker delivers it', async () => {
    const hook = await jsonReq('/api/admin/spaces/main/webhooks', {
      method: 'POST',
      cookie: ownerCookie,
      body: { name: 'Restart check', url: 'https://203.0.114.10/hook', events: ['doc.created'] },
    });
    assert.equal(hook.status, 201, hook.text);
    secretStringsToScan.push(hook.body.signingSecret);

    const created = await jsonReq('/api/v1/pages', {
      method: 'POST',
      cookie: ownerCookie,
      body: { space: 'main', path: 'verify-outbox.mdx', title: 'Outbox', content: 'Queued.' },
    });
    assert.equal(created.status, 201, created.text);
    await waitFor('the first delivery attempt', () => receivedWebhooks.length === 1, 15_000);

    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill('SIGKILL');
    await exited;
    holdWebhooks = false;
    server = startServer();
    await waitForServer();
    await waitFor('redelivery after restart', () => receivedWebhooks.length === 2, 60_000);

    const [first, second] = receivedWebhooks.map((entry) => JSON.parse(entry.body));
    assert.equal(second.id, first.id);
    assert.equal(second.event, 'doc.created');
    assert.equal(second.data.path, 'verify-outbox.mdx');
    const { headers, body } = receivedWebhooks[1];
    const digest = createHmac('sha256', hook.body.signingSecret)
      .update(`${headers['x-nextstian-timestamp']}.${body}`, 'utf8')
      .digest('hex');
    assert.equal(headers['x-nextstian-signature-256'], `sha256=${digest}`);

    assert.equal((await jsonReq('/api/admin/webhooks/outbox', { method: 'POST' })).status, 401);
    const run = await jsonReq('/api/admin/webhooks/outbox', { method: 'POST', cookie: ownerCookie });
    assert.equal(run.status, 200, run.text);
    assert.equal(typeof run.body.claimed, 'number', run.text);
  });

  // -------------------------------------------------------------------------
  // 19. Zero secret or SQL params leakage in captured server stdout/stderr
  // -------------------------------------------------------------------------
  await check('server stdout/stderr contains zero secrets, passwords, tokens, or raw SQL params dumps', async () => {
    for (const secret of secretStringsToScan) {
      assert.ok(!serverLog.includes(secret), 'Detected leaked secret in server logs!');
    }
    assert.ok(!/\bparams:\s*\[/i.test(serverLog), 'Detected raw Drizzle SQL params dump in server logs!');
  });

  console.log(`\nAll ${passed} v0.5 end-to-end checks passed!`);
} catch (error) {
  console.error(`\nFAILED after ${passed} checks:`, error);
  console.error('--- SERVER LOG TAIL ---');
  console.error(serverLog.slice(-4000));
  process.exitCode = 1;
} finally {
  await Promise.allSettled(mcpClients.map((client) => client.close()));
  webhookReceiver.closeAllConnections();
  webhookReceiver.close();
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
