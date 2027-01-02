import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Webhook } from 'standardwebhooks';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as issueKeyRoute } from '@/app/api/admin/keys/route';
import { PUT as uploadRoute } from '@/app/api/assets/upload/[token]/route';
import { POST as setupRoute } from '@/app/api/auth/setup/route';
import { DELETE as mcpDelete, GET as mcpGet, POST as mcpPost } from '@/app/api/mcp/route';
import { GET as searchRoute } from '@/app/api/search/route';
import { GET as metaRoute } from '@/app/api/v1/meta/route';
import { POST as runActionRoute } from '@/app/api/v1/pages/[id]/actions/[actionId]/route';
import { GET as listActionsRoute } from '@/app/api/v1/pages/[id]/actions/route';
import { DELETE as deletePageRoute, GET as getPageRoute, PUT as putPageRoute } from '@/app/api/v1/pages/[id]/route';
import { GET as listPagesRoute, POST as createPageRoute } from '@/app/api/v1/pages/route';
import { runContractScenario } from '@/contracts/v1/scenario.mjs';
import { documents, validate } from '@/contracts/v1/validate.mjs';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { WEBHOOK_EVENTS } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema } from '@/lib/db';
import { clearSearchCacheForTests } from '@/lib/docs/source';
import { setExtensionsForTests } from '@/lib/extensions/registry';
import {
  deliverWebhook,
  processWebhookOutbox,
  setWebhookTestTransportForTests,
  type WebhookTransportRequest,
} from '@/lib/webhooks/dispatcher';
import * as sdk from '@/packages/client/src/index';
import { findDrift } from '@/scripts/sdk-generate';

const BASE = 'http://127.0.0.1:3000';
const SETUP_TOKEN = 'sdk-contract-setup-token-20261230';
const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'NEXTSTIAN_SETUP_TOKEN',
  'NEXTSTIAN_SKIP_STARTER_SEED',
  'NEXTSTIAN_ASSETS_DIR',
] as const;
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));

type Handler = (request: Request, context: any) => Response | Promise<Response>;

const ROUTES: Array<[RegExp, Record<string, Handler>]> = [
  [/^\/api\/auth\/setup$/, { POST: setupRoute }],
  [/^\/api\/admin\/keys$/, { POST: issueKeyRoute }],
  [/^\/api\/v1\/meta$/, { GET: metaRoute }],
  [/^\/api\/v1\/pages$/, { GET: listPagesRoute, POST: createPageRoute }],
  [/^\/api\/v1\/pages\/(?<id>[^/]+)\/actions\/(?<actionId>[^/]+)$/, { POST: runActionRoute }],
  [/^\/api\/v1\/pages\/(?<id>[^/]+)\/actions$/, { GET: listActionsRoute }],
  [/^\/api\/v1\/pages\/(?<id>[^/]+)$/, { GET: getPageRoute, PUT: putPageRoute, DELETE: deletePageRoute }],
  [/^\/api\/search$/, { GET: searchRoute }],
  [/^\/api\/mcp$/, { GET: mcpGet, POST: mcpPost, DELETE: mcpDelete }],
  [/^\/api\/assets\/upload\/(?<token>[^/]+)$/, { PUT: uploadRoute }],
];

/** A `fetch` that calls the route handlers in process. */
async function dispatch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  request.headers.set('host', url.host);
  for (const [pattern, handlers] of ROUTES) {
    const match = pattern.exec(url.pathname);
    if (!match) continue;
    const handler = handlers[request.method];
    if (!handler) return new Response(null, { status: 405 });
    return handler(request, { params: Promise.resolve({ ...match.groups }) });
  }
  return new Response(null, { status: 404 });
}

