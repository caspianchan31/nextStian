import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DELETE as revokeKeyRoute,
  PATCH as patchKeyRoute,
  POST as issueKeyRoute,
  PUT as updateKeyRoute,
} from '@/app/api/admin/keys/route';
import { POST as createSpaceRoute } from '@/app/api/admin/spaces/route';
import { POST as postSetupRoute } from '@/app/api/auth/setup/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { verifyToken } from '@/lib/auth/keys';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { allowedPathPrefixes } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, getDb, resetDbForTests, schema } from '@/lib/db';

const ORIGIN = 'http://127.0.0.1:3000';

let cookie = '';
let teamId = '';
let opsId = '';

function request(path: string, body: unknown, method = 'POST') {
  const headers = new Headers({ host: '127.0.0.1:3000', 'content-type': 'application/json' });
  if (cookie) headers.set('cookie', cookie);
  return new Request(`${ORIGIN}${path}`, { method, headers, body: JSON.stringify(body) });
}

async function createSpace(slug: string) {
  const response = await createSpaceRoute(request('/api/admin/spaces', { slug, name: slug, visibility: 'private' }));
  expect(response.status).toBe(201);
  return (await response.json()).space.id as string;
}

const grant = (spaceIds: string[], pathPrefixes: string[], name = 'agent') => ({
  name,
  scopes: ['read'],
  spaceIds,
  pathPrefixes,
});

const issue = (spaceIds: string[], pathPrefixes: string[]) =>
  issueKeyRoute(request('/api/admin/keys', grant(spaceIds, pathPrefixes)));

const update = (id: string, spaceIds: string[], pathPrefixes: string[], name?: string) =>
  updateKeyRoute(request('/api/admin/keys', { id, ...grant(spaceIds, pathPrefixes, name) }, 'PUT'));

async function issued(spaceIds: string[], pathPrefixes: string[]) {
  const response = await issue(spaceIds, pathPrefixes);
  expect(response.status, `${pathPrefixes}`).toBe(200);
  return (await response.json()) as { token: string; key: { id: string } };
}

async function expectUncovered(response: Response, slugs: string[]) {
  expect(response.status).toBe(400);
  const body = await response.json();
  expect(body).toMatchObject({ error: 'bad_request', spacesWithoutPaths: slugs });
  for (const slug of slugs) expect(body.message).toContain(`"${slug}/*"`);
}

beforeEach(async () => {
  vi.stubEnv('BETTER_AUTH_SECRET', 'key-space-paths-test-secret-nextstian-0001');
  vi.stubEnv('BETTER_AUTH_URL', ORIGIN);
  vi.stubEnv('NEXTSTIAN_SETUP_TOKEN', 'setup-token-for-key-paths');
  vi.stubEnv('NEXTSTIAN_ALLOWED_HOSTS', '127.0.0.1:3000,localhost:3000');
  resetAuthCache();
  resetRateLimitsForTests();
  await resetDbForTests();
  cookie = '';
  const setup = await postSetupRoute(
    request('/api/auth/setup', {
      setupToken: 'setup-token-for-key-paths',
      email: 'owner@example.com',
      name: 'Owner',
      password: 'OwnerPassword123!',
    }),
  );
  expect(setup.status).toBe(201);
  cookie = setup.headers
    .getSetCookie()
    .map((item) => item.split(';')[0])
    .join('; ');
  teamId = await createSpace('team');
  opsId = await createSpace('ops');
});

afterAll(async () => {
  await closeDb();
  vi.unstubAllEnvs();
});

describe('every space of a key needs a path', () => {
  it('refuses to issue a key that could not read one of its spaces', async () => {
    await expectUncovered(await issue([DEFAULT_SPACE_ID, teamId], ['team/*']), ['main']);
    await expectUncovered(await issue([DEFAULT_SPACE_ID, teamId, opsId], ['team/docs/*']), ['main', 'ops']);
    expect(await getDb().select().from(schema.apiKeys)).toEqual([]);
  });

  it('refuses an edit that adds or narrows away a space, and leaves the key as it was', async () => {
    const { token, key } = await issued([teamId], ['team/*']);
    await expectUncovered(await update(key.id, [teamId, DEFAULT_SPACE_ID], ['team/*']), ['main']);
    expect((await verifyToken(token))?.spaceIds).toEqual([teamId]);

    const both = await issued([DEFAULT_SPACE_ID, teamId], ['*']);
    await expectUncovered(await update(both.key.id, [DEFAULT_SPACE_ID, teamId], ['main/guides/*']), ['team']);
  });

  it('keeps accepting grants that reach every space', async () => {
    const cases: Array<[string[], string[]]> = [
      [[DEFAULT_SPACE_ID, teamId], ['*']],
      [[DEFAULT_SPACE_ID, teamId], ['content/docs/*']],
      [[DEFAULT_SPACE_ID, teamId], ['main/*', 'team/*']],
      [[DEFAULT_SPACE_ID, teamId], ['main/guides/*', 'team/specs/*']],
      [[DEFAULT_SPACE_ID, teamId], ['team/specs/*', '*']],
      [[teamId], ['guides/*']],
      [[DEFAULT_SPACE_ID], ['team/*']],
    ];
    for (const [spaceIds, pathPrefixes] of cases) {
      const { token } = await issued(spaceIds, pathPrefixes);
      const principal = (await verifyToken(token))!;
      for (const spaceId of spaceIds) expect(allowedPathPrefixes(principal, spaceId), `${pathPrefixes}`).not.toEqual([]);
    }
  });

  it('does not lock up a key that already has an unreachable space', async () => {
    const { key } = await issued([DEFAULT_SPACE_ID, teamId], ['*']);
    await getDb()
      .update(schema.apiKeys)
      .set({ pathPrefixes: [`space:${teamId}:`] })
      .where(eq(schema.apiKeys.id, key.id));

    expect((await update(key.id, [DEFAULT_SPACE_ID, teamId], ['team/*'], 'renamed')).status).toBe(200);
    await expectUncovered(await update(key.id, [DEFAULT_SPACE_ID, teamId, opsId], ['team/*']), ['main', 'ops']);
    await expectUncovered(await update(key.id, [DEFAULT_SPACE_ID, teamId], ['team/docs/*']), ['main']);

    const rotated = await patchKeyRoute(request('/api/admin/keys', { action: 'rotate', id: key.id }, 'PATCH'));
    expect(rotated.status).toBe(200);
    const revoked = await revokeKeyRoute(request('/api/admin/keys', { id: key.id }, 'DELETE'));
    expect(revoked.status).toBe(200);
  });
});
