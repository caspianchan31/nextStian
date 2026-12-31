import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GET as readPageRoute, POST as createPageRoute, PUT as savePageRoute } from '@/app/api/admin/doc/route';
import { POST as createInvitationRoute } from '@/app/api/admin/invitations/route';
import { PATCH as changeMemberRoute, POST as addMemberRoute } from '@/app/api/admin/spaces/[slug]/members/route';
import { POST as createSpaceRoute } from '@/app/api/admin/spaces/route';
import { POST as inviteRoute } from '@/app/api/auth/invite/route';
import { POST as setupRoute } from '@/app/api/auth/setup/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { closeDb, ensureDbReady, resetDbForTests, schema } from '@/lib/db';

const ORIGIN = 'http://127.0.0.1:3000';
const SETUP_TOKEN = 'add-member-test-setup-token';
const PASSWORD = 'StrongPassword123!';
const ENV = {
  BETTER_AUTH_SECRET: 'add-member-test-secret-nextstian-0000000000000',
  NEXTSTIAN_SETUP_TOKEN: SETUP_TOKEN,
  NEXTSTIAN_SKIP_STARTER_SEED: '1',
};
const saved: Record<string, string | undefined> = {};
let ownerCookie = '';
let spaceId = '';
let member = { id: '', cookie: '' };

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

const team = () => ({ params: Promise.resolve({ slug: 'team' }) });
const addMember = (body: Record<string, unknown>) =>
  addMemberRoute(request('/api/admin/spaces/team/members', 'POST', ownerCookie, body), team());
const changeMember = (body: Record<string, unknown>) =>
  changeMemberRoute(request('/api/admin/spaces/team/members', 'PATCH', ownerCookie, body), team());
const createPage = (cookie: string, path: string) =>
  createPageRoute(request('/api/admin/doc', 'POST', cookie, { space: 'team', path, title: '新页面', content: '正文' }));

async function teamRole(userId: string) {
  const db = await ensureDbReady();
  const grants = await db.select().from(schema.spaceMemberGrants).where(eq(schema.spaceMemberGrants.userId, userId));
  return grants.find((grant) => grant.spaceId === spaceId)?.role ?? null;
}

beforeEach(async () => {
  for (const [key, value] of Object.entries(ENV)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  resetAuthCache();
  resetRateLimitsForTests();
  await resetDbForTests({ dataDir: 'memory://' });
  const setup = await setupRoute(
    request('/api/auth/setup', 'POST', '', {
      setupToken: SETUP_TOKEN,
      email: 'owner@example.com',
      name: 'Owner',
      password: PASSWORD,
    }),
  );
  ownerCookie = cookieOf(setup);
  const space = await createSpaceRoute(request('/api/admin/spaces', 'POST', ownerCookie, { slug: 'team', name: 'Team' }));
  expect(space.status).toBe(201);
  spaceId = (await space.json()).space.id;
  expect((await createPage(ownerCookie, 'guide.mdx')).status).toBe(201);

  const invitation = await createInvitationRoute(request('/api/admin/invitations', 'POST', ownerCookie, {}));
  const { token } = await invitation.json();
  const accepted = await inviteRoute(
    request('/api/auth/invite', 'POST', '', { token, email: 'member@example.com', name: 'Member', password: PASSWORD }),
  );
  expect(accepted.status).toBe(201);
  member = { id: (await accepted.json()).user.id, cookie: cookieOf(accepted) };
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

describe('adding an existing account to a space', () => {
  it('lets a member added as read-only read but not change pages', async () => {
    expect((await addMember({ userId: member.id, role: 'viewer' })).status).toBe(201);
    expect(await teamRole(member.id)).toBe('viewer');

    expect((await readPageRoute(request('/api/admin/doc?space=team&path=guide.mdx', 'GET', member.cookie))).status).toBe(200);
    expect((await createPage(member.cookie, 'mine.mdx')).status).toBe(403);
    const save = await savePageRoute(
      request('/api/admin/doc', 'PUT', member.cookie, { space: 'team', path: 'guide.mdx', content: '改过', expectedVersion: 1 }),
    );
    expect(save.status).toBe(403);
  });

  it('lets a member edit when editing is chosen', async () => {
    expect((await addMember({ email: 'member@example.com', role: 'editor' })).status).toBe(201);
    expect((await createPage(member.cookie, 'mine.mdx')).status).toBe(201);
  });

  it('refuses a request without a role instead of picking one', async () => {
    expect((await addMember({ userId: member.id })).status).toBe(400);
    expect(await teamRole(member.id)).toBeNull();
  });

  it('keeps an existing member at their role when they are added again', async () => {
    expect((await addMember({ userId: member.id, role: 'editor' })).status).toBe(201);
    expect((await addMember({ userId: member.id, role: 'viewer' })).status).toBe(409);
    expect(await teamRole(member.id)).toBe('editor');
  });

  it('changes an existing role only when a role is given', async () => {
    expect((await addMember({ userId: member.id, role: 'editor' })).status).toBe(201);
    expect((await changeMember({ userId: member.id })).status).toBe(400);
    expect(await teamRole(member.id)).toBe('editor');
  });
});
