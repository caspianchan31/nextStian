// Concurrent page reads against a production server with a 256 MB heap. It only ever talks to the
// server it starts itself on 127.0.0.1. Needs a built app and an empty database; see
// .github/workflows/render-memory.yml.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { get } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const appDir = path.resolve(process.env.APP_DIR ?? '.');
const nextBin = createRequire(path.join(appDir, 'package.json')).resolve('next/dist/bin/next');
const port = Number(process.env.PORT_UNDER_TEST ?? 3642);
const base = `http://127.0.0.1:${port}`;
const heapMB = 256;
const maxPageBytes = 6 * 1024 * 1024;
const levels = (process.env.LEVELS ?? '1,8').split(',').map(Number);
const modes = (process.env.MODES ?? 'anon,auth').split(',');
const reportOnly = process.env.REPORT_ONLY === '1';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const range = (count) => Array.from({ length: count }, (_, index) => index);

/** A big but ordinary reference: 6 blocks of 32 operations, each with a long list of query parameters. */
function largeReference() {
  const item = {
    parameters: range(60).map((index) => ({ name: `filter_${index}`, in: 'query', schema: { type: 'string' } })),
    ...Object.fromEntries(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'].map((method) => [method, {}])),
  };
  const spec = JSON.stringify({
    openapi: '3.1.0',
    info: { title: 'Large reference' },
    servers: [{ url: 'https://api.example.com' }, { url: 'https://staging.example.com' }],
    paths: Object.fromEntries(range(4).map((index) => [`/resources-${index}`, item])),
  });
  const block = `<OpenAPI defaultExpanded="true">\n\n\`\`\`openapi\n${spec}\n\`\`\`\n\n</OpenAPI>`;
  return { label: 'large-reference', content: range(6).map(() => block).join('\n\n'), operations: 6 * 4 * 8 };
}

/** Content size for the near-limit cases: the 256 KiB document limit, less room for frontmatter. */
const nearLimitBytes = 255 * 1024;

/** Repeats `section(index)` until the next one would pass the document limit. */
function fillDocument(section) {
  const parts = [];
  let bytes = 0;
  for (let index = 0; ; index += 1) {
    const part = section(index);
    bytes += Buffer.byteLength(part) + 2;
    if (bytes > nearLimitBytes) return parts.join('\n\n');
    parts.push(part);
  }
}

/** The same shape as the large reference, spread over the 10 blocks a document may hold. */
function nearLimitReference() {
  const item = {
    parameters: range(100).map((index) => ({ name: `filter_${index}`, in: 'query', schema: { type: 'string' } })),
    ...Object.fromEntries(['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'].map((method) => [method, {}])),
  };
  const spec = JSON.stringify({
    openapi: '3.1.0',
    info: { title: 'Near-limit reference' },
    paths: Object.fromEntries(range(4).map((index) => [`/resources-${index}`, item])),
  });
  const block = `<OpenAPI defaultExpanded="true">\n\n\`\`\`openapi\n${spec}\n\`\`\`\n\n</OpenAPI>`;
  return { label: 'near-limit-openapi', content: range(10).map(() => block).join('\n\n') };
}

/** A long technical note: prose with 250 ordinary formulas, half inline and half display. */
function nearLimitMath() {
  const prose = 'The estimator is averaged over the window before it is compared with the baseline value. '.repeat(21);
  const content = range(125)
    .map((index) =>
      [
        `## Estimator ${index}`,
        `${prose}For window $w_{${index}} = \\frac{n}{k}$ the bound is shown below.`,
        `$$\n\\hat{\\mu}_{${index}} = \\frac{1}{n} \\sum_{i=1}^{n} x_i, \\qquad \\sigma^2 = \\frac{1}{n - 1} \\sum_{i=1}^{n} (x_i - \\hat{\\mu})^2\n$$`,
      ].join('\n\n'),
    )
    .join('\n\n');
  return { label: 'near-limit-math', content };
}

/** Headings, prose, lists, tables and highlighted code. */
function nearLimitMarkdown() {
  const content = fillDocument((index) =>
    [
      `## Section ${index}`,
      `A paragraph with **bold**, *emphasis*, \`inline code\` and a [link](https://example.com/${index}). `.repeat(8),
      range(6).map((item) => `- item ${item} with \`value_${item}\``).join('\n'),
      `| name | type | note |\n| --- | --- | --- |\n${range(6).map((row) => `| field_${row} | string | row ${row} |`).join('\n')}`,
      `\`\`\`ts\nexport function handler${index}(input: string): number {\n  return input.length + ${index};\n}\n\`\`\``,
    ].join('\n\n'),
  );
  return { label: 'near-limit-markdown', content };
}

const extra = process.env.RENDER_MEMORY_FIXTURES
  ? (await import(pathToFileURL(path.resolve(process.env.RENDER_MEMORY_FIXTURES)).href)).default
  : [];
const [shard, shards] = (process.env.SHARD ?? '1/1').split('/').map(Number);
const cases = [largeReference(), nearLimitReference(), nearLimitMath(), nearLimitMarkdown(), ...extra].filter(
  (_, index) => index % shards === shard - 1,
);

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'render-memory-'));
const setupToken = `check-setup-${randomBytes(24).toString('hex')}`;
const password = `Check!${randomBytes(16).toString('hex')}`;
const authSecret = randomBytes(32).toString('hex');
let server = null;
let log = '';
let cookie = '';

