/**
 * Runs the contract scenario against a running server with the packed client, the way an
 * integrator installs it. Needs `npm run build` first unless NEXTSTIAN_BASE_URL is set.
 *
 *   npm run sdk:contract
 *     starts `next start` on a free port, with DATABASE_URL or a temporary PGlite directory
 *   NEXTSTIAN_BASE_URL=... NEXTSTIAN_SETUP_TOKEN=... npm run sdk:contract
 *     uses an already running instance that has no users yet
 *
 * NEXTSTIAN_CONTRACT_WEBHOOK_HOST adds one real webhook delivery. The name must resolve to a
 * public address of this machine, because the server refuses loopback and private targets, and
 * the server needs NEXTSTIAN_WEBHOOK_ALLOW_HTTP=1.
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { runContractScenario } from '../contracts/v1/scenario.mjs';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const telemetryEnabled = process.env.NEXTSTIAN_OTEL_ENABLED === '1';
const webhookHost = process.env.NEXTSTIAN_CONTRACT_WEBHOOK_HOST;

async function startReceiver(host) {
  const requests = [];
  const server = createHttpServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({ headers: request.headers, rawBody: Buffer.concat(chunks) });
      response.writeHead(204).end();
    });
  });
  server.listen(0, host);
  await once(server, 'listening');
  return { url: `http://${host}:${server.address().port}/hooks`, requests, server };
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

const npm = (args, cwd) =>
  execFileSync('npm', args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });

/** Builds, packs and installs the client into an empty project, then type-checks a consumer. */
async function installPackedClient(workDir) {
  const consumer = path.join(workDir, 'consumer');
  const source = path.join(project, 'packages/client');
  const tsc = path.join(path.dirname(require.resolve('typescript/package.json')), 'bin/tsc');
  await rm(path.join(source, 'dist'), { recursive: true, force: true });
  execFileSync(process.execPath, [tsc, '-p', path.join(source, 'tsconfig.json')], { stdio: 'inherit' });
  npm(['pack', '--pack-destination', workDir], source);
  const tarball = (await readdir(workDir)).find((file) => file.endsWith('.tgz'));

  await mkdir(consumer);
  await writeFile(path.join(consumer, 'package.json'), '{ "name": "consumer", "private": true, "type": "module" }\n');
  npm(['install', '--prefer-offline', '--no-audit', '--no-fund', path.join(workDir, tarball)], consumer);

  await writeFile(
    path.join(consumer, 'check.ts'),
    [
      "import { createMcpTools, createRestClient, type McpClientLike } from '@nextstian/client';",
      "export const pages = async () => (await createRestClient({ baseUrl: 'http://127.0.0.1' }).listPages()).pages;",
      "export const read = async (client: McpClientLike) =>",
      "  (await createMcpTools(client).call('read_doc', { path: 'a.mdx' })).content;",
      '',
    ].join('\n'),
  );
  await writeFile(
    path.join(consumer, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'nodenext',
        lib: ['ES2022', 'DOM'],
        types: [],
        strict: true,
        noEmit: true,
      },
      files: ['check.ts'],
    }),
  );
  execFileSync(process.execPath, [tsc, '-p', path.join(consumer, 'tsconfig.json')], { stdio: 'inherit' });

  // Import by package name, so the published `exports` map is what resolves.
  await writeFile(path.join(consumer, 'entry.mjs'), "export * from '@nextstian/client';\n");
  return import(pathToFileURL(path.join(consumer, 'entry.mjs')).href);
}

async function startServer(workDir) {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const setupToken = `contract-setup-${randomBytes(18).toString('hex')}`;
  // process.env is inherited on purpose: DATABASE_URL and the OTEL settings come from CI.
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    NEXTSTIAN_DATA_DIR: path.join(workDir, 'data'),
    NEXTSTIAN_SKIP_STARTER_SEED: '1',
    BETTER_AUTH_SECRET: `contract-secret-${randomBytes(24).toString('hex')}`,
    BETTER_AUTH_URL: baseUrl,
    NEXTSTIAN_SETUP_TOKEN: setupToken,
  };
  delete env.NEXTSTIAN_PGLITE_DATA_DIR;
  delete env.NEXTSTIAN_ASSETS_DIR;
  delete env.NEXTSTIAN_S3_BUCKET;
  delete env.NEXTSTIAN_TRUST_PROXY;

  const nextBin = require.resolve('next/dist/bin/next');
  const child = spawn(process.execPath, [nextBin, 'start', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: project,
    env,
  });
  const server = { baseUrl, setupToken, child, log: '' };
  child.stdout.on('data', (chunk) => (server.log += chunk));
  child.stderr.on('data', (chunk) => (server.log += chunk));
  return server;
}

async function waitUntilReady(baseUrl, server) {
  for (let attempt = 0; ; attempt += 1) {
    if (await fetch(`${baseUrl}/api/auth/setup`).then((response) => response.ok, () => false)) return;
    if (attempt >= 150 || (server && server.child.exitCode !== null)) {
      throw new Error(`The server at ${baseUrl} did not become ready`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const workDir = await mkdtemp(path.join(os.tmpdir(), 'nextstian-sdk-contract-'));
let server;
let receiver;
try {
  const sdk = await installPackedClient(workDir);

  let baseUrl = process.env.NEXTSTIAN_BASE_URL?.replace(/\/+$/, '');
  let setupToken = process.env.NEXTSTIAN_SETUP_TOKEN;
  if (baseUrl) {
    if (!setupToken) throw new Error('Set NEXTSTIAN_SETUP_TOKEN together with NEXTSTIAN_BASE_URL');
  } else {
    server = await startServer(workDir);
    ({ baseUrl, setupToken } = server);
  }
  await waitUntilReady(baseUrl, server);
  if (webhookHost) receiver = await startReceiver(webhookHost);

  const covered = await runContractScenario({
    sdk,
    fetch,
    baseUrl,
    setupToken,
    receiver,
    connectMcp: async (token) => {
      const client = new Client({ name: 'sdk-contract', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${baseUrl}/api/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      return client;
    },
  });
  console.log(
    `Contract v1 holds: ${covered.operations.size} REST operations, ${covered.tools.size} MCP tools, packed client.`,
  );
  if (receiver) console.log('A real webhook delivery verified with the packed client.');
  // Leave the exporter time to send its buffers before the server is stopped.
  if (telemetryEnabled) await new Promise((resolve) => setTimeout(resolve, 3000));
} catch (error) {
  console.error(error);
  if (server) console.error(`--- server log ---\n${server.log.slice(-4000)}`);
  process.exitCode = 1;
} finally {
  receiver?.server.close();
  if (server && server.child.exitCode === null) {
    const exited = new Promise((resolve) => server.child.once('exit', resolve));
    server.child.kill();
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 4000))]);
    if (server.child.exitCode === null) server.child.kill('SIGKILL');
  }
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
}
