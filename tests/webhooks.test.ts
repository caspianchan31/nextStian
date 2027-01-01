import { createHmac } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as createInvitationRoute } from '@/app/api/admin/invitations/route';
import { POST as issueKeyRoute } from '@/app/api/admin/keys/route';
import { POST as addSpaceMemberRoute } from '@/app/api/admin/spaces/[slug]/members/route';
import { DELETE as deleteSpaceRoute } from '@/app/api/admin/spaces/[slug]/route';
import {
  DELETE as deleteWebhookRoute,
  PATCH as patchWebhookRoute,
} from '@/app/api/admin/spaces/[slug]/webhooks/[id]/route';
import { POST as testWebhookRoute } from '@/app/api/admin/spaces/[slug]/webhooks/[id]/test/route';
import {
  GET as listWebhooksRoute,
  POST as createWebhookRoute,
} from '@/app/api/admin/spaces/[slug]/webhooks/route';
import { POST as createSpaceRoute } from '@/app/api/admin/spaces/route';
import { POST as postInviteRoute } from '@/app/api/auth/invite/route';
import { POST as postSetupRoute } from '@/app/api/auth/setup/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { issueKey, verifyToken } from '@/lib/auth/keys';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { createUserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, getDb, resetDbForTests, schema } from '@/lib/db';
import * as docsService from '@/lib/docs/service';
import { approveProposal, rejectProposal } from '@/lib/proposals/service';
import {
  deliverWebhook,
  emitSpaceWebhookEvent,
  flushPendingWebhooksForTests,
  setWebhookTestTransportForTests,
  signWebhookPayload,
  verifyWebhookSignature,
  WEBHOOK_MAX_DELIVERIES_PER_SPACE,
  WEBHOOK_MAX_RESPONSE_BYTES,
  WEBHOOK_REDIRECT_ERROR,
} from '@/lib/webhooks/dispatcher';
import {
  assertSafeWebhookUrl,
  isBlockedIpAddress,
  setWebhookDnsLookupForTests,
} from '@/lib/webhooks/ssrf';

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'NEXTSTIAN_SETUP_TOKEN',
  'NEXTSTIAN_ALLOWED_HOSTS',
  'NEXTSTIAN_SKIP_STARTER_SEED',
  'NEXTSTIAN_WEBHOOK_ALLOW_HTTP',
] as const;

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

function extractCookieHeader(response: Response): string {
  const maybeGetSetCookie = (
    response.headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie;
  const setCookies =
    typeof maybeGetSetCookie === 'function'
      ? maybeGetSetCookie.call(response.headers)
      : response.headers.get('set-cookie')
        ? [response.headers.get('set-cookie')!]
        : [];
  return setCookies.map((item) => item.split(';')[0]).join('; ');
}

function makeRequest(
  urlPath: string,
  options: {
    method?: string;
    body?: unknown;
    cookie?: string;
    bearer?: string;
    headers?: Record<string, string>;
    origin?: string;
  } = {},
): Request {
  const origin = options.origin ?? 'http://127.0.0.1:3000';
  const url = `${origin}${urlPath}`;
  const headers = new Headers({
    host: new URL(origin).host,
    ...(options.headers ?? {}),
  });
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.bearer) headers.set('authorization', `Bearer ${options.bearer}`);
  if (options.body !== undefined) {
    headers.set('content-type', 'application/json');
  }
  return new Request(url, {
    method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

function slugContext(slug: string) {
  return { params: Promise.resolve({ slug }) };
}

function webhookIdContext(slug: string, id: string) {
  return { params: Promise.resolve({ slug, id }) };
}

async function setupOwner() {
  process.env.NEXTSTIAN_SETUP_TOKEN = 'webhooks-test-setup-token-24-chars-ok';
  const res = await postSetupRoute(
    makeRequest('/api/auth/setup', {
      body: {
        setupToken: 'webhooks-test-setup-token-24-chars-ok',
        email: 'owner@example.com',
        name: 'Site Owner',
        password: 'OwnerPassword123!',
      },
    }),
  );
  expect(res.status).toBe(201);
  const payload = await res.json();
  return {
    user: payload.user as { id: string; email: string; name: string; role: string },
    cookie: extractCookieHeader(res),
  };
}

async function inviteUser(
  ownerCookie: string,
  input: { email: string; name: string; role: 'admin' | 'member' },
) {
  const invRes = await createInvitationRoute(
    makeRequest('/api/admin/invitations', {
      cookie: ownerCookie,
      body: { email: input.email, role: input.role },
    }),
  );
  expect(invRes.status).toBe(200);
  const inv = await invRes.json();

  const acceptRes = await postInviteRoute(
    makeRequest('/api/auth/invite', {
      body: {
        token: inv.token,
        email: input.email,
        name: input.name,
        password: 'StrongPassword123!',
      },
    }),
  );
  expect(acceptRes.status).toBe(201);
  const payload = await acceptRes.json();
  return {
    user: payload.user as { id: string; email: string; name: string; role: string },
    cookie: extractCookieHeader(acceptRes),
  };
}

async function startLocalTestServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, rawBody: string) => void,
): Promise<{ url: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      handler(req, res, rawBody);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-nextstian-v05-webhooks-99999';
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  setWebhookDnsLookupForTests(null);
  setWebhookTestTransportForTests(null);
  resetAuthCache();
  resetRateLimitsForTests();
  await resetDbForTests();
});