const alive = () => server !== null && server.exitCode === null && server.signalCode === null;

async function startServer() {
  log = '';
  server = spawn(
    process.execPath,
    [`--max-old-space-size=${heapMB}`, '--trace-gc', nextBin, 'start', '--hostname', '127.0.0.1', '--port', String(port)],
    {
      cwd: appDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        NODE_OPTIONS: `--max-old-space-size=${heapMB}`,
        NEXT_TELEMETRY_DISABLED: '1',
        NEXTSTIAN_DATA_DIR: dataDir,
        BETTER_AUTH_SECRET: authSecret,
        BETTER_AUTH_URL: base,
        NEXTSTIAN_SETUP_TOKEN: setupToken,
      },
    },
  );
  const collect = (chunk) => {
    log += chunk;
  };
  server.stdout.on('data', collect);
  server.stderr.on('data', collect);
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const ready = await fetch(`${base}/api/auth/setup`, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false);
    if (ready) return;
    if (!alive()) break;
    await sleep(100);
  }
  throw new Error(`server did not become ready: ${log.slice(-1500)}`);
}

async function stopServer() {
  if (!alive()) return;
  const closed = new Promise((resolve) => server.once('exit', resolve));
  server.kill('SIGKILL');
  await closed;
}

/** `node:http` rather than `fetch`, whose built-in 300 s header timeout is shorter than a queued read. */
function readPage(urlPath, auth) {
  const started = performance.now();
  return new Promise((resolve) => {
    const done = (status, bytes = 0) => resolve({ status, bytes, ms: Math.round(performance.now() - started) });
    const fail = (error) => done(error.code ?? error.name);
    get(base + urlPath, { headers: auth ? { Cookie: cookie } : {}, signal: AbortSignal.timeout(1_800_000) }, (response) => {
      let bytes = 0;
      response.on('data', (chunk) => {
        bytes += chunk.length;
      });
      response.on('end', () => done(response.statusCode, bytes));
      response.on('error', fail);
    }).on('error', fail);
  });
}

const heapPeakMB = () =>
  Math.round(Math.max(0, ...[...log.matchAll(/(?:Scavenge|Mark-Compact)[^\n]*? (\d+\.\d) \(\d+\.\d\) -> /g)].map((m) => Number(m[1]))));

