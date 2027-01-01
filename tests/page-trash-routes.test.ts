import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POST as postSetupRoute } from '@/app/api/auth/setup/route';
import { POST as restoreRoute } from '@/app/api/spaces/[slug]/trash/[id]/restore/route';
import { DELETE as purgeRoute, GET as itemRoute } from '@/app/api/spaces/[slug]/trash/[id]/route';
import { GET as trashRoute } from '@/app/api/spaces/[slug]/trash/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { issueKey } from '@/lib/auth/keys';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { createUserPrincipal } from '@/lib/auth/types';
import { resetDbForTests } from '@/lib/db';
import * as docs from '@/lib/docs/service';

const ORIGIN = 'http://127.0.0.1:3000';
const SETUP_TOKEN = 'page-trash-routes-setup-token-24';
const ENV_KEYS = ['BETTER_AUTH_SECRET', 'NEXTSTIAN_SETUP_TOKEN', 'NEXTSTIAN_SKIP_STARTER_SEED'] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

function request(urlPath: string, options: { method?: string; body?: unknown; cookie?: string; bearer?: string } = {}) {
  const headers = new Headers({ host: new URL(ORIGIN).host });
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.bearer) headers.set('authorization', `Bearer ${options.bearer}`);
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  return new Request(`${ORIGIN}${urlPath}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });

async function setupOwner() {
  process.env.NEXTSTIAN_SETUP_TOKEN = SETUP_TOKEN;
  const res = await postSetupRoute(
    request('/api/auth/setup', {
      method: 'POST',
      body: { setupToken: SETUP_TOKEN, email: 'owner@example.com', name: 'Owner', password: 'OwnerPassword123!' },
    }),
  );
  expect(res.status).toBe(201);
  const { user } = await res.json();
  const cookie = res.headers.getSetCookie().map((item) => item.split(';')[0]).join('; ');
  return { cookie, principal: createUserPrincipal({ ...user, role: 'owner' }) };
}

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-nextstian-page-trash-123';
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  resetAuthCache();
  resetRateLimitsForTests();
  await resetDbForTests({ dataDir: 'memory://' });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('recycle bin routes', () => {
  it('serves the list, preview, restore and purge with the caller principal', async () => {
    const owner = await setupOwner();
    const page = await docs.createDoc(owner.principal, { space: 'main', path: 'gone.mdx', title: 'Gone', content: 'bye\n' });
    const deleted = await docs.deleteDoc(owner.principal, { space: 'main', path: page.path, expectedVersion: page.version });
    const id = page.docId;

    expect((await trashRoute(request('/api/spaces/main/trash'), params({ slug: 'main' }))).status).toBe(401);
    expect((await itemRoute(request(`/api/spaces/main/trash/${id}`), params({ slug: 'main', id }))).status).toBe(401);

    const listed = await trashRoute(request('/api/spaces/main/trash', { cookie: owner.cookie }), params({ slug: 'main' }));
    expect(listed.status).toBe(200);
    expect(listed.headers.get('cache-control')).toBe('private, no-store');
    const body = await listed.json();
    expect(body).toMatchObject({ canPurge: true, items: [{ docId: id, path: 'gone.mdx', version: deleted.version }] });

    const preview = await itemRoute(request(`/api/spaces/main/trash/${id}`, { cookie: owner.cookie }), params({ slug: 'main', id }));
    expect((await preview.json()).content).toContain('bye');

    const readKey = await issueKey(owner.principal, { name: 'Reader', scopes: ['read'], pathPrefixes: ['*'], spaceSlugs: ['main'] });
    expect((await trashRoute(request('/api/spaces/main/trash', { bearer: readKey.token }), params({ slug: 'main' }))).status).toBe(403);
    const adminKey = await issueKey(owner.principal, { name: 'Admin', scopes: ['read', 'write', 'delete', 'admin'], pathPrefixes: ['*'], writeMode: 'direct', spaceSlugs: ['main'] });
    const purgeByKey = await purgeRoute(
      request(`/api/spaces/main/trash/${id}`, { method: 'DELETE', bearer: adminKey.token, body: { confirmPath: 'gone.mdx' } }),
      params({ slug: 'main', id }),
    );
    expect(purgeByKey.status).toBe(403);

    const unconfirmed = await purgeRoute(
      request(`/api/spaces/main/trash/${id}`, { method: 'DELETE', cookie: owner.cookie, body: {} }),
      params({ slug: 'main', id }),
    );
    expect(unconfirmed.status).toBe(409);
    expect((await unconfirmed.json()).error).toBe('confirmation_required');

    const restored = await restoreRoute(
      request(`/api/spaces/main/trash/${id}/restore`, { method: 'POST', cookie: owner.cookie }),
      params({ slug: 'main', id }),
    );
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ path: 'gone.mdx', docId: id });

    const again = await docs.deleteDoc(owner.principal, { space: 'main', path: 'gone.mdx' });
    expect(again.deleted).toBe(true);
    const purged = await purgeRoute(
      request(`/api/spaces/main/trash/${id}`, { method: 'DELETE', cookie: owner.cookie, body: { confirmPath: 'gone.mdx' } }),
      params({ slug: 'main', id }),
    );
    expect(purged.status).toBe(200);
    const missing = await itemRoute(request(`/api/spaces/main/trash/${id}`, { cookie: owner.cookie }), params({ slug: 'main', id }));
    expect(missing.status).toBe(404);
  });
});