afterEach(() => {
  setWebhookDnsLookupForTests(null);
  setWebhookTestTransportForTests(null);
  for (const key of ENV_KEYS) {
    const prev = savedEnv[key];
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
});

afterAll(async () => {
  await closeDb();
});

describe('SSRF IP blocklist & URL validation matrix', () => {
  it('blocks every private, loopback, CGNAT/Tailscale, cloud metadata, multicast, reserved, and IPv4-mapped IPv6 address', () => {
    const blockedIps = [
      // IPv4 blocked CIDRs
      '0.0.0.0',
      '0.10.20.30',
      '10.0.0.1',
      '10.255.255.254',
      '100.64.0.1',
      '100.100.100.100',
      '100.127.255.254',
      '127.0.0.1',
      '127.0.0.2',
      '127.255.255.254',
      '169.254.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.16.5.4',
      '172.31.255.254',
      '192.0.0.1',
      '192.0.2.1',
      '192.168.0.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.19.255.254',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '239.255.255.255',
      '240.0.0.1',
      '255.255.255.255',
      // IPv6 blocked ranges
      '::',
      '::1',
      '0:0:0:0:0:0:0:1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fe80::1',
      'fe80::1%eth0',
      'ff02::1',
      '2001:db8::1',
      // IPv4-mapped IPv6 (dotted & hex)
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:100.64.0.1',
      '::ffff:10.0.0.1',
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
      '::ffff:6440:1',
      '0:0:0:0:0:ffff:7f00:0001',
      '[::ffff:127.0.0.1]',
      // IPv4-compatible & NAT64 & RFC 2765 SIIT IPv4-translated
      '::127.0.0.1',
      '::1.1.1.1',
      '::8.8.8.8',
      '::ffff:0:127.0.0.1',
      '::ffff:0:169.254.169.254',
      '::ffff:0:7f00:1',
      '::ffff:0:a9fe:a9fe',
      '64:ff9b::169.254.169.254',
      '64:ff9b::7f00:1',
      '64:ff9b:1::1',
      // IANA Special-Purpose 2001::/23 (Teredo, Benchmarking, ORCHID, ORCHIDv2) & RFC 9637 3fff::/20
      '2001::1',
      '2001:0:4136:e378:8000:63bf:80ff:fffe',
      '2001:2::1',
      '2001:10::1',
      '2001:20::1',
      '2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff',
      '3fff::1',
      '3fff:fff::1',
      '3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff',
      // Fail-closed malformed / octal / non-IP strings
      '',
      '0177.0.0.1',
      'not-an-ip',
    ];

    for (const ip of blockedIps) {
      expect(isBlockedIpAddress(ip), `Expected IP "${ip}" to be blocked`).toBe(true);
    }

    const allowedPublicIps = [
      '93.184.216.34',
      '1.1.1.1',
      '8.8.8.8',
      '100.63.255.255',
      '100.128.0.1',
      '172.15.255.255',
      '172.32.0.1',
      '2606:4700:4700::1111',
      '2001:4860:4860::8888',
      '2001:200::1',
      '3fff:1000::1',
      '::ffff:93.184.216.34',
    ];

    for (const ip of allowedPublicIps) {
      expect(isBlockedIpAddress(ip), `Expected public IP "${ip}" to be allowed`).toBe(false);
    }
  });

  it('rejects non-HTTPS by default, embedded credentials, blocked hostnames, deformed IPv4/IPv6 URLs, and dangerous ports', async () => {
    setWebhookDnsLookupForTests(async () => [{ address: '93.184.216.34', family: 4 }]);

    const rejectedUrls = [
      'http://hooks.example.com/events',
      'ftp://hooks.example.com/events',
      'file:///etc/passwd',
      'https://user:pass@hooks.example.com/events',
      'https://user@hooks.example.com/events',
      'https://@hooks.example.com/events',
      'https://hooks.example.com/\0bad',
      'https://hooks.example.com:22/events',
      'https://hooks.example.com:25/events',
      'https://localhost/hook',
      'https://localhost./hook',
      'https://api.localhost/hook',
      'https://printer.local/hook',
      'https://service.internal/hook',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://127.0.0.1/hook',
      'https://10.0.0.1/hook',
      'https://172.16.5.4/hook',
      'https://192.168.1.1/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://100.64.0.1/hook',
      'https://100.100.100.100/hook',
      'https://0.0.0.0/hook',
      'https://224.0.0.1/hook',
      // Deformed IPv4 decimal / octal / hex / shorthand forms
      'https://2130706433/hook',
      'https://0x7f000001/hook',
      'https://0177.0.0.1/hook',
      'https://127.1/hook',
      'https://2852039166/latest/meta-data/',
      // IPv6 / IPv4-mapped literals
      'https://[::1]/hook',
      'https://[::]/hook',
      'https://[fc00::1]/hook',
      'https://[fe80::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:169.254.169.254]/hook',
      'https://[::ffff:7f00:1]/hook',
      'https://[64:ff9b::169.254.169.254]/hook',
    ];

    for (const url of rejectedUrls) {
      await expect(
        assertSafeWebhookUrl(url),
        `Expected URL "${url}" to be rejected`,
      ).rejects.toThrow();
    }

    // Valid public HTTPS URL passes
    const valid = await assertSafeWebhookUrl('https://hooks.example.com/v1/notify');
    expect(valid.resolvedAddress).toBe('93.184.216.34');
    expect(valid.family).toBe(4);

    // Even when NEXTSTIAN_WEBHOOK_ALLOW_HTTP=1 is set, private/loopback/metadata IPs remain strictly blocked
    process.env.NEXTSTIAN_WEBHOOK_ALLOW_HTTP = '1';
    const validHttp = await assertSafeWebhookUrl('http://hooks.example.com/v1/notify');
    expect(validHttp.url.protocol).toBe('http:');
    await expect(assertSafeWebhookUrl('http://127.0.0.1/hook')).rejects.toThrow();
    await expect(assertSafeWebhookUrl('http://169.254.169.254/latest/meta-data/')).rejects.toThrow();
    await expect(assertSafeWebhookUrl('http://localhost/hook')).rejects.toThrow();
  });

  it('blocks RFC 2765 SIIT, deprecated ::/96, IANA 2001::/23, and RFC 9637 3fff::/20 for both literal URLs and DNS AAAA records while allowing public IPv6', async () => {
    const blockedIpv6Targets = [
      '::ffff:0:127.0.0.1',
      '::ffff:0:169.254.169.254',
      '::1.1.1.1',
      '2001::1',
      '2001:0:4136:e378:8000:63bf:80ff:fffe',
      '2001:2::1',
      '2001:10::1',
      '2001:20::1',
      '2001:db8::1',
      '3fff::1',
      '3fff:fff::1',
    ];

    for (const ip of blockedIpv6Targets) {
      // Literal IPv6 URL must be rejected
      await expect(
        assertSafeWebhookUrl(`https://[${ip}]/hook`),
        `Expected literal URL https://[${ip}]/hook to be blocked`,
      ).rejects.toThrow();

      // DNS AAAA resolution returning the blocked IPv6 must also be rejected
      setWebhookDnsLookupForTests(async () => [{ address: ip, family: 6 }]);
      await expect(
        assertSafeWebhookUrl('https://aaaa-blocked.example.com/hook'),
        `Expected DNS AAAA ${ip} to be blocked`,
      ).rejects.toThrow();
    }

    // Normal public IPv6 literals and AAAA resolutions remain allowed
    const allowedIpv6Targets = ['2606:4700:4700::1111', '2001:4860:4860::8888'];
    for (const ip of allowedIpv6Targets) {
      const literalResult = await assertSafeWebhookUrl(`https://[${ip}]/hook`);
      expect(literalResult.family).toBe(6);

      setWebhookDnsLookupForTests(async () => [{ address: ip, family: 6 }]);
      const dnsResult = await assertSafeWebhookUrl('https://aaaa-public.example.com/hook');
      expect(dnsResult.resolvedAddress).toBe(ip);
      expect(dnsResult.family).toBe(6);
    }
  });
});

describe('Wave F1A hardening — /test rate limit, 64 KiB body cap, TLS SNI trailing-dot & agent:false', () => {
  it('rate-limits /test pings with 429 + Retry-After and stream-caps oversized chunked /test bodies at 64 KiB with 413', async () => {
    const owner = await setupOwner();
    setWebhookDnsLookupForTests(async () => [{ address: '93.184.216.34', family: 4 }]);
    setWebhookTestTransportForTests(async () => ({
      statusCode: 200,
      ok: true,
      error: null,
      bytesRead: 0,
    }));

    const createRes = await createWebhookRoute(
      makeRequest('/api/admin/spaces/main/webhooks', {
        cookie: owner.cookie,
        body: {
          name: 'Rate Limited Hook',
          url: 'https://hooks.example.com/ping',
          events: ['doc.updated'],
        },
      }),
      slugContext('main'),
    );
    expect(createRes.status).toBe(201);
    const { webhook } = await createRes.json();

    // Oversized chunked request (>64 KiB, no Content-Length) is aborted with 413 payload_too_large
    let chunksSent = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksSent >= 20) {
          controller.close();
          return;
        }
        chunksSent += 1;
        controller.enqueue(new Uint8Array(16 * 1024).fill(0x20));
      },
    });
    const hugeChunkedReq = new Request(
      `http://127.0.0.1:3000/api/admin/spaces/main/webhooks/${webhook.id}/test`,
      {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          cookie: owner.cookie,
          'content-type': 'application/json',
        },
        body: oversizedStream,
        duplex: 'half',
      } as RequestInit,
    );
    const hugeRes = await testWebhookRoute(hugeChunkedReq, webhookIdContext('main', webhook.id));
    expect(hugeRes.status).toBe(413);
    expect((await hugeRes.json()).error).toBe('payload_too_large');
    expect(chunksSent).toBeLessThan(20);

    // Exhaust remaining burst quota (10 total including the 1st request above) then trigger 429
    for (let i = 1; i < 10; i += 1) {
      const okRes = await testWebhookRoute(
        makeRequest(`/api/admin/spaces/main/webhooks/${webhook.id}/test`, {
          method: 'POST',
          cookie: owner.cookie,
        }),
        webhookIdContext('main', webhook.id),
      );
      expect(okRes.status).toBe(200);
    }

    const throttledRes = await testWebhookRoute(
      makeRequest(`/api/admin/spaces/main/webhooks/${webhook.id}/test`, {
        method: 'POST',
        cookie: owner.cookie,
      }),
      webhookIdContext('main', webhook.id),
    );
    expect(throttledRes.status).toBe(429);
    expect(Number(throttledRes.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(throttledRes.headers.get('vary')).toBe('Authorization, Cookie');
  });

  it('sets agent:false and strips trailing FQDN dot from TLS servername (and omits servername for IP literals)', async () => {
    const owner = await setupOwner();
    setWebhookDnsLookupForTests(async () => [{ address: '93.184.216.34', family: 4 }]);

    const createRes = await createWebhookRoute(
      makeRequest('/api/admin/spaces/main/webhooks', {
        cookie: owner.cookie,
        body: {
          name: 'FQDN Hook',
          url: 'https://hooks.example.com./notify',
          events: ['doc.updated'],
        },
      }),
      slugContext('main'),
    );
    expect(createRes.status).toBe(201);
    const { webhook, signingSecret } = await createRes.json();

    const capturedOptions: https.RequestOptions[] = [];
    const reqSpy = vi
      .spyOn(https, 'request')
      .mockImplementation(((options: https.RequestOptions) => {
        capturedOptions.push(options);
        const fakeReq = new http.ClientRequest({
          hostname: '127.0.0.1',
          port: 1,
          createConnection: () => {
            throw new Error('stubbed-socket');
          },
        });
        queueMicrotask(() => {
          fakeReq.emit('error', new Error('stubbed-transport'));
        });
        return fakeReq;
      }) as typeof https.request);

    try {
      await deliverWebhook({
        webhookId: webhook.id,
        spaceId: DEFAULT_SPACE_ID,
        spaceSlug: 'main',
        url: 'https://hooks.example.com./notify',
        secret: signingSecret,
        event: 'webhook.ping',
        actor: { type: 'user', name: 'Owner' },
        data: { ping: true },
      });

      await deliverWebhook({
        webhookId: webhook.id,
        spaceId: DEFAULT_SPACE_ID,
        spaceSlug: 'main',
        url: 'https://93.184.216.34/notify',
        secret: signingSecret,
        event: 'webhook.ping',
        actor: { type: 'user', name: 'Owner' },
        data: { ping: true },
      });

      expect(capturedOptions).toHaveLength(2);
      expect(capturedOptions[0]?.agent).toBe(false);
      expect(capturedOptions[0]?.servername).toBe('hooks.example.com');
      expect(capturedOptions[1]?.agent).toBe(false);
      expect(capturedOptions[1]?.servername).toBeUndefined();
    } finally {
      reqSpy.mockRestore();
    }
  });
});