async function connectMcp(token: string) {
  const client = new Client({ name: 'sdk-contract', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), {
      fetch: dispatch,
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

let assetsDir = '';

beforeEach(async () => {
  assetsDir = await mkdtemp(path.join(os.tmpdir(), 'nextstian-sdk-assets-'));
  delete process.env.BETTER_AUTH_URL;
  process.env.BETTER_AUTH_SECRET = 'sdk-contract-secret-nextstian-v15-20261230';
  process.env.NEXTSTIAN_SETUP_TOKEN = SETUP_TOKEN;
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  process.env.NEXTSTIAN_ASSETS_DIR = assetsDir;
  resetAuthCache();
  resetRateLimitsForTests();
  clearSearchCacheForTests();
  await resetDbForTests({ dataDir: 'memory://' });
});

afterEach(async () => {
  vi.restoreAllMocks();
  setExtensionsForTests(null);
  setWebhookTestTransportForTests(null);
  await rm(assetsDir, { recursive: true, force: true });
});

afterAll(async () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await closeDb();
});

describe('contract v1', () => {
  it('keeps the generated client types in step with the contracts', async () => {
    expect(await findDrift(), 'run "npm run sdk:generate"').toEqual([]);
  });

  it('reports fields the contract does not name as drift, also below allOf and anyOf', () => {
    const actor = { type: 'user', id: 'u1', name: 'Ada' };
    const written = { path: 'a.mdx', url: '/docs/a', version: 1, docId: 'd1' };
    const page = {
      ...written,
      title: 'A',
      updatedAt: '2026-12-30T00:00:00.000Z',
      lastActor: actor,
      lastAction: 'create',
      spaceSlug: 'main',
      content: 'text',
    };
    const read = { $ref: 'rest.json#/components/schemas/DocContent' };
    const check = (value: unknown) => validate(read, value, 'mcp-results.json');

    expect(check(page)).toEqual([]);
    expect(check({ ...page, extra: 1 })).toEqual(['$: "extra" is not in the contract']);
    expect(check({ ...page, lastActor: { ...actor, extra: 1 } })).toEqual([
      '$.lastActor: "extra" is not in the contract',
    ]);
    expect(check({ ...page, version: '1' })).toContain('$.version: must be integer');

    const create = documents['mcp-results.json'].tools.create_doc;
    const created = { ...written, title: 'A', generatedPath: true };
    expect(validate(create, created, 'mcp-results.json')).toEqual([]);
    expect(validate(create, { ...created, extra: 1 }, 'mcp-results.json')).not.toEqual([]);

    const error = { $ref: '#/components/schemas/ErrorBody' };
    const conflict = { error: 'version_conflict', message: 'stale', currentVersion: 2 };
    expect(validate(error, conflict, 'rest.json')).toEqual([]);
  });

  it('matches every REST operation and MCP tool through the typed client', async () => {
    setExtensionsForTests({
      pageActions: [
        {
          id: 'contract-echo',
          label: 'Echo',
          requires: 'read',
          run: async ({ page }) => ({ message: page.title, url: 'https://example.com/echo' }),
        },
      ],
    });
    const covered = await runContractScenario({
      sdk,
      fetch: dispatch,
      baseUrl: BASE,
      setupToken: SETUP_TOKEN,
      connectMcp,
    });
    expect(covered.operations).toContain('runPageAction');
    expect(covered.tools.size).toBe(21);
  }, 120_000);
});

describe('typed client', () => {
  it('does not follow redirects', async () => {
    let redirect: RequestInit['redirect'];
    const api = sdk.createRestClient({
      baseUrl: BASE,
      token: 'sk_doc_example',
      fetch: async (_input, init) => {
        redirect = init?.redirect;
        return new Response(null, { status: 302, headers: { Location: 'https://example.com/' } });
      },
    });
    await expect(api.listPages()).rejects.toMatchObject({ status: 302, code: 'redirect_not_followed' });
    expect(redirect).toBe('manual');
    expect(() => api.getPage('..')).toThrow(TypeError);
  });

  it('reports tool errors that are not JSON', async () => {
    const tools = sdk.createMcpTools({
      callTool: async () => ({ isError: true, content: [{ type: 'text', text: 'Input validation error' }] }),
    });
    await expect(tools.call('read_doc', { path: 'a.mdx' })).rejects.toMatchObject({
      tool: 'read_doc',
      code: 'tool_error',
      message: 'Input validation error',
    });
  });
});

describe('webhook receiver helper', () => {
  const secret = 'sdk-contract-webhook-secret';

  it('lists the same events as the server', () => {
    expect(documents['webhook.json'].$defs.WebhookEventName.enum).toEqual([...WEBHOOK_EVENTS, 'webhook.ping']);
  });

  /** Delivers one event that fails, then retries it, and returns both requests. */
  async function deliverTwice(signingSecret: string): Promise<[WebhookTransportRequest, WebhookTransportRequest]> {
    const sent: WebhookTransportRequest[] = [];
    let status = 503;
    setWebhookTestTransportForTests(async (request) => {
      sent.push(request);
      return { statusCode: status, ok: status < 300, error: status < 300 ? null : 'temporary failure' };
    });
    const db = await resetDbForTests({ dataDir: 'memory://' });
    await db.insert(schema.webhooks).values({
      id: 'wh_sdk',
      spaceId: DEFAULT_SPACE_ID,
      name: 'SDK',
      url: 'https://example.com/hooks',
      secret: signingSecret,
      events: ['doc.updated'],
    });

    await deliverWebhook({
      webhookId: 'wh_sdk',
      spaceId: DEFAULT_SPACE_ID,
      spaceSlug: 'main',
      url: 'https://example.com/hooks',
      secret: signingSecret,
      event: 'doc.updated',
      actor: { type: 'system', id: null, name: 'system' },
      data: { title: 'Signed', content: 'must not be sent' },
    });
    status = 204;
    await processWebhookOutbox({ now: new Date(Date.now() + 60_000) });
    expect(sent).toHaveLength(2);
    return sent as [WebhookTransportRequest, WebhookTransportRequest];
  }

  it('signs real deliveries for the standardwebhooks library and keeps the X-NextStian signature', async () => {
    const generated = `whsec_${'0123456789abcdef'.repeat(4)}`;
    const undecodable = 'whsec_abcdefghijklmnopqrstuvwxyz==';
    expect(() => new Webhook(undecodable)).toThrow();
    const cases = [
      { signingSecret: secret, librarySecret: `whsec_${Buffer.from(secret).toString('base64')}` },
      { signingSecret: generated, librarySecret: generated },
      { signingSecret: undecodable, librarySecret: `whsec_${Buffer.from(undecodable).toString('base64')}` },
    ];
    for (const { signingSecret, librarySecret } of cases) {
      const [first, retry] = await deliverTwice(signingSecret);
      for (const request of [first, retry]) {
        const headers = request.headers as Record<string, string>;
        const envelope = new Webhook(librarySecret).verify(request.body, headers) as sdk.WebhookEnvelope;
        expect(headers['webhook-id']).toBe(envelope.id);
        expect(headers['webhook-timestamp']).toBe(headers['X-NextStian-Timestamp']);

        const legacy = `sha256=${createHmac('sha256', signingSecret)
          .update(`${headers['X-NextStian-Timestamp']}.${request.body}`)
          .digest('hex')}`;
        expect(headers['X-NextStian-Signature']).toBe(legacy);
        expect(headers['X-NextStian-Signature-256']).toBe(legacy);
        expect(headers['X-NextStian-Event']).toBe('doc.updated');

        const accepted = await sdk.verifyWebhook({
          secret: signingSecret,
          headers: request.headers,
          rawBody: request.body,
          store: sdk.createMemoryReplayStore(),
        });
        expect(accepted.envelope).toEqual(envelope);
      }
      expect(retry.headers['webhook-id']).toBe(first.headers['webhook-id']);
    }
  });

  it('accepts real deliveries once and rejects stale or altered ones', async () => {
    const [first, retry] = await deliverTwice(secret);

    const store = sdk.createMemoryReplayStore();
    const verify = (request: WebhookTransportRequest, overrides: Partial<sdk.VerifyWebhookInput> = {}) =>
      sdk.verifyWebhook({ secret, headers: request.headers, rawBody: request.body, store, ...overrides });

    const accepted = await verify(first);
    expect(accepted.status).toBe('new');
    expect(validate({ $ref: '#/$defs/WebhookEnvelope' }, accepted.envelope, 'webhook.json')).toEqual([]);
    expect(accepted.envelope.data).toEqual({ title: 'Signed' });

    const concurrent = await verify(retry);
    expect(concurrent.status).toBe('in_progress');
    await concurrent.complete();
    await concurrent.release();
    expect((await verify(retry)).status).toBe('in_progress');

    await accepted.release();
    const retried = await verify(retry, { headers: new Headers(retry.headers) });
    expect(retried.status).toBe('new');
    expect(retried.envelope.id).toBe(accepted.envelope.id);
    expect(retried.envelope.occurredAt).toBe(accepted.envelope.occurredAt);
    expect(retried.envelope.deliveryId).not.toBe(accepted.envelope.deliveryId);
    await retried.complete();

    const replay = await verify(first, { rawBody: new TextEncoder().encode(first.body) });
    expect(replay.status).toBe('processed');
    await replay.release();
    expect((await verify(first)).status).toBe('processed');

    await expect(verify(first, { rawBody: first.body.replace('Signed', 'Forged') })).rejects.toMatchObject({
      code: 'invalid_signature',
    });
    await expect(verify(first, { secret: `${secret}-wrong` })).rejects.toMatchObject({ code: 'invalid_signature' });
    for (const [name, value] of [
      ['webhook-id', 'msg_forged'],
      ['webhook-timestamp', String(Number(first.headers['webhook-timestamp']) + 1)],
    ] as const) {
      await expect(verify(first, { headers: { ...first.headers, [name]: value } })).rejects.toMatchObject({
        code: 'invalid_signature',
      });
    }
    await expect(verify(first, { headers: {} })).rejects.toMatchObject({ code: 'missing_header' });

    const later = Date.now() + 10 * 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    await expect(verify(first)).rejects.toMatchObject({ code: 'stale_timestamp' });
  });

  it('frees an unfinished message after its lease and a processed one after the retention period', () => {
    let time = 1_000_000;
    const store = sdk.createMemoryReplayStore(() => time);
    expect(store.claim('msg_a', 60)).toBe('new');
    expect(store.claim('msg_a', 60)).toBe('in_progress');
    time += 61_000;
    expect(store.claim('msg_a', 60)).toBe('new');
    store.complete('msg_a', 3600);
    time += 61_000;
    expect(store.claim('msg_a', 60)).toBe('processed');
    time += 3_600_000;
    expect(store.claim('msg_a', 60)).toBe('new');
  });
});