function rssPeakMB() {
  try {
    return Math.round(Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${server.pid}/status`, 'utf8'))[1]) / 1024);
  } catch {
    return null;
  }
}

/** Loads the page in headless Chrome and waits for the browser to finish what the server left out. */
async function browserCheck(urlPath, operations) {
  const profile = mkdtempSync(path.join(os.tmpdir(), 'render-memory-chrome-'));
  const debugPort = port + 1;
  const chrome = spawn(
    process.env.CHROME_BIN ?? 'google-chrome',
    ['--headless=new', '--no-sandbox', '--disable-gpu', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`, 'about:blank'],
    { stdio: 'ignore' },
  );
  try {
    let target;
    for (let attempt = 0; attempt < 300 && !target; attempt += 1) {
      await sleep(100);
      const targets = await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((r) => r.json(), () => []);
      target = targets.find((item) => item.type === 'page');
    }
    if (!target) throw new Error('Chrome did not start');
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    const pending = new Map();
    const errors = [];
    let id = 0;
    socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.id) pending.get(message.id)?.(message.result);
      if (message.method === 'Runtime.exceptionThrown') {
        errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
      }
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        errors.push(message.params.args.map((arg) => arg.description ?? arg.value).join(' '));
      }
    };
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        id += 1;
        pending.set(id, resolve);
        socket.send(JSON.stringify({ id, method, params }));
      });
    const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true })).result?.value;
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Page.navigate', { url: base + urlPath });

    let state = [0, -1];
    for (let attempt = 0; attempt < 600; attempt += 1) {
      await sleep(500);
      state = (await evaluate(
        `[document.querySelectorAll('[data-openapi-operation]').length, document.querySelectorAll('[data-openapi-deferred]').length]`,
      )) ?? state;
      if (state[0] === operations && state[1] === 0) break;
    }
    await evaluate(`(() => {
      const select = document.querySelector('select[aria-label="Base Server URL"]');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, '1');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(3000);
    const switched = await evaluate(`document.querySelector('[data-copy-curl]').title.includes('staging.example.com')`);
    socket.close();
    return { operations: state[0], expected: operations, deferredLeft: state[1], serverSwitch: switched === true, errors: errors.slice(0, 3) };
  } finally {
    const closed = new Promise((resolve) => chrome.once('exit', resolve));
    chrome.kill('SIGKILL');
    await closed;
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch {
      // Chrome's child processes may still be writing; the runner is thrown away anyway.
    }
  }
}

const rows = [];
const failures = [];
try {
  await startServer();
  const setup = await fetch(`${base}/api/auth/setup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ setupToken, email: `check-${Date.now()}@example.com`, name: 'Owner', password }),
  });
  if (!setup.ok) throw new Error(`setup failed with ${setup.status}; use an empty database`);
  cookie = setup.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');

  for (const [index, item] of cases.entries()) {
    const docPath = `render-check/${shard}-${index}`;
    if (!alive()) await startServer();
    const created = await fetch(`${base}/api/admin/doc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: base },
      body: JSON.stringify({ space: 'main', path: docPath, title: item.label, content: item.content }),
      signal: AbortSignal.timeout(900_000),
    });
    await created.arrayBuffer();
    if (created.status !== 201) {
      failures.push(`${item.label}: write returned ${created.status}`);
      continue;
    }
    for (const mode of modes) {
      for (const level of levels) {
        await stopServer();
        await startServer();
        const results = await Promise.all(range(level).map(() => readPage(`/docs/main/${docPath}`, mode === 'auth')));
        await sleep(1000);
        const died = !alive();
        const row = {
          case: item.label,
          mode,
          concurrency: level,
          alive: !died,
          statuses: [...new Set(results.map((r) => r.status))].join(' '),
          pageMB: +(Math.max(...results.map((r) => r.bytes)) / 1048576).toFixed(2),
          slowestS: +(Math.max(...results.map((r) => r.ms)) / 1000).toFixed(1),
          heapPeakMB: heapPeakMB(),
          rssPeakMB: died ? null : rssPeakMB(),
          oom: /heap out of memory|Reached heap limit|Allocation failed - /i.test(log),
        };
        rows.push(row);
        console.log(JSON.stringify(row));
        if (died) failures.push(`${item.label} ${mode} x${level}: server exited`);
        else if (row.statuses !== '200') failures.push(`${item.label} ${mode} x${level}: statuses ${row.statuses}`);
        else if (row.pageMB * 1048576 > maxPageBytes) failures.push(`${item.label} ${mode} x${level}: page is ${row.pageMB} MB`);
      }
    }
    if (item.operations && !reportOnly) {
      await stopServer();
      await startServer();
      const result = await browserCheck(`/docs/main/${docPath}`, item.operations);
      console.log(JSON.stringify({ case: item.label, browser: result }));
      if (result.operations !== result.expected || result.deferredLeft !== 0 || !result.serverSwitch || result.errors.length) {
        failures.push(`${item.label}: browser check ${JSON.stringify(result)}`);
      }
    }
  }
} finally {
  await stopServer();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
}

if (process.env.GITHUB_STEP_SUMMARY && rows.length) {
  const columns = Object.keys(rows[0]);
  const table = [columns, columns.map(() => '---'), ...rows.map((row) => columns.map((column) => String(row[column])))];
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table.map((cells) => `| ${cells.join(' | ')} |`).join('\n')}\n`);
}
if (failures.length) console.log(`${reportOnly ? 'Observed' : 'FAILED'}:\n${failures.join('\n')}`);
process.exit(failures.length && !reportOnly ? 1 : 0);