describe('DNS Rebinding TOCTOU protection at TCP connect time', () => {
  it('blocks delivery when DNS resolves public on create but rebinds to 127.0.0.1 or includes 169.254.169.254 on connect', async () => {
    const owner = await setupOwner();
    let targetHits = 0;

    const localServer = await startLocalTestServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"pwned":true}');
    });

    try {
      // Allow http:// ONLY for testing the real node:http lookup pipeline — loopback MUST still be blocked!
      process.env.NEXTSTIAN_WEBHOOK_ALLOW_HTTP = '1';

      let lookupCall = 0;
      setWebhookDnsLookupForTests(async () => {
        lookupCall += 1;
        if (lookupCall === 1) {
          // Creation-time DNS returns a clean public IP
          return [{ address: '93.184.216.34', family: 4 }];
        }
        if (lookupCall === 2) {
          // Delivery #1: DNS rebinds to loopback
          return [{ address: '127.0.0.1', family: 4 }];
        }
        // Delivery #2: DNS returns a mix containing cloud metadata IP
        return [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ];
      });

      const createRes = await createWebhookRoute(
        makeRequest('/api/admin/spaces/main/webhooks', {
          cookie: owner.cookie,
          body: {
            name: 'Rebinding Target',
            url: `http://rebind.example.com:${localServer.port}/hook`,
            events: ['doc.updated'],
          },
        }),
        slugContext('main'),
      );
      expect(createRes.status).toBe(201);
      const { webhook } = await createRes.json();

      // Delivery #1: rebinds to 127.0.0.1 at socket connect time
      const testRes1 = await testWebhookRoute(
        makeRequest(`/api/admin/spaces/main/webhooks/${webhook.id}/test`, {
          method: 'POST',
          cookie: owner.cookie,
        }),
        webhookIdContext('main', webhook.id),
      );
      expect(testRes1.status).toBe(200);
      const body1 = await testRes1.json();
      expect(body1.delivery.ok).toBe(false);
      expect(body1.delivery.statusCode).toBeNull();
      expect(body1.delivery.error).toMatch(/blocked|private/i);
      expect(targetHits).toBe(0);

      // Delivery #2: mixed DNS answer containing 169.254.169.254
      const testRes2 = await testWebhookRoute(
        makeRequest(`/api/admin/spaces/main/webhooks/${webhook.id}/test`, {
          method: 'POST',
          cookie: owner.cookie,
        }),
        webhookIdContext('main', webhook.id),
      );
      expect(testRes2.status).toBe(200);
      const body2 = await testRes2.json();
      expect(body2.delivery.ok).toBe(false);
      expect(body2.delivery.statusCode).toBeNull();
      expect(body2.delivery.error).toMatch(/blocked|private/i);
      expect(targetHits).toBe(0);

      // Verify both failed deliveries are persisted in webhook_deliveries
      const db = getDb();
      const rows = await db
        .select()
        .from(schema.webhookDeliveries)
        .where(eq(schema.webhookDeliveries.webhookId, webhook.id));
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.ok === false && row.statusCode === null)).toBe(true);
    } finally {
      await localServer.close();
    }
  });
});

