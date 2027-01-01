import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DELETE as deletePageRoute, GET as readPageRoute, POST as createPageRoute, PUT as savePageRoute } from '@/app/api/admin/doc/route';
import { POST as createInvitationRoute } from '@/app/api/admin/invitations/route';
import { POST as inviteRoute } from '@/app/api/auth/invite/route';
import { POST as setupRoute } from '@/app/api/auth/setup/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';

const ORIGIN = 'http://127.0.0.1:3000';
const SETUP_TOKEN = 'invite-access-test-setup-token';
const PASSWORD = 'StrongPassword123!';
const ENV = {
  BETTER_AUTH_SECRET: 'invite-access-test-secret-nextstian-000000000000',
  NEXTSTIAN_SETUP_TOKEN: SETUP_TOKEN,
  NEXTSTIAN_SKIP_STARTER_SEED: '1',
};
const saved: Record<string, string | undefined> = {};
let ownerCookie = '';

function request(url: string, method: string, cookie: string, body?: unknown) {
  const headers: Record<string, string> = { host: '127.0.0.1:3000', cookie, origin: ORIGIN };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`${ORIGIN}${url}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

const cookieOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((item) => item.split(';')[0])
    .join('; ');

const invite = (body: Record<string, unknown>) =>
  createInvitationRoute(request('/api/admin/invitations', 'POST', ownerCookie, body));

async function accept(token: string, email: string) {
  const response = await inviteRoute(
    request('/api/auth/invite', 'POST', '', { token, email, name: 'Invitee', password: PASSWORD }),
  );
  expect(response.status).toBe(201);
  const { user } = await response.json();
  const db = await ensureDbReady();
  const grants = await db.select().from(schema.spaceMemberGrants).where(eq(schema.spaceMemberGrants.userId, user.id));
  return {
    cookie: cookieOf(response),
    grants: grants.map((grant) => ({ spaceId: grant.spaceId, role: grant.role })),
  };
}

async function inviteAndAccept(body: Record<string, unknown>) {
  const response = await invite(body);
  expect(response.status).toBe(200);
  const { token, invitation } = await response.json();
  return { invitation, ...(await accept(token, 'invitee@example.com')) };
}

const mainGrant = (role: string) => [{ spaceId: DEFAULT_SPACE_ID, role }];

const createPage = (cookie: string, path: string) =>
  createPageRoute(request('/api/admin/doc', 'POST', cookie, { space: 'main', path, title: '新页面', content: '正文' }));

beforeEach(async () => {
  for (const [key, value] of Object.entries(ENV)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  resetAuthCache();
  resetRateLimitsForTests();
  await resetDbForTests({ dataDir: 'memory://' });
  const response = await setupRoute(
    request('/api/auth/setup', 'POST', '', {
      setupToken: SETUP_TOKEN,
      email: 'owner@example.com',
      name: 'Owner',
      password: PASSWORD,
    }),
  );
  ownerCookie = cookieOf(response);
  expect((await createPage(ownerCookie, 'guide.mdx')).status).toBe(201);
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

afterAll(async () => {
  await closeDb();
});

describe('access granted by an invitation', () => {
  it('lets an invitee read but not change pages when no option is given', async () => {
    const { cookie, grants, invitation } = await inviteAndAccept({});
    expect(invitation).toMatchObject({ role: 'member', spaceRole: 'viewer' });
    expect(grants).toEqual(mainGrant('viewer'));

    expect((await readPageRoute(request('/api/admin/doc?space=main&path=guide.mdx', 'GET', cookie))).status).toBe(200);
    const writes = [
      createPage(cookie, 'mine.mdx'),
      savePageRoute(
        request('/api/admin/doc', 'PUT', cookie, { space: 'main', path: 'guide.mdx', content: '改过', expectedVersion: 1 }),
      ),
      deletePageRoute(request('/api/admin/doc?space=main&path=guide.mdx&expectedVersion=1', 'DELETE', cookie)),
    ];
    for (const response of await Promise.all(writes)) expect(response.status).toBe(403);
  });

  it('lets an invitee edit when the invitation says so', async () => {
    const { cookie, grants } = await inviteAndAccept({ role: 'member', spaceRole: 'editor' });
    expect(grants).toEqual(mainGrant('editor'));
    expect((await createPage(cookie, 'mine.mdx')).status).toBe(201);
  });

  it('keeps editor access for invitations issued before the space role was stored', async () => {
    const { token } = await (await invite({})).json();
    const db = await ensureDbReady();
    await db.update(schema.invitations).set({ spaceRole: null });
    expect((await accept(token, 'invitee@example.com')).grants).toEqual(mainGrant('editor'));
  });

  it('still makes an invited site admin a main space admin', async () => {
    expect((await inviteAndAccept({ role: 'admin' })).grants).toEqual(mainGrant('admin'));
  });

  it('records the invitee joining main in the space log', async () => {
    await inviteAndAccept({ role: 'member', spaceRole: 'editor' });
    const db = await ensureDbReady();
    const events = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.eventType, 'member.added'));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ spaceId: DEFAULT_SPACE_ID, actorName: 'Invitee', targetType: 'user' });
    expect(events[0]?.metadata).toMatchObject({ role: 'editor', via: 'invitation' });
  });

  it.each([
    ['an unknown space role', { spaceRole: 'owner' }],
    ['a non-string space role', { spaceRole: null }],
    ['a space role on an admin invitation', { role: 'admin', spaceRole: 'viewer' }],
  ])('rejects %s', async (_name, body) => {
    expect((await invite(body)).status).toBe(400);
  });
});
