import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/auth/network', () => ({ assertTrustedRequest: vi.fn() }));

import { GET as getMeta } from '@/app/api/v1/meta/route';
import {
  PLATFORM_API_VERSION,
  PLATFORM_CAPABILITIES,
  PLATFORM_MIGRATIONS,
  PLATFORM_RELEASE,
  platformContractPayload,
} from '@/lib/platform/contract';

describe('v1 stable platform contract', () => {
  it('lists every database migration', () => {
    const journal = JSON.parse(readFileSync(path.join(process.cwd(), 'drizzle', 'meta', '_journal.json'), 'utf8')) as {
      entries: { tag: string }[];
    };
    expect([...PLATFORM_MIGRATIONS]).toEqual(journal.entries.map((entry) => entry.tag));
  });

  it('publishes the Notion workspace capability manifest without authentication', async () => {
    const response = await getMeta(new Request('https://example.test/api/v1/meta'));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      platform: 'nextstian',
      release: PLATFORM_RELEASE,
      apiVersion: PLATFORM_API_VERSION,
      capabilities: PLATFORM_CAPABILITIES,
      migrations: PLATFORM_MIGRATIONS,
      endpoints: {
        pages: 'https://example.test/api/v1/pages',
        search: 'https://example.test/api/search',
        mcp: 'https://example.test/api/mcp',
        health: 'https://example.test/api/health/ready',
      },
    });
    expect(response.headers.get('etag')).toMatch(/^"[a-f0-9]{32}"$/);
    expect(response.headers.get('cache-control')).toContain('max-age=300');
  });

  it('supports conditional requests for clients that cache the contract', async () => {
    const first = await getMeta(new Request('https://example.test/api/v1/meta'));
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    const second = await getMeta(
      new Request('https://example.test/api/v1/meta', { headers: { 'if-none-match': etag! } }),
    );
    expect(second.status).toBe(304);
    expect(await second.text()).toBe('');
  });

  it('keeps the capability manifest deterministic', () => {
    expect(platformContractPayload('https://example.test')).toEqual(
      platformContractPayload('https://example.test'),
    );
  });
});