describe('Real HTTP delivery: HMAC-SHA256, 302 redirect blocking, >4 KiB truncation & non-blocking emit', () => {
  it('verifies HMAC-SHA256 signature headers, blocks 302 redirect pivots, and truncates 1 MiB response bodies at 4 KiB', async () => {
    const owner = await setupOwner();
    setWebhookDnsLookupForTests(async () => [{ address: '93.184.216.34', family: 4 }]);

    const receivedRequests: Array<{
      path: string;
      method: string | undefined;
      headers: http.IncomingHttpHeaders;
      rawBody: string;
    }> = [];
    let redirectPivotHits = 0;

    const localServer = await startLocalTestServer((req, res, rawBody) => {
      const path = req.url ?? '/';
      receivedRequests.push({ path, method: req.method, headers: req.headers, rawBody });

      if (path === '/ok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"received":true}');
        return;
      }

      if (path === '/redirect-metadata') {
        res.writeHead(302, {
          Location: 'http://169.254.169.254/latest/meta-data/',
        });
        res.end('Redirecting...');
        return;
      }

      if (path === '/redirect-local') {
        res.writeHead(307, {
          Location: '/should-never-be-called',
        });
        res.end('Redirecting...');
        return;
      }

      if (path === '/should-never-be-called') {
        redirectPivotHits += 1;
        res.writeHead(200);
        res.end('should never reach here');
        return;
      }

      if (path === '/huge') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        // Stream 1 MiB response containing a sensitive sentinel that must NEVER be stored in DB
        const chunk = `SECRET_UPSTREAM_BODY_LEAK_${'A'.repeat(1024 - 26)}`;
        for (let i = 0; i < 1024; i += 1) {
          if (res.destroyed) break;
          res.write(chunk);
        }
        res.end();
        return;
      }

      res.writeHead(404);
      res.end('not found');
    });

    let lastBytesRead: number | undefined;
    try {
      // Route virtual https://hooks.example.com/* URLs to our real local test HTTP server
      // while exercising the real node:http request/redirect/4KiB-cap pipeline.
      setWebhookTestTransportForTests(async (req, defaultSend) => {
        const parsed = new URL(req.url);
        const result = await defaultSend({
          targetUrl: `${localServer.url}${parsed.pathname}${parsed.search}`,
          bypassSsrfForTestServer: true,
        });
        lastBytesRead = result.bytesRead;
        return result;
      });

      // (a) 200 OK + HMAC-SHA256 signature verification
      const createOkRes = await createWebhookRoute(
        makeRequest('/api/admin/spaces/main/webhooks', {
          cookie: owner.cookie,
          body: {
            name: 'Primary Hook',
            url: 'https://hooks.example.com/ok',
            events: ['doc.created', 'doc.updated'],
          },
        }),
        slugContext('main'),
      );
      expect(createOkRes.status).toBe(201);
      const { webhook: okHook, signingSecret } = await createOkRes.json();

      const pingRes = await testWebhookRoute(
        makeRequest(`/api/admin/spaces/main/webhooks/${okHook.id}/test`, {
          method: 'POST',
          cookie: owner.cookie,
          body: {},
        }),
        webhookIdContext('main', okHook.id),
      );
      expect(pingRes.status).toBe(200);
      const { delivery: pingDelivery } = await pingRes.json();
      expect(pingDelivery.ok).toBe(true);
      expect(pingDelivery.statusCode).toBe(200);
      expect(pingDelivery.event).toBe('webhook.ping');
      expect(pingDelivery.error).toBeNull();

      expect(receivedRequests).toHaveLength(1);
      const req0 = receivedRequests[0]!;
      expect(req0.method).toBe('POST');
      expect(req0.headers['content-type']).toBe('application/json; charset=utf-8');
      expect(req0.headers['user-agent']).toBe('NextStian-Webhook/0.5');
      expect(req0.headers['x-nextstian-event']).toBe('webhook.ping');
      expect(req0.headers['x-nextstian-delivery']).toBe(pingDelivery.requestId);

      const ts = String(req0.headers['x-nextstian-timestamp'] ?? '');
      const sig = String(req0.headers['x-nextstian-signature'] ?? '');
      const sig256 = String(req0.headers['x-nextstian-signature-256'] ?? '');
      expect(ts).toMatch(/^\d+$/);
      expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
      expect(sig256).toBe(sig);

      const expectedHex = createHmac('sha256', signingSecret)
        .update(`${ts}.${req0.rawBody}`, 'utf8')
        .digest('hex');
      expect(sig).toBe(`sha256=${expectedHex}`);
      expect(verifyWebhookSignature(signingSecret, ts, req0.rawBody, sig)).toBe(true);
      expect(signWebhookPayload(signingSecret, ts, req0.rawBody)).toBe(sig);

      const parsedPayload = JSON.parse(req0.rawBody);
      expect(parsedPayload.event).toBe('webhook.ping');
      expect(parsedPayload.space).toEqual({ id: DEFAULT_SPACE_ID, slug: 'main' });
      expect(parsedPayload.actor).toEqual({ type: 'user', name: 'Site Owner' });
      expect(parsedPayload.actor.id).toBeUndefined();

      // Also test emitSpaceWebhookEvent payload minimization (strips content/secret/actor.id)
      await emitSpaceWebhookEvent({
        spaceId: DEFAULT_SPACE_ID,
        spaceSlug: 'main',
        event: 'doc.created',
        actor: { type: 'api_key', id: 'key_sensitive_id', name: 'CI Bot' },
        data: {
          path: 'guides/intro.mdx',
          title: 'Intro',
          version: 1,
          content: 'HUGE FULL DOCUMENT BODY THAT MUST NOT BE SENT',
          secret: 'leaked-secret',
        },
      });

      const docEventReq = receivedRequests[1]!;
      expect(docEventReq.headers['x-nextstian-event']).toBe('doc.created');
      const docEventBody = JSON.parse(docEventReq.rawBody);
      expect(docEventBody.actor).toEqual({ type: 'api_key', name: 'CI Bot' });
      expect(docEventBody.actor.id).toBeUndefined();
      expect(docEventBody.data).toEqual({
        path: 'guides/intro.mdx',
        title: 'Intro',
        version: 1,
      });
      expect(docEventReq.rawBody).not.toContain('key_sensitive_id');
      expect(docEventReq.rawBody).not.toContain('HUGE FULL DOCUMENT BODY');
      expect(docEventReq.rawBody).not.toContain('leaked-secret');

      // (b) 302 redirect to AWS metadata + 307 redirect to local path are NEVER followed
      const createRedirectRes = await createWebhookRoute(
        makeRequest('/api/admin/spaces/main/webhooks', {
          cookie: owner.cookie,
          body: {
            name: 'Redirect Hook',
            url: 'https://hooks.example.com/redirect-metadata',
            events: ['doc.updated'],
          },
        }),
        slugContext('main'),
      );
      expect(createRedirectRes.status).toBe(201);
      const { webhook: redirectHook } = await createRedirectRes.json();

      const redirectDeliveryRes = await testWebhookRoute(
        makeRequest(`/api/admin/spaces/main/webhooks/${redirectHook.id}/test`, {
          method: 'POST',
          cookie: owner.cookie,
        }),
        webhookIdContext('main', redirectHook.id),
      );
      expect(redirectDeliveryRes.status).toBe(200);
      const { delivery: redirectDelivery } = await redirectDeliveryRes.json();
      expect(redirectDelivery.ok).toBe(false);
      expect(redirectDelivery.statusCode).toBe(302);
      expect(redirectDelivery.error).toBe(WEBHOOK_REDIRECT_ERROR);

      await patchWebhookRoute(
        makeRequest(`/api/admin/spaces/main/webhooks/${redirectHook.id}`, {
          method: 'PATCH',
          cookie: owner.cookie,
          body: { url: 'https://hooks.example.com/redirect-local' },
        }),
        webhookIdContext('main', redirectHook.id),
      );
      const redirectLocalRes = await testWebhookRoute(
        makeRequest(`/api/admin/spaces/main/webhooks/${redirectHook.id}/test`, {
          method: 'POST',
          cookie: owner.cookie,
        }),
        webhookIdContext('main', redirectHook.id),
      );
      const { delivery: redirectLocalDelivery } = await redirectLocalRes.json();
      expect(redirectLocalDelivery.ok).toBe(false);
      expect(redirectLocalDelivery.statusCode).toBe(307);
      expect(redirectPivotHits).toBe(0);

      // (c) 1 MiB huge response body is capped at 4 KiB and never stored in DB
      const createHugeRes = await createWebhookRoute(
        makeRequest('/api/admin/spaces/main/webhooks', {
          cookie: owner.cookie,
          body: {
            name: 'Huge Body Hook',
            url: 'https://hooks.example.com/huge',
            events: ['doc.updated'],
          },
        }),
        slugContext('main'),
      );
      expect(createHugeRes.status).toBe(201);
      const { webhook: hugeHook } = await createHugeRes.json();

      const hugeRes = await testWebhookRoute(
        makeRequest(`/api/admin/spaces/main/webhooks/${hugeHook.id}/test`, {
          method: 'POST',
          cookie: owner.cookie,
        }),
        webhookIdContext('main', hugeHook.id),
      );
      expect(hugeRes.status).toBe(200);
      const { delivery: hugeDelivery } = await hugeRes.json();
      expect(hugeDelivery.ok).toBe(true);
      expect(hugeDelivery.statusCode).toBe(200);
      expect(lastBytesRead).toBeLessThanOrEqual(WEBHOOK_MAX_RESPONSE_BYTES);

      const db = getDb();
      const allDeliveries = await db.select().from(schema.webhookDeliveries);
      expect(JSON.stringify(allDeliveries)).not.toContain('SECRET_UPSTREAM_BODY_LEAK');
    } finally {
      await localServer.close();
    }
  });

  it('enforces timeout cleanly and trims per-space delivery logs to 100 entries', async () => {
    const owner = await setupOwner();
    setWebhookDnsLookupForTests(async () => [{ address: '93.184.216.34', family: 4 }]);

    const hangingResponses: http.ServerResponse[] = [];
    const slowServer = await startLocalTestServer((_req, res) => {
      hangingResponses.push(res);
      // Intentionally never respond to trigger timeout
    });

    try {
      const createRes = await createWebhookRoute(
        makeRequest('/api/admin/spaces/main/webhooks', {
          cookie: owner.cookie,
          body: {
            name: 'Slow Hook',
            url: 'https://hooks.example.com/slow',
            events: ['doc.updated'],
          },
        }),
        slugContext('main'),
      );
      const { webhook, signingSecret } = await createRes.json();

      setWebhookTestTransportForTests(async (_req, defaultSend) =>
        defaultSend({
          targetUrl: `${slowServer.url}/slow`,
          bypassSsrfForTestServer: true,
        }),
      );

      const timedOut = await deliverWebhook({
        webhookId: webhook.id,
        spaceId: DEFAULT_SPACE_ID,
        spaceSlug: 'main',
        url: webhook.url,
        secret: signingSecret,
        event: 'doc.updated',
        actor: { type: 'user', name: 'Site Owner' },
        data: { path: 'a.mdx' },
        timeoutMs: 120,
      });
      expect(timedOut.ok).toBe(false);
      expect(timedOut.statusCode).toBeNull();
      expect(timedOut.error).toMatch(/timed out/i);

      // Verify delivery log trimming caps rows at WEBHOOK_MAX_DELIVERIES_PER_SPACE (100)
      const db = getDb();
      const baseTime = Date.now() - 200_000;
      const bulkRows = Array.from({ length: WEBHOOK_MAX_DELIVERIES_PER_SPACE + 15 }, (_, idx) => ({
        id: `whd_seed_${String(idx).padStart(4, '0')}`,
        webhookId: webhook.id,
        spaceId: DEFAULT_SPACE_ID,
        event: 'doc.updated',
        requestId: `req-${idx}`,
        statusCode: 200,
        ok: true,
        durationMs: 10,
        error: null,
        createdAt: new Date(baseTime + idx * 1000),
      }));
      await db.insert(schema.webhookDeliveries).values(bulkRows);

      setWebhookTestTransportForTests(async () => ({
        statusCode: 200,
        ok: true,
        error: null,
        bytesRead: 0,
      }));
      await deliverWebhook({
        webhookId: webhook.id,
        spaceId: DEFAULT_SPACE_ID,
        spaceSlug: 'main',
        url: webhook.url,
        secret: signingSecret,
        event: 'doc.updated',
        actor: { type: 'user', name: 'Site Owner' },
        data: { path: 'trim.mdx' },
      });

      const remaining = await db
        .select()
        .from(schema.webhookDeliveries)
        .where(eq(schema.webhookDeliveries.spaceId, DEFAULT_SPACE_ID));
      expect(remaining).toHaveLength(WEBHOOK_MAX_DELIVERIES_PER_SPACE);
    } finally {
      for (const res of hangingResponses) {
        res.destroy();
      }
      await slowServer.close();
    }
  });
});

describe('Webhook CRUD, Secret hygiene, 20-cap, RBAC & 404 private-space isolation', () => {
  it('enforces 404 isolation for private spaces, 403 for editor/viewer/API keys, secret masking, 20-cap, and cascade delete', async () => {
    const owner = await setupOwner();
    setWebhookDnsLookupForTests(async () => [{ address: '93.184.216.34', family: 4 }]);

    const spaceAdmin = await inviteUser(owner.cookie, {
      email: 'space-admin@example.com',
      name: 'Space Admin',
      role: 'member',
    });
    const editor = await inviteUser(owner.cookie, {
      email: 'editor@example.com',
      name: 'Space Editor',
      role: 'member',
    });
    const viewer = await inviteUser(owner.cookie, {
      email: 'viewer@example.com',
      name: 'Space Viewer',
      role: 'member',
    });
    const outsider = await inviteUser(owner.cookie, {
      email: 'outsider@example.com',
      name: 'Outsider',
      role: 'member',
    });

    // Create a private space `secret-lab`
    const createSpaceRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'secret-lab', name: 'Secret Lab', visibility: 'private' },
      }),
    );
    expect(createSpaceRes.status).toBe(201);
    const { space: secretSpace } = await createSpaceRes.json();

    // Add space members
    for (const [userId, role] of [
      [spaceAdmin.user.id, 'admin'],
      [editor.user.id, 'editor'],
      [viewer.user.id, 'viewer'],
    ] as const) {
      const addRes = await addSpaceMemberRoute(
        makeRequest('/api/admin/spaces/secret-lab/members', {
          cookie: owner.cookie,
          body: { userId, role },
        }),
        slugContext('secret-lab'),
      );
      expect(addRes.status).toBe(201);
    }

    // Issue a site-owner admin API Key scoped to both `main` and `secret-lab`
    const keyRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: owner.cookie,
        body: {
          name: 'Owner Admin Key',
          scopes: ['admin'],
          spaceIds: [DEFAULT_SPACE_ID, secretSpace.id],
          pathPrefixes: ['*'],
          writeMode: 'direct',
        },
      }),
    );
    expect(keyRes.status).toBe(200);
    const { token: ownerApiKey } = await keyRes.json();

    // Issue an outsider API Key scoped only to `main`
    const outsiderKeyRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: outsider.cookie,
        body: {
          name: 'Outsider Key',
          scopes: ['read', 'write'],
          spaceIds: [DEFAULT_SPACE_ID],
          pathPrefixes: ['*'],
          writeMode: 'direct',
        },
      }),
    );
    expect(outsiderKeyRes.status).toBe(200);
    const { token: outsiderApiKey } = await outsiderKeyRes.json();

    // 1. 404 Isolation on private space for anonymous, non-member, and unauthorized API key
    for (const req of [
      makeRequest('/api/admin/spaces/secret-lab/webhooks'),
      makeRequest('/api/admin/spaces/secret-lab/webhooks', { cookie: outsider.cookie }),
      makeRequest('/api/admin/spaces/secret-lab/webhooks', { bearer: outsiderApiKey }),
    ]) {
      const res = await listWebhooksRoute(req, slugContext('secret-lab'));
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }

    const outsiderPostPrivate = await createWebhookRoute(
      makeRequest('/api/admin/spaces/secret-lab/webhooks', {
        cookie: outsider.cookie,
        body: { name: 'Probe', url: 'http://127.0.0.1', events: ['doc.created'] },
      }),
      slugContext('secret-lab'),
    );
    expect(outsiderPostPrivate.status).toBe(404);

    // 2. Anonymous on public `main` -> 401
    const anonMain = await listWebhooksRoute(
      makeRequest('/api/admin/spaces/main/webhooks'),
      slugContext('main'),
    );
    expect(anonMain.status).toBe(401);

    // 3. Editor, Viewer, and API Key -> 403 on visible spaces
    for (const req of [
      makeRequest('/api/admin/spaces/secret-lab/webhooks', { cookie: editor.cookie }),
      makeRequest('/api/admin/spaces/secret-lab/webhooks', { cookie: viewer.cookie }),
      makeRequest('/api/admin/spaces/secret-lab/webhooks', { bearer: ownerApiKey }),
      makeRequest('/api/admin/spaces/main/webhooks', { bearer: ownerApiKey }),
    ]) {
      const res = await listWebhooksRoute(req, slugContext(req.url.includes('secret-lab') ? 'secret-lab' : 'main'));
      expect(res.status).toBe(403);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }

    const editorPost = await createWebhookRoute(
      makeRequest('/api/admin/spaces/secret-lab/webhooks', {
        cookie: editor.cookie,
        body: { name: 'Nope', url: 'https://hooks.example.com/a', events: ['doc.created'] },
      }),
      slugContext('secret-lab'),
    );
    expect(editorPost.status).toBe(403);

    const apiKeyPost = await createWebhookRoute(
      makeRequest('/api/admin/spaces/main/webhooks', {
        bearer: ownerApiKey,
        body: { name: 'Key Nope', url: 'https://hooks.example.com/a', events: ['doc.created'] },
      }),
      slugContext('main'),
    );
    expect(apiKeyPost.status).toBe(403);

    // 4. Cross-site request rejected by assertTrustedRequest
    const crossSiteRes = await createWebhookRoute(
      makeRequest('/api/admin/spaces/secret-lab/webhooks', {
        cookie: owner.cookie,
        headers: { 'sec-fetch-site': 'cross-site' },
        body: { name: 'CSRF', url: 'https://hooks.example.com/csrf', events: ['doc.created'] },
      }),
      slugContext('secret-lab'),
    );
    expect(crossSiteRes.status).toBe(403);

    // 5. Space Admin can create, list, patch, and delete webhooks with strict secret masking
    const createdRes = await createWebhookRoute(
      makeRequest('/api/admin/spaces/secret-lab/webhooks', {
        cookie: spaceAdmin.cookie,
        body: {
          name: 'Deploy Notifier',
          url: 'https://hooks.example.com/deploy',
          events: ['doc.created', 'proposal.approved'],
        },
      }),
      slugContext('secret-lab'),
    );
    expect(createdRes.status).toBe(201);
    expect(createdRes.headers.get('cache-control')).toBe('private, no-store');
    const createdBody = await createdRes.json();
    expect(createdBody.signingSecret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(createdBody.webhook.secret).toBeUndefined();
    expect(createdBody.webhook.secretPreview).toBe(
      `${createdBody.signingSecret.slice(0, 10)}••••`,
    );
    expect(JSON.stringify(createdBody.webhook)).not.toContain(createdBody.signingSecret);

    // GET list MUST NEVER leak raw secret
    const listRes = await listWebhooksRoute(
      makeRequest('/api/admin/spaces/secret-lab/webhooks', { cookie: spaceAdmin.cookie }),
      slugContext('secret-lab'),
    );
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('cache-control')).toBe('private, no-store');
    const listText = await listRes.text();
    expect(listText).not.toContain(createdBody.signingSecret);
    const listBody = JSON.parse(listText);
    expect(listBody.webhooks).toHaveLength(1);
    expect(listBody.webhooks[0].secret).toBeUndefined();
    expect(listBody.webhooks[0].secretPreview).toBe(createdBody.webhook.secretPreview);

    // PATCH rotates secret and updates fields without returning raw secret
    const newSecret = 'custom-rotated-webhook-secret-9876543210';
    const patchRes = await patchWebhookRoute(
      makeRequest(`/api/admin/spaces/secret-lab/webhooks/${createdBody.webhook.id}`, {
        method: 'PATCH',
        cookie: spaceAdmin.cookie,
        body: {
          name: 'Deploy Notifier v2',
          enabled: false,
          events: ['doc.updated'],
          secret: newSecret,
        },
      }),
      webhookIdContext('secret-lab', createdBody.webhook.id),
    );
    expect(patchRes.status).toBe(200);
    const patchText = await patchRes.text();
    expect(patchText).not.toContain(newSecret);
    const patchBody = JSON.parse(patchText);
    expect(patchBody.webhook.name).toBe('Deploy Notifier v2');
    expect(patchBody.webhook.enabled).toBe(false);
    expect(patchBody.webhook.events).toEqual(['doc.updated']);
    expect(patchBody.webhook.secret).toBeUndefined();
    expect(patchBody.webhook.secretPreview).toBe('cust••••');

    // Cross-space isolation: cannot PATCH/DELETE secret-lab webhook via `main`
    const crossSpacePatch = await patchWebhookRoute(
      makeRequest(`/api/admin/spaces/main/webhooks/${createdBody.webhook.id}`, {
        method: 'PATCH',
        cookie: owner.cookie,
        body: { name: 'Hijack' },
      }),
      webhookIdContext('main', createdBody.webhook.id),
    );
    expect(crossSpacePatch.status).toBe(404);

    // SSRF validation on PATCH rejects private IP
    const badPatch = await patchWebhookRoute(
      makeRequest(`/api/admin/spaces/secret-lab/webhooks/${createdBody.webhook.id}`, {
        method: 'PATCH',
        cookie: spaceAdmin.cookie,
        body: { url: 'https://169.254.169.254/latest/meta-data/' },
      }),
      webhookIdContext('secret-lab', createdBody.webhook.id),
    );
    expect(badPatch.status).toBe(400);

    // 6. Per-space limit: 20 webhooks allowed, 21st rejected with 400
    for (let i = 1; i < 20; i += 1) {
      const res = await createWebhookRoute(
        makeRequest('/api/admin/spaces/secret-lab/webhooks', {
          cookie: owner.cookie,
          body: {
            name: `Hook ${i + 1}`,
            url: `https://hooks.example.com/hook-${i + 1}`,
            events: ['doc.updated'],
          },
        }),
        slugContext('secret-lab'),
      );
      expect(res.status).toBe(201);
    }

    const twentyFirst = await createWebhookRoute(
      makeRequest('/api/admin/spaces/secret-lab/webhooks', {
        cookie: owner.cookie,
        body: {
          name: 'Hook 21',
          url: 'https://hooks.example.com/hook-21',
          events: ['doc.updated'],
        },
      }),
      slugContext('secret-lab'),
    );
    expect(twentyFirst.status).toBe(400);

    // Delete one webhook succeeds
    const deleteRes = await deleteWebhookRoute(
      makeRequest(`/api/admin/spaces/secret-lab/webhooks/${createdBody.webhook.id}`, {
        method: 'DELETE',
        cookie: spaceAdmin.cookie,
      }),
      webhookIdContext('secret-lab', createdBody.webhook.id),
    );
    expect(deleteRes.status).toBe(200);
    expect(await deleteRes.json()).toEqual({ deleted: true, id: createdBody.webhook.id });

    // 7. Deleting the space cascades to webhooks & webhook_deliveries
    const delSpaceRes = await deleteSpaceRoute(
      makeRequest('/api/admin/spaces/secret-lab', {
        method: 'DELETE',
        cookie: owner.cookie,
      }),
      slugContext('secret-lab'),
    );
    expect(delSpaceRes.status).toBe(200);

    const db = getDb();
    const remainingHooks = await db
      .select()
      .from(schema.webhooks)
      .where(eq(schema.webhooks.spaceId, secretSpace.id));
    const remainingDeliveries = await db
      .select()
      .from(schema.webhookDeliveries)
      .where(eq(schema.webhookDeliveries.spaceId, secretSpace.id));
    expect(remainingHooks).toHaveLength(0);
    expect(remainingDeliveries).toHaveLength(0);
  });
});

describe('Wave 3 post-commit webhook emission across docs, proposals, and atomic batch_write', () => {
  it('emits HMAC-signed events post-commit for docs, proposals (incl. stale reject), and emits 0 ghost events on batch_write rollback', async () => {
    setWebhookDnsLookupForTests(async () => [{ address: '93.184.216.34', family: 4 }]);
    const owner = await setupOwner();
    const ownerPrincipal = createUserPrincipal({
      id: owner.user.id,
      email: owner.user.email,
      name: owner.user.name,
      role: 'owner',
    });

    const received: Array<{
      eventHeader: string;
      timestamp: string;
      signature: string;
      rawBody: string;
      body: {
        event: string;
        space: { id: string; slug: string };
        actor: { type: string; name: string };
        data: Record<string, unknown>;
      };
    }> = [];

    setWebhookTestTransportForTests(async (req) => {
      received.push({
        eventHeader: req.headers['X-NextStian-Event'] ?? '',
        timestamp: req.headers['X-NextStian-Timestamp'] ?? '',
        signature: req.headers['X-NextStian-Signature-256'] ?? '',
        rawBody: req.body,
        body: JSON.parse(req.body),
      });
      return { statusCode: 200, ok: true, error: null };
    });

    const hookRes = await createWebhookRoute(
      makeRequest('/api/admin/spaces/main/webhooks', {
        cookie: owner.cookie,
        body: {
          name: 'Wave 3 Integration Hook',
          url: 'https://hooks.example.com/integration',
          events: [
            'doc.created',
            'doc.updated',
            'doc.deleted',
            'doc.restored',
            'proposal.created',
            'proposal.approved',
            'proposal.rejected',
          ],
        },
      }),
      slugContext('main'),
    );
    expect(hookRes.status).toBe(201);
    const { signingSecret } = (await hookRes.json()) as { signingSecret: string };

    // 1. Direct document lifecycle: create -> patch -> delete -> restore
    const createdDoc = await docsService.createDoc(ownerPrincipal, {
      space: 'main',
      path: 'wh-lifecycle.mdx',
      title: 'Webhook Lifecycle',
      content: '## Overview\n\nSECRET_OVERSIZED_BODY_MUST_NOT_APPEAR_IN_WEBHOOK\n',
    });
    await flushPendingWebhooksForTests();
    expect(received.map((r) => r.eventHeader)).toEqual(['doc.created']);
    expect(received[0].body.data).toMatchObject({
      path: 'wh-lifecycle.mdx',
      title: 'Webhook Lifecycle',
      version: createdDoc.version,
    });
    expect(received[0].rawBody).not.toContain('SECRET_OVERSIZED_BODY_MUST_NOT_APPEAR_IN_WEBHOOK');
    expect(
      verifyWebhookSignature(
        signingSecret,
        received[0].timestamp,
        received[0].rawBody,
        received[0].signature,
      ),
    ).toBe(true);

    await docsService.patchSection(ownerPrincipal, {
      space: 'main',
      path: 'wh-lifecycle.mdx',
      heading: 'Overview',
      content: 'Updated section body.',
      expectedVersion: 1,
    });
    await docsService.deleteDoc(ownerPrincipal, {
      space: 'main',
      path: 'wh-lifecycle.mdx',
      expectedVersion: 2,
    });
    await docsService.restoreRevision(ownerPrincipal, {
      space: 'main',
      path: 'wh-lifecycle.mdx',
      version: 2,
      expectedVersion: 3,
    });
    await flushPendingWebhooksForTests();
    expect(received.map((r) => r.eventHeader)).toEqual([
      'doc.created',
      'doc.updated',
      'doc.deleted',
      'doc.restored',
    ]);

    // 2. Propose-mode single doc -> strictly 1 proposal.created (never duplicated!)
    received.length = 0;
    const { token: proposeToken } = await issueKey(ownerPrincipal, {
      name: 'Propose Hook Bot',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      writeMode: 'propose',
    });
    const proposeKey = (await verifyToken(proposeToken))!;

    const proposedCreate = await docsService.createDoc(proposeKey, {
      space: 'main',
      path: 'wh-proposed.mdx',
      title: 'Proposed Doc',
      content: '## Draft\n\nProposed body should never leak.\n',
    });
    await flushPendingWebhooksForTests();
    expect(received.map((r) => r.eventHeader)).toEqual(['proposal.created']);
    expect(received[0].body.data).toMatchObject({
      proposalId: proposedCreate.proposalId,
      path: 'wh-proposed.mdx',
      action: 'create',
      status: 'pending',
    });
    expect(received[0].rawBody).not.toContain('Proposed body should never leak');

    // Approve proposal -> emits proposal.approved + doc.created
    received.length = 0;
    const approved = await approveProposal(ownerPrincipal, proposedCreate.proposalId!);
    expect(approved.conflict).toBe(false);
    await flushPendingWebhooksForTests();
    expect(received.map((r) => r.eventHeader)).toEqual(['proposal.approved', 'doc.created']);
    expect(received[0].body.data).toMatchObject({
      proposalId: proposedCreate.proposalId,
      mergedVersion: 1,
    });
    expect(received[1].body.data).toMatchObject({
      path: 'wh-proposed.mdx',
      title: 'Proposed Doc',
      version: 1,
    });

    // Stale conflict on approve -> emits ZERO events; rejecting the stale proposal -> emits proposal.rejected
    const staleProp = await docsService.replaceDoc(proposeKey, {
      space: 'main',
      path: 'wh-proposed.mdx',
      content: '---\ntitle: Stale Draft\n---\n\nStale body.\n',
      expectedVersion: 1,
    });
    await docsService.replaceDoc(ownerPrincipal, {
      space: 'main',
      path: 'wh-proposed.mdx',
      content: '---\ntitle: Human v2\n---\n\nHuman won.\n',
      expectedVersion: 1,
    });
    await flushPendingWebhooksForTests();
    received.length = 0;

    const staleOutcome = await approveProposal(ownerPrincipal, staleProp.proposalId!);
    expect(staleOutcome.conflict).toBe(true);
    await flushPendingWebhooksForTests();
    expect(received).toHaveLength(0);

    await rejectProposal(ownerPrincipal, staleProp.proposalId!, {
      reviewNote: 'Cleaned up stale proposal',
    });
    await flushPendingWebhooksForTests();
    expect(received.map((r) => r.eventHeader)).toEqual(['proposal.rejected']);
    expect(received[0].body.data).toMatchObject({
      proposalId: staleProp.proposalId,
      status: 'rejected',
    });

    // 3. batchWriteDocs rollback on step #2 -> ZERO ghost webhooks from step #1!
    received.length = 0;
    await expect(
      docsService.batchWriteDocs(ownerPrincipal, {
        space: 'main',
        operations: [
          {
            action: 'create',
            path: 'wh-ghost-rollback.mdx',
            title: 'Should Rollback',
            content: '## Safe\n\nValid step 1.',
          },
          {
            action: 'create',
            path: 'wh-bad-step2.mdx',
            title: 'Bad MDX',
            content: 'Unsafe {process.env.SECRET}',
          },
        ],
      }),
    ).rejects.toThrow();
    await flushPendingWebhooksForTests();
    expect(received).toHaveLength(0);

    // Valid 2-step batchWriteDocs -> commits and emits both events in order with valid signatures
    await docsService.batchWriteDocs(ownerPrincipal, {
      space: 'main',
      operations: [
        {
          action: 'create',
          path: 'wh-batch-ok.mdx',
          title: 'Batch OK',
          content: '## Section\n\nCreated in batch.',
        },
        {
          action: 'patch_section',
          path: 'wh-batch-ok.mdx',
          heading: 'Section',
          content: 'Patched in same batch.',
          expectedVersion: 1,
        },
      ],
    });
    await flushPendingWebhooksForTests();
    expect(received.map((r) => r.eventHeader)).toEqual(['doc.created', 'doc.updated']);
    for (const item of received) {
      expect(
        verifyWebhookSignature(signingSecret, item.timestamp, item.rawBody, item.signature),
      ).toBe(true);
    }
  });
});
