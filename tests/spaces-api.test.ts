import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POST as createInvitationRoute } from '@/app/api/admin/invitations/route';
import {
  DELETE as revokeKeyRoute,
  GET as listKeysRoute,
  POST as issueKeyRoute,
} from '@/app/api/admin/keys/route';
import {
  DELETE as deleteSpaceMemberRoute,
  GET as listSpaceMembersRoute,
  PATCH as patchSpaceMemberRoute,
  POST as addSpaceMemberRoute,
} from '@/app/api/admin/spaces/[slug]/members/route';
import {
  DELETE as deleteSpaceRoute,
  GET as getSpaceRoute,
  PATCH as patchSpaceRoute,
} from '@/app/api/admin/spaces/[slug]/route';
import {
  GET as listSpacesRoute,
  POST as createSpaceRoute,
} from '@/app/api/admin/spaces/route';
import { DELETE as deleteUserRoute, PATCH as patchUserRoute } from '@/app/api/admin/users/route';
import { POST as postInviteRoute } from '@/app/api/auth/invite/route';
import { POST as postSetupRoute } from '@/app/api/auth/setup/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { verifyToken } from '@/lib/auth/keys';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { createUserPrincipal, intersectSpaceKeyScopes } from '@/lib/auth/types';
import {
  closeDb,
  DEFAULT_SPACE_ID,
  getDb,
  getDbDriver,
  resetDbForTests,
  schema,
  type AppDbOrTx,
} from '@/lib/db';
import { DocsError } from '@/lib/errors';
import { addSpaceMember, removeSpaceMember } from '@/lib/spaces/service';

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'NEXTSTIAN_SETUP_TOKEN',
  'NEXTSTIAN_ALLOWED_HOSTS',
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

async function waitForSpaceLockWaiters(
  executor: AppDbOrTx,
  holderTransactionId: number,
  expected: number,
): Promise<void> {
  // PostgreSQL exposes a row-lock waiter as an ungranted transactionid lock. Bind the probe to the
  // holder transaction so unrelated locks in the shared CI database cannot satisfy the barrier.
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await executor.execute(sql`
      SELECT count(DISTINCT waiting.pid)::int AS transactionid_waiters
      FROM pg_locks AS waiting
      INNER JOIN pg_stat_activity AS backend ON backend.pid = waiting.pid
      WHERE waiting.granted = false
        AND waiting.locktype = 'transactionid'
        AND waiting.transactionid = ${holderTransactionId}
        AND backend.wait_event_type = 'Lock'
        AND backend.wait_event = 'transactionid'
    `);
    const rows = (result as unknown as { rows?: Array<{ transactionid_waiters?: number | string }> })
      .rows ?? [];
    if (Number(rows[0]?.transactionid_waiters ?? 0) >= expected) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${expected} holder transactionid waiter(s)`);
}

async function setupOwner() {
  process.env.NEXTSTIAN_SETUP_TOKEN = 'spaces-test-setup-token-24-chars-ok';
  const res = await postSetupRoute(
    makeRequest('/api/auth/setup', {
      body: {
        setupToken: 'spaces-test-setup-token-24-chars-ok',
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

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.BETTER_AUTH_SECRET = 'test-better-auth-secret-nextstian-v03-wave2a-888888';
  resetAuthCache();
  resetRateLimitsForTests();
  await resetDbForTests({ dataDir: 'memory://' });
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  resetAuthCache();
  resetRateLimitsForTests();
});

afterAll(async () => {
  await closeDb();
});

describe('v0.3 Wave 2A: setup & invite main space auto-membership', () => {
  it('adds initial owner to space_main as owner, and adds invited admin/member to space_main only (never private spaces)', async () => {
    const owner = await setupOwner();
    const db = getDb();

    // Owner was transactionally added to space_main as 'owner'
    const ownerMainMembership = await db
      .select()
      .from(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID),
          eq(schema.spaceMembers.userId, owner.user.id),
        ),
      );
    expect(ownerMainMembership).toHaveLength(1);
    expect(ownerMainMembership[0].role).toBe('owner');

    // Create a private space before inviting users
    const privRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'secret-lab', name: 'Secret Lab' },
      }),
    );
    expect(privRes.status).toBe(201);
    const privSpace = (await privRes.json()).space;

    // Invite a site admin and a site member
    const admin = await inviteUser(owner.cookie, {
      email: 'admin@example.com',
      name: 'Team Admin',
      role: 'admin',
    });
    const member = await inviteUser(owner.cookie, {
      email: 'member@example.com',
      name: 'Team Member',
      role: 'member',
    });

    // Verify space_main memberships: admin -> admin, member -> viewer
    const adminMain = await db
      .select()
      .from(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID),
          eq(schema.spaceMembers.userId, admin.user.id),
        ),
      );
    expect(adminMain).toHaveLength(1);
    expect(adminMain[0].role).toBe('admin');

    const memberMain = await db
      .select()
      .from(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID),
          eq(schema.spaceMembers.userId, member.user.id),
        ),
      );
    expect(memberMain).toHaveLength(1);
    expect(memberMain[0].role).toBe('viewer');

    // Verify neither admin nor member was auto-added to the private space
    const privMembers = await db
      .select()
      .from(schema.spaceMembers)
      .where(eq(schema.spaceMembers.spaceId, privSpace.id));
    expect(privMembers.map((m) => m.userId)).toEqual([owner.user.id]);
  });
});

describe('v0.3 Wave 2A: space CRUD, slug validation, sorting & version bumping', () => {
  it('creates spaces with secure defaults, rejects invalid/reserved/duplicate slugs & NUL bytes, and bumps version on visibility/MCP changes', async () => {
    const owner = await setupOwner();
    const admin = await inviteUser(owner.cookie, {
      email: 'admin@example.com',
      name: 'Site Admin',
      role: 'admin',
    });
    const member = await inviteUser(owner.cookie, {
      email: 'member@example.com',
      name: 'Regular Member',
      role: 'member',
    });

    // Regular member cannot create a space (403)
    const memberCreate = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: member.cookie,
        body: { slug: 'member-space', name: 'Member Space' },
      }),
    );
    expect(memberCreate.status).toBe(403);

    // Invalid slugs and reserved words -> 400
    for (const badSlug of [
      '',
      'UPPERCASE',
      '-leading-hyphen',
      'bad_underscore',
      'a'.repeat(64),
      'api',
      'spaces',
      'docs',
      'edit',
      'keys',
      'admin',
      'login',
      'setup',
      'invite',
      'playground',
      'llms.txt',
      'llms-full.txt',
      'bad\0slug',
    ]) {
      const res = await createSpaceRoute(
        makeRequest('/api/admin/spaces', {
          cookie: owner.cookie,
          body: { slug: badSlug, name: 'Bad Slug Test' },
        }),
      );
      expect(res.status, `expected 400 for slug "${badSlug}"`).toBe(400);
    }

    // NUL byte and overlong name/description -> 400
    const nulName = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'valid-slug', name: 'Bad\0Name' },
      }),
    );
    expect(nulName.status).toBe(400);

    const longName = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'valid-slug', name: 'x'.repeat(81) },
      }),
    );
    expect(longName.status).toBe(400);

    const longDesc = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'valid-slug', name: 'Valid', description: 'd'.repeat(301) },
      }),
    );
    expect(longDesc.status).toBe(400);

    // Site admin creates a private space with defaults
    const createRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: admin.cookie,
        body: { slug: 'zeta-eng', name: 'Zeta Engineering', description: 'Internal specs' },
      }),
    );
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get('cache-control')).toBe('private, no-store');
    const created = (await createRes.json()).space;
    expect(created).toMatchObject({
      slug: 'zeta-eng',
      name: 'Zeta Engineering',
      description: 'Internal specs',
      visibility: 'private',
      allowMcpWrite: true,
      createdBy: admin.user.id,
      version: 1,
      docCount: 0,
      memberCount: 1,
      myRole: 'owner',
      canManage: true,
    });

    // Duplicate slug -> 409 already_exists
    const dupRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'zeta-eng', name: 'Duplicate' },
      }),
    );
    expect(dupRes.status).toBe(409);
    expect((await dupRes.json()).error).toBe('already_exists');

    // Create a public and an internal space to verify sorting (main first, then alpha by slug)
    const pubRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'alpha-public', name: 'Alpha Public', visibility: 'public' },
      }),
    );
    expect(pubRes.status).toBe(201);

    const intRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'beta-internal', name: 'Beta Internal', visibility: 'internal' },
      }),
    );
    expect(intRes.status).toBe(201);

    // Anonymous only sees public spaces (main, alpha-public) with Cache-Control: no-store
    const anonListRes = await listSpacesRoute(makeRequest('/api/admin/spaces'));
    expect(anonListRes.status).toBe(200);
    expect(anonListRes.headers.get('cache-control')).toBe('no-store');
    const anonSpaces = (await anonListRes.json()).spaces as Array<{ slug: string }>;
    expect(anonSpaces.map((s) => s.slug)).toEqual(['main', 'alpha-public']);

    // Member sees main, alpha-public, beta-internal (NOT private zeta-eng)
    const memberListRes = await listSpacesRoute(
      makeRequest('/api/admin/spaces', { cookie: member.cookie }),
    );
    expect(memberListRes.status).toBe(200);
    expect(memberListRes.headers.get('cache-control')).toBe('private, no-store');
    const memberSpaces = (await memberListRes.json()).spaces as Array<{ slug: string }>;
    expect(memberSpaces.map((s) => s.slug)).toEqual(['main', 'alpha-public', 'beta-internal']);

    // Site owner sees ALL spaces (including admin's private zeta-eng) with main first
    const ownerListRes = await listSpacesRoute(
      makeRequest('/api/admin/spaces', { cookie: owner.cookie }),
    );
    const ownerSpaces = (await ownerListRes.json()).spaces as Array<{
      slug: string;
      myRole: string | null;
      canManage: boolean;
    }>;
    expect(ownerSpaces.map((s) => s.slug)).toEqual([
      'main',
      'alpha-public',
      'beta-internal',
      'zeta-eng',
    ]);
    expect(ownerSpaces.every((s) => s.myRole === 'owner' && s.canManage)).toBe(true);

    // PATCH name only -> version stays 1
    const patchNameRes = await patchSpaceRoute(
      makeRequest('/api/admin/spaces/zeta-eng', {
        method: 'PATCH',
        cookie: admin.cookie,
        body: { name: 'Zeta Engineering Renamed' },
      }),
      slugContext('zeta-eng'),
    );
    expect(patchNameRes.status).toBe(200);
    expect((await patchNameRes.json()).space.version).toBe(1);

    // PATCH allowMcpWrite -> bumps spaces.version AND space_stats.version
    const patchMcpRes = await patchSpaceRoute(
      makeRequest('/api/admin/spaces/zeta-eng', {
        method: 'PATCH',
        cookie: admin.cookie,
        body: { allowMcpWrite: false },
      }),
      slugContext('zeta-eng'),
    );
    expect(patchMcpRes.status).toBe(200);
    const afterMcp = (await patchMcpRes.json()).space;
    expect(afterMcp.allowMcpWrite).toBe(false);
    expect(afterMcp.version).toBe(2);

    const db = getDb();
    const [statsRow] = await db
      .select()
      .from(schema.spaceStats)
      .where(eq(schema.spaceStats.spaceId, created.id));
    expect(statsRow.version).toBe(2);

    // PATCH visibility -> bumps both versions again
    const patchVisRes = await patchSpaceRoute(
      makeRequest('/api/admin/spaces/zeta-eng', {
        method: 'PATCH',
        cookie: admin.cookie,
        body: { visibility: 'internal' },
      }),
      slugContext('zeta-eng'),
    );
    expect(patchVisRes.status).toBe(200);
    expect((await patchVisRes.json()).space.version).toBe(3);

    const [statsRow2] = await db
      .select()
      .from(schema.spaceStats)
      .where(eq(schema.spaceStats.spaceId, created.id));
    expect(statsRow2.version).toBe(3);
  });
});

describe('v0.3 Wave 2A: unified 404 isolation for private spaces across all endpoints', () => {
  it('returns 404 for anonymous and non-member users (including non-member site admin) across GET/PATCH/DELETE space and /members', async () => {
    const owner = await setupOwner();
    const otherAdmin = await inviteUser(owner.cookie, {
      email: 'other-admin@example.com',
      name: 'Other Admin',
      role: 'admin',
    });
    const outsider = await inviteUser(owner.cookie, {
      email: 'outsider@example.com',
      name: 'Outsider',
      role: 'member',
    });

    // Owner creates a private space (neither otherAdmin nor outsider is a member)
    const createRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'vault', name: 'Secret Vault', visibility: 'private' },
      }),
    );
    expect(createRes.status).toBe(201);

    // Check anonymous, non-member site admin, and non-member regular member
    const callers: Array<{ label: string; cookie?: string }> = [
      { label: 'anonymous', cookie: undefined },
      { label: 'non-member site admin', cookie: otherAdmin.cookie },
      { label: 'non-member regular member', cookie: outsider.cookie },
    ];

    for (const caller of callers) {
      const getRes = await getSpaceRoute(
        makeRequest('/api/admin/spaces/vault', { cookie: caller.cookie }),
        slugContext('vault'),
      );
      expect(getRes.status, `${caller.label} GET space`).toBe(404);
      expect(getRes.headers.get('cache-control')).toBe('private, no-store');

      const patchRes = await patchSpaceRoute(
        makeRequest('/api/admin/spaces/vault', {
          method: 'PATCH',
          cookie: caller.cookie,
          body: { name: 'Hacked' },
        }),
        slugContext('vault'),
      );
      expect(patchRes.status, `${caller.label} PATCH space`).toBe(404);

      const deleteRes = await deleteSpaceRoute(
        makeRequest('/api/admin/spaces/vault', {
          method: 'DELETE',
          cookie: caller.cookie,
        }),
        slugContext('vault'),
      );
      expect(deleteRes.status, `${caller.label} DELETE space`).toBe(404);

      const getMembersRes = await listSpaceMembersRoute(
        makeRequest('/api/admin/spaces/vault/members', { cookie: caller.cookie }),
        slugContext('vault'),
      );
      expect(getMembersRes.status, `${caller.label} GET members`).toBe(404);

      const addMemberRes = await addSpaceMemberRoute(
        makeRequest('/api/admin/spaces/vault/members', {
          cookie: caller.cookie,
          body: { userId: outsider.user.id, role: 'viewer' },
        }),
        slugContext('vault'),
      );
      expect(addMemberRes.status, `${caller.label} POST members`).toBe(404);

      const patchMemberRes = await patchSpaceMemberRoute(
        makeRequest('/api/admin/spaces/vault/members', {
          method: 'PATCH',
          cookie: caller.cookie,
          body: { userId: owner.user.id, role: 'viewer' },
        }),
        slugContext('vault'),
      );
      expect(patchMemberRes.status, `${caller.label} PATCH members`).toBe(404);

      const delMemberRes = await deleteSpaceMemberRoute(
        makeRequest('/api/admin/spaces/vault/members', {
          method: 'DELETE',
          cookie: caller.cookie,
          body: { userId: owner.user.id },
        }),
        slugContext('vault'),
      );
      expect(delMemberRes.status, `${caller.label} DELETE members`).toBe(404);
    }

    // Cross-origin write is rejected by assertTrustedRequest -> 403
    const csrfRes = await patchSpaceRoute(
      makeRequest('/api/admin/spaces/main', {
        method: 'PATCH',
        cookie: owner.cookie,
        headers: { origin: 'https://evil.example.com' },
        body: { name: 'CSRF' },
      }),
      slugContext('main'),
    );
    expect(csrfRes.status).toBe(403);

    // Anonymous accessing write endpoint on public `main` gets 401 (readable space, unauthenticated)
    const anonPatchMain = await patchSpaceRoute(
      makeRequest('/api/admin/spaces/main', {
        method: 'PATCH',
        body: { name: 'Anon Edit' },
      }),
      slugContext('main'),
    );
    expect(anonPatchMain.status).toBe(401);
  });
});

describe('v0.3 Wave 2A: member RBAC, anti-escalation & last active owner protection', () => {
  it('enforces role hierarchy (space admin vs owner, site owner global governance) and protects last active space owner', async () => {
    const siteOwner = await setupOwner();
    const spaceCreator = await inviteUser(siteOwner.cookie, {
      email: 'creator@example.com',
      name: 'Space Creator',
      role: 'admin',
    });
    const spaceAdmin = await inviteUser(siteOwner.cookie, {
      email: 'space-admin@example.com',
      name: 'Space Admin',
      role: 'member',
    });
    const alice = await inviteUser(siteOwner.cookie, {
      email: 'alice@example.com',
      name: 'Alice',
      role: 'member',
    });
    const bob = await inviteUser(siteOwner.cookie, {
      email: 'bob@example.com',
      name: 'Bob',
      role: 'member',
    });
    const disabledUser = await inviteUser(siteOwner.cookie, {
      email: 'disabled@example.com',
      name: 'Disabled User',
      role: 'member',
    });

    // Disable disabledUser
    const disableRes = await patchUserRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: siteOwner.cookie,
        body: { id: disabledUser.user.id, action: 'disable' },
      }),
    );
    expect(disableRes.status).toBe(200);

    // spaceCreator (site admin) creates private space `eng` -> becomes space owner
    const createRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: spaceCreator.cookie,
        body: { slug: 'eng', name: 'Engineering' },
      }),
    );
    expect(createRes.status).toBe(201);
    const engSpace = (await createRes.json()).space;

    // Site owner is NOT in space_members of `eng`, yet has full global governance!
    const ownerMembersRes = await listSpaceMembersRoute(
      makeRequest('/api/admin/spaces/eng/members', { cookie: siteOwner.cookie }),
      slugContext('eng'),
    );
    expect(ownerMembersRes.status).toBe(200);
    const initialList = await ownerMembersRes.json();
    expect(initialList.members).toHaveLength(1);
    expect(initialList.members[0].userId).toBe(spaceCreator.user.id);
    // availableUsers excludes existing members AND disabled users
    const availIds = (initialList.availableUsers as Array<{ id: string }>).map((u) => u.id);
    expect(availIds).toContain(spaceAdmin.user.id);
    expect(availIds).toContain(alice.user.id);
    expect(availIds).toContain(bob.user.id);
    expect(availIds).not.toContain(spaceCreator.user.id);
    expect(availIds).not.toContain(disabledUser.user.id);

    // Cannot add a disabled user (400)
    const addDisabledRes = await addSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        cookie: spaceCreator.cookie,
        body: { userId: disabledUser.user.id, role: 'viewer' },
      }),
      slugContext('eng'),
    );
    expect(addDisabledRes.status).toBe(400);

    // Space owner adds spaceAdmin as 'admin' by email
    const addAdminRes = await addSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        cookie: spaceCreator.cookie,
        body: { email: 'space-admin@example.com', role: 'admin' },
      }),
      slugContext('eng'),
    );
    expect(addAdminRes.status).toBe(201);
    expect((await addAdminRes.json()).member).toMatchObject({
      userId: spaceAdmin.user.id,
      role: 'admin',
      isSiteOwner: false,
    });

    // Adding same user again -> 409 already_exists
    const dupAddRes = await addSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        cookie: spaceCreator.cookie,
        body: { userId: spaceAdmin.user.id, role: 'viewer' },
      }),
      slugContext('eng'),
    );
    expect(dupAddRes.status).toBe(409);

    // Space admin CAN add editor & viewer
    const addAliceRes = await addSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        cookie: spaceAdmin.cookie,
        body: { userId: alice.user.id, role: 'editor' },
      }),
      slugContext('eng'),
    );
    expect(addAliceRes.status).toBe(201);

    // Space admin CAN change editor -> viewer
    const demoteAliceRes = await patchSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        method: 'PATCH',
        cookie: spaceAdmin.cookie,
        body: { userId: alice.user.id, role: 'viewer' },
      }),
      slugContext('eng'),
    );
    expect(demoteAliceRes.status).toBe(200);
    expect((await demoteAliceRes.json()).member.role).toBe('viewer');

    // Space admin CANNOT add someone as 'admin' or 'owner' (403)
    const escalateAddAdmin = await addSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        cookie: spaceAdmin.cookie,
        body: { userId: bob.user.id, role: 'admin' },
      }),
      slugContext('eng'),
    );
    expect(escalateAddAdmin.status).toBe(403);

    const escalateAddOwner = await addSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        cookie: spaceAdmin.cookie,
        body: { userId: bob.user.id, role: 'owner' },
      }),
      slugContext('eng'),
    );
    expect(escalateAddOwner.status).toBe(403);

    // Space admin CANNOT promote alice to 'admin' or 'owner' (403)
    const promoteAliceAdmin = await patchSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        method: 'PATCH',
        cookie: spaceAdmin.cookie,
        body: { userId: alice.user.id, role: 'admin' },
      }),
      slugContext('eng'),
    );
    expect(promoteAliceAdmin.status).toBe(403);

    // Space admin CANNOT modify or remove the space owner (403)
    const modOwnerByAdmin = await patchSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        method: 'PATCH',
        cookie: spaceAdmin.cookie,
        body: { userId: spaceCreator.user.id, role: 'viewer' },
      }),
      slugContext('eng'),
    );
    expect(modOwnerByAdmin.status).toBe(403);

    const delOwnerByAdmin = await deleteSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        method: 'DELETE',
        cookie: spaceAdmin.cookie,
        body: { userId: spaceCreator.user.id },
      }),
      slugContext('eng'),
    );
    expect(delOwnerByAdmin.status).toBe(403);

    // Space admin CANNOT delete the space (403)
    const delSpaceByAdmin = await deleteSpaceRoute(
      makeRequest('/api/admin/spaces/eng', {
        method: 'DELETE',
        cookie: spaceAdmin.cookie,
      }),
      slugContext('eng'),
    );
    expect(delSpaceByAdmin.status).toBe(403);

    // Alice (viewer) CAN read space, CANNOT manage space or view members (403, NOT 404)
    const aliceGetSpace = await getSpaceRoute(
      makeRequest('/api/admin/spaces/eng', { cookie: alice.cookie }),
      slugContext('eng'),
    );
    expect(aliceGetSpace.status).toBe(200);
    expect((await aliceGetSpace.json()).space.myRole).toBe('viewer');

    const alicePatchSpace = await patchSpaceRoute(
      makeRequest('/api/admin/spaces/eng', {
        method: 'PATCH',
        cookie: alice.cookie,
        body: { name: 'Nope' },
      }),
      slugContext('eng'),
    );
    expect(alicePatchSpace.status).toBe(403);

    const aliceListMembers = await listSpaceMembersRoute(
      makeRequest('/api/admin/spaces/eng/members', { cookie: alice.cookie }),
      slugContext('eng'),
    );
    expect(aliceListMembers.status).toBe(403);

    // Space admin CAN remove viewer Alice
    const removeAliceRes = await deleteSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        method: 'DELETE',
        cookie: spaceAdmin.cookie,
        body: { userId: alice.user.id },
      }),
      slugContext('eng'),
    );
    expect(removeAliceRes.status).toBe(200);
    expect(await removeAliceRes.json()).toEqual({ removed: true, userId: alice.user.id });

    // Last active owner protection: cannot demote or remove spaceCreator (only active owner)
    const demoteLastOwner = await patchSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        method: 'PATCH',
        cookie: siteOwner.cookie,
        body: { userId: spaceCreator.user.id, role: 'admin' },
      }),
      slugContext('eng'),
    );
    expect(demoteLastOwner.status).toBe(400);

    const removeLastOwner = await deleteSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        method: 'DELETE',
        cookie: siteOwner.cookie,
        body: { userId: spaceCreator.user.id },
      }),
      slugContext('eng'),
    );
    expect(removeLastOwner.status).toBe(400);

    // Promote bob to second space owner via siteOwner -> now spaceCreator can be demoted
    const addBobOwner = await addSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        cookie: siteOwner.cookie,
        body: { userId: bob.user.id, role: 'owner' },
      }),
      slugContext('eng'),
    );
    expect(addBobOwner.status).toBe(201);

    const demoteFirstOwner = await patchSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        method: 'PATCH',
        cookie: siteOwner.cookie,
        body: { userId: spaceCreator.user.id, role: 'admin' },
      }),
      slugContext('eng'),
    );
    expect(demoteFirstOwner.status).toBe(200);
    expect((await demoteFirstOwner.json()).member.role).toBe('admin');

    // Now bob is the last active owner -> cannot be removed
    const removeSecondOwner = await deleteSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        method: 'DELETE',
        cookie: siteOwner.cookie,
        body: { userId: bob.user.id },
      }),
      slugContext('eng'),
    );
    expect(removeSecondOwner.status).toBe(400);

    // Even if a disabled user holds an 'owner' row in space_members, bob is still the last ACTIVE owner
    const db = getDb();
    await db.insert(schema.spaceMembers).values({
      spaceId: engSpace.id,
      userId: disabledUser.user.id,
      role: 'owner',
    });
    const demoteWithDisabledOwner = await patchSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        method: 'PATCH',
        cookie: siteOwner.cookie,
        body: { userId: bob.user.id, role: 'admin' },
      }),
      slugContext('eng'),
    );
    expect(demoteWithDisabledOwner.status).toBe(400);

    // Removing the disabled owner row itself is allowed (bob remains active owner)
    const removeDisabledOwner = await deleteSpaceMemberRoute(
      makeRequest('/api/admin/spaces/eng/members', {
        method: 'DELETE',
        cookie: siteOwner.cookie,
        body: { userId: disabledUser.user.id },
      }),
      slugContext('eng'),
    );
    expect(removeDisabledOwner.status).toBe(200);

    // Verify spaces.version incremented across member mutations
    const [spaceRow] = await db
      .select({ version: schema.spaces.version })
      .from(schema.spaces)
      .where(eq(schema.spaces.id, engSpace.id));
    expect(spaceRow.version).toBeGreaterThan(1);
  });
});

describe('v0.3 Wave 2A: delete space protection & API key space scoping / cleanup', () => {
  it('protects default main space from deletion, cleans up API keys on space delete, and enforces spaceIds/spaceSlugs issuance & real-time Key ∩ Creator', async () => {
    const owner = await setupOwner();
    const admin = await inviteUser(owner.cookie, {
      email: 'admin@example.com',
      name: 'Admin',
      role: 'admin',
    });
    const member = await inviteUser(owner.cookie, {
      email: 'member@example.com',
      name: 'Member',
      role: 'member',
    });

    // Default `main` space cannot be deleted even by site owner
    const deleteMainRes = await deleteSpaceRoute(
      makeRequest('/api/admin/spaces/main', {
        method: 'DELETE',
        cookie: owner.cookie,
      }),
      slugContext('main'),
    );
    expect(deleteMainRes.status).toBe(403);

    // Owner creates private space `design`
    const designRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'design', name: 'Design System', visibility: 'private' },
      }),
    );
    expect(designRes.status).toBe(201);
    const designSpace = (await designRes.json()).space;

    // 1. Default API key without spaceIds binds strictly to ['space_main']
    const defaultKeyRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: owner.cookie,
        body: {
          name: 'Default Key',
          scopes: ['read', 'write'],
          pathPrefixes: ['content/docs/*'],
          writeMode: 'direct',
        },
      }),
    );
    expect(defaultKeyRes.status).toBe(200);
    const defaultKey = await defaultKeyRes.json();
    expect(defaultKey.key.spaceIds).toEqual([DEFAULT_SPACE_ID]);
    expect(defaultKey.key.spaceSlugs).toEqual(['main']);

    // Default key only sees `main` in GET /api/admin/spaces and gets 404 on `design`
    const defaultKeySpaces = await listSpacesRoute(
      makeRequest('/api/admin/spaces', {
        headers: { authorization: `Bearer ${defaultKey.token}` },
      }),
    );
    expect(defaultKeySpaces.status).toBe(200);
    expect(((await defaultKeySpaces.json()).spaces as Array<{ slug: string }>).map((s) => s.slug)).toEqual([
      'main',
    ]);
    const defaultKeyDesign = await getSpaceRoute(
      makeRequest('/api/admin/spaces/design', {
        headers: { authorization: `Bearer ${defaultKey.token}` },
      }),
      slugContext('design'),
    );
    expect(defaultKeyDesign.status).toBe(404);

    // 2. Empty spaceIds: [] or spaceSlugs: [] -> 400
    const emptyIdsRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: owner.cookie,
        body: {
          name: 'Empty Spaces Key',
          scopes: ['read'],
          pathPrefixes: ['content/docs/*'],
          spaceIds: [],
        },
      }),
    );
    expect(emptyIdsRes.status).toBe(400);

    const emptySlugsRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: owner.cookie,
        body: {
          name: 'Empty Slugs Key',
          scopes: ['read'],
          pathPrefixes: ['content/docs/*'],
          spaceSlugs: [],
        },
      }),
    );
    expect(emptySlugsRes.status).toBe(400);

    // 3. Non-member (regular member AND non-member site admin) cannot issue key for private space -> 404
    for (const outsiderCookie of [member.cookie, admin.cookie]) {
      const byIdAttempt = await issueKeyRoute(
        makeRequest('/api/admin/keys', {
          cookie: outsiderCookie,
          body: {
            name: 'Sneaky By ID',
            scopes: ['read'],
            pathPrefixes: ['content/docs/*'],
            spaceIds: [designSpace.id],
          },
        }),
      );
      expect(byIdAttempt.status).toBe(404);

      const bySlugAttempt = await issueKeyRoute(
        makeRequest('/api/admin/keys', {
          cookie: outsiderCookie,
          body: {
            name: 'Sneaky By Slug',
            scopes: ['read'],
            pathPrefixes: ['content/docs/*'],
            spaceSlugs: ['design'],
          },
        }),
      );
      expect(bySlugAttempt.status).toBe(404);
    }

    // 4. Add member as `viewer` in `design`, issue key with `spaceSlugs: ['design']`, verify real-time Key ∩ Creator
    await addSpaceMemberRoute(
      makeRequest('/api/admin/spaces/design/members', {
        cookie: owner.cookie,
        body: { userId: member.user.id, role: 'viewer' },
      }),
      slugContext('design'),
    );

    const memberDesignKeyRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: member.cookie,
        body: {
          name: 'Member Design Bot',
          scopes: ['read', 'write'],
          pathPrefixes: ['content/docs/*'],
          writeMode: 'direct',
          spaceSlugs: ['design'],
        },
      }),
    );
    expect(memberDesignKeyRes.status).toBe(200);
    const memberDesignKey = await memberDesignKeyRes.json();
    expect(memberDesignKey.key.spaceIds).toEqual([designSpace.id]);
    expect(memberDesignKey.key.spaceSlugs).toEqual(['design']);

    // Key can see `design` while member is a viewer, and Key ∩ Creator caps scopes to ['read']
    const memberKeyPrincipal = await verifyToken(memberDesignKey.token);
    expect(memberKeyPrincipal).not.toBeNull();
    expect(
      intersectSpaceKeyScopes(
        memberKeyPrincipal!,
        { id: designSpace.id, visibility: 'private', allowMcpWrite: true },
        'viewer',
      ),
    ).toEqual(['read']);

    const memberKeyListSpaces = await listSpacesRoute(
      makeRequest('/api/admin/spaces', {
        headers: { authorization: `Bearer ${memberDesignKey.token}` },
      }),
    );
    expect(
      ((await memberKeyListSpaces.json()).spaces as Array<{ slug: string }>).map((s) => s.slug),
    ).toEqual(['design']);

    // Remove member from `design` -> member's API key IMMEDIATELY loses visibility (real-time Key ∩ Creator)
    const removeMemberRes = await deleteSpaceMemberRoute(
      makeRequest('/api/admin/spaces/design/members', {
        method: 'DELETE',
        cookie: owner.cookie,
        body: { userId: member.user.id },
      }),
      slugContext('design'),
    );
    expect(removeMemberRes.status).toBe(200);

    const afterRemovalSpaces = await listSpacesRoute(
      makeRequest('/api/admin/spaces', {
        headers: { authorization: `Bearer ${memberDesignKey.token}` },
      }),
    );
    expect((await afterRemovalSpaces.json()).spaces).toEqual([]);

    const afterRemovalGet = await getSpaceRoute(
      makeRequest('/api/admin/spaces/design', {
        headers: { authorization: `Bearer ${memberDesignKey.token}` },
      }),
      slugContext('design'),
    );
    expect(afterRemovalGet.status).toBe(404);

    // 5. Issue a single-space key (only `design`) and a multi-space key (`main` + `design`, with duplicate ID)
    const singleDesignKey = await (
      await issueKeyRoute(
        makeRequest('/api/admin/keys', {
          cookie: owner.cookie,
          body: {
            name: 'Design Only Key',
            scopes: ['read'],
            pathPrefixes: ['content/docs/*'],
            spaceIds: [designSpace.id, designSpace.id],
          },
        }),
      )
    ).json();
    expect(singleDesignKey.key.spaceIds).toEqual([designSpace.id]);
    expect(singleDesignKey.key.spaceSlugs).toEqual(['design']);

    const multiSpaceKey = await (
      await issueKeyRoute(
        makeRequest('/api/admin/keys', {
          cookie: owner.cookie,
          body: {
            name: 'Main + Design Key',
            scopes: ['read', 'write'],
            pathPrefixes: ['content/docs/*'],
            writeMode: 'direct',
            spaceIds: [DEFAULT_SPACE_ID, designSpace.id],
          },
        }),
      )
    ).json();
    expect(multiSpaceKey.key.spaceIds).toEqual([DEFAULT_SPACE_ID, designSpace.id]);
    expect(multiSpaceKey.key.spaceSlugs).toEqual(['main', 'design']);

    // Seed a doc in `design` to verify cascade delete
    const db = getDb();
    await db.insert(schema.documents).values({
      id: 'd_design_cascade_1',
      spaceId: designSpace.id,
      path: 'index.mdx',
      title: 'Design Home',
      description: '',
      content: '---\ntitle: Design Home\n---\n\nHello',
      frontmatter: { title: 'Design Home' },
      contentHash: 'hash_design_1',
      version: 1,
    });

    // Delete `design` space
    const deleteDesignRes = await deleteSpaceRoute(
      makeRequest('/api/admin/spaces/design', {
        method: 'DELETE',
        cookie: owner.cookie,
      }),
      slugContext('design'),
    );
    expect(deleteDesignRes.status).toBe(200);
    expect(await deleteDesignRes.json()).toEqual({ deleted: true, slug: 'design' });

    // Space & cascaded docs are gone
    expect(
      await db.select().from(schema.documents).where(eq(schema.documents.spaceId, designSpace.id)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(schema.spaceMembers)
        .where(eq(schema.spaceMembers.spaceId, designSpace.id)),
    ).toHaveLength(0);

    // Single-space key bound ONLY to `design` is revoked & verifyToken returns null!
    expect(await verifyToken(singleDesignKey.token)).toBeNull();
    expect(await verifyToken(memberDesignKey.token)).toBeNull();

    // Multi-space key stays active with ONLY `space_main` remaining!
    const multiPrincipalAfter = await verifyToken(multiSpaceKey.token);
    expect(multiPrincipalAfter).not.toBeNull();
    expect(multiPrincipalAfter?.spaceIds).toEqual([DEFAULT_SPACE_ID]);

    // GET /api/admin/keys reflects updated spaceIds & spaceSlugs
    const keysListRes = await listKeysRoute(
      makeRequest('/api/admin/keys', { cookie: owner.cookie }),
    );
    expect(keysListRes.status).toBe(200);
    const keysList = (await keysListRes.json()).keys as Array<{
      id: string;
      spaceIds: string[];
      spaceSlugs: string[];
      revokedAt?: string;
    }>;
    const singleKeyRow = keysList.find((k) => k.id === singleDesignKey.key.id);
    expect(singleKeyRow?.spaceIds).toEqual([]);
    expect(singleKeyRow?.spaceSlugs).toEqual([]);
    expect(singleKeyRow?.revokedAt).toBeTruthy();

    const multiKeyRow = keysList.find((k) => k.id === multiSpaceKey.key.id);
    expect(multiKeyRow?.spaceIds).toEqual([DEFAULT_SPACE_ID]);
    expect(multiKeyRow?.spaceSlugs).toEqual(['main']);
    expect(multiKeyRow?.revokedAt).toBeUndefined();
  });
});

describe('v0.3 Wave R1A: role sync, concurrency locks, main slug conflicts, key scoping & prefix binding', () => {
  it('synchronizes space_main membership and bumps main versions on site role promotion/demotion without altering other private spaces', async () => {
    const owner = await setupOwner();
    const admin = await inviteUser(owner.cookie, {
      email: 'sync-admin@example.com',
      name: 'Sync Admin',
      role: 'admin',
    });
    const member = await inviteUser(owner.cookie, {
      email: 'sync-member@example.com',
      name: 'Sync Member',
      role: 'member',
    });

    // Admin creates a custom private space (becomes space owner) and grants member viewer access
    const privRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: admin.cookie,
        body: { slug: 'private-hub', name: 'Private Hub', visibility: 'private' },
      }),
    );
    expect(privRes.status).toBe(201);
    const privSpace = (await privRes.json()).space;

    const addViewerRes = await addSpaceMemberRoute(
      makeRequest('/api/admin/spaces/private-hub/members', {
        cookie: admin.cookie,
        body: { userId: member.user.id, role: 'viewer' },
      }),
      slugContext('private-hub'),
    );
    expect(addViewerRes.status).toBe(201);

    const db = getDb();
    const [mainBefore] = await db
      .select({ version: schema.spaces.version })
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    const [statsBefore] = await db
      .select({ version: schema.spaceStats.version })
      .from(schema.spaceStats)
      .where(eq(schema.spaceStats.spaceId, DEFAULT_SPACE_ID));

    // Demote site admin -> member: space_main drops to 'editor', private-hub stays 'owner'
    const demoteRes = await patchUserRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: owner.cookie,
        body: { id: admin.user.id, action: 'role', role: 'member' },
      }),
    );
    expect(demoteRes.status).toBe(200);

    const [adminMainAfterDemote] = await db
      .select({ role: schema.spaceMembers.role })
      .from(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID),
          eq(schema.spaceMembers.userId, admin.user.id),
        ),
      );
    expect(adminMainAfterDemote?.role).toBe('editor');

    const [adminPrivAfterDemote] = await db
      .select({ role: schema.spaceMembers.role })
      .from(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, privSpace.id),
          eq(schema.spaceMembers.userId, admin.user.id),
        ),
      );
    expect(adminPrivAfterDemote?.role).toBe('owner');

    const [mainAfterDemote] = await db
      .select({ version: schema.spaces.version })
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    const [statsAfterDemote] = await db
      .select({ version: schema.spaceStats.version })
      .from(schema.spaceStats)
      .where(eq(schema.spaceStats.spaceId, DEFAULT_SPACE_ID));
    expect(mainAfterDemote.version).toBe(mainBefore.version + 1);
    expect(statsAfterDemote.version).toBe(statsBefore.version + 1);

    // Promote site member -> admin: space_main rises to 'admin', private-hub stays 'viewer'
    // Delete member's space_main row first to also cover the insert path
    await db
      .delete(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID),
          eq(schema.spaceMembers.userId, member.user.id),
        ),
      );

    const promoteRes = await patchUserRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: owner.cookie,
        body: { id: member.user.id, action: 'role', role: 'admin' },
      }),
    );
    expect(promoteRes.status).toBe(200);

    const [memberMainAfterPromote] = await db
      .select({ role: schema.spaceMembers.role })
      .from(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID),
          eq(schema.spaceMembers.userId, member.user.id),
        ),
      );
    expect(memberMainAfterPromote?.role).toBe('admin');

    const [memberPrivAfterPromote] = await db
      .select({ role: schema.spaceMembers.role })
      .from(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, privSpace.id),
          eq(schema.spaceMembers.userId, member.user.id),
        ),
      );
    expect(memberPrivAfterPromote?.role).toBe('viewer');

    const [mainAfterPromote] = await db
      .select({ version: schema.spaces.version })
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    const [statsAfterPromote] = await db
      .select({ version: schema.spaceStats.version })
      .from(schema.spaceStats)
      .where(eq(schema.spaceStats.spaceId, DEFAULT_SPACE_ID));
    expect(mainAfterPromote.version).toBe(mainAfterDemote.version + 1);
    expect(statsAfterPromote.version).toBe(statsAfterDemote.version + 1);
  });

  it('blocks disabling or removing any user who is the sole remaining active owner of any space (400), and succeeds after transferring ownership', async () => {
    const siteOwner = await setupOwner();
    const spaceOwner = await inviteUser(siteOwner.cookie, {
      email: 'solo-owner@example.com',
      name: 'Solo Owner',
      role: 'admin',
    });
    const successor = await inviteUser(siteOwner.cookie, {
      email: 'successor@example.com',
      name: 'Successor',
      role: 'member',
    });
    const disabledCoOwner = await inviteUser(siteOwner.cookie, {
      email: 'disabled-coowner@example.com',
      name: 'Disabled CoOwner',
      role: 'member',
    });

    // Disable disabledCoOwner first
    const disRes = await patchUserRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: siteOwner.cookie,
        body: { id: disabledCoOwner.user.id, action: 'disable' },
      }),
    );
    expect(disRes.status).toBe(200);

    // spaceOwner creates private space `solo-space`
    const createRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: spaceOwner.cookie,
        body: { slug: 'solo-space', name: 'Solo Space' },
      }),
    );
    expect(createRes.status).toBe(201);
    const soloSpace = (await createRes.json()).space;

    // Even with a disabled user also holding an owner row, spaceOwner is the sole ACTIVE owner
    const db = getDb();
    await db.insert(schema.spaceMembers).values({
      spaceId: soloSpace.id,
      userId: disabledCoOwner.user.id,
      role: 'owner',
    });

    const disableAttempt = await patchUserRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: siteOwner.cookie,
        body: { id: spaceOwner.user.id, action: 'disable' },
      }),
    );
    expect(disableAttempt.status).toBe(400);
    const disablePayload = await disableAttempt.json();
    expect(disablePayload.error).toBe('bad_request');
    expect(disablePayload.message).toContain('solo-space');

    const deleteAttempt = await deleteUserRoute(
      makeRequest('/api/admin/users', {
        method: 'DELETE',
        cookie: siteOwner.cookie,
        body: { id: spaceOwner.user.id },
      }),
    );
    expect(deleteAttempt.status).toBe(400);
    const deletePayload = await deleteAttempt.json();
    expect(deletePayload.error).toBe('bad_request');
    expect(deletePayload.message).toContain('solo-space');

    // Add active successor as co-owner -> now disable & delete succeed
    const addSuccessor = await addSpaceMemberRoute(
      makeRequest('/api/admin/spaces/solo-space/members', {
        cookie: spaceOwner.cookie,
        body: { userId: successor.user.id, role: 'owner' },
      }),
      slugContext('solo-space'),
    );
    expect(addSuccessor.status).toBe(201);

    const disableAfterTransfer = await patchUserRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: siteOwner.cookie,
        body: { id: spaceOwner.user.id, action: 'disable' },
      }),
    );
    expect(disableAfterTransfer.status).toBe(200);

    const deleteAfterTransfer = await deleteUserRoute(
      makeRequest('/api/admin/users', {
        method: 'DELETE',
        cookie: siteOwner.cookie,
        body: { id: spaceOwner.user.id },
      }),
    );
    expect(deleteAfterTransfer.status).toBe(200);
  });

  it('preserves both partial fields and strictly increments version under concurrent PATCH /api/admin/spaces/[slug]', async () => {
    const owner = await setupOwner();
    const createRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'concurrent-space', name: 'Original Name', visibility: 'public' },
      }),
    );
    expect(createRes.status).toBe(201);
    const space = (await createRes.json()).space;
    expect(space.version).toBe(1);

    // Concurrent PATCH modifying visibility: 'private' and name: 'Updated Name'
    const [resVis, resName] = await Promise.all([
      patchSpaceRoute(
        makeRequest('/api/admin/spaces/concurrent-space', {
          method: 'PATCH',
          cookie: owner.cookie,
          body: { visibility: 'private' },
        }),
        slugContext('concurrent-space'),
      ),
      patchSpaceRoute(
        makeRequest('/api/admin/spaces/concurrent-space', {
          method: 'PATCH',
          cookie: owner.cookie,
          body: { name: 'Updated Name' },
        }),
        slugContext('concurrent-space'),
      ),
    ]);
    expect(resVis.status).toBe(200);
    expect(resName.status).toBe(200);

    const afterFirst = (
      await (
        await getSpaceRoute(
          makeRequest('/api/admin/spaces/concurrent-space', { cookie: owner.cookie }),
          slugContext('concurrent-space'),
        )
      ).json()
    ).space;
    expect(afterFirst.visibility).toBe('private');
    expect(afterFirst.name).toBe('Updated Name');
    expect(afterFirst.version).toBe(2);

    // Concurrent PATCH modifying two version-bumping fields (visibility + allowMcpWrite)
    const [resVis2, resMcp] = await Promise.all([
      patchSpaceRoute(
        makeRequest('/api/admin/spaces/concurrent-space', {
          method: 'PATCH',
          cookie: owner.cookie,
          body: { visibility: 'internal' },
        }),
        slugContext('concurrent-space'),
      ),
      patchSpaceRoute(
        makeRequest('/api/admin/spaces/concurrent-space', {
          method: 'PATCH',
          cookie: owner.cookie,
          body: { allowMcpWrite: false },
        }),
        slugContext('concurrent-space'),
      ),
    ]);
    expect(resVis2.status).toBe(200);
    expect(resMcp.status).toBe(200);

    const afterSecond = (
      await (
        await getSpaceRoute(
          makeRequest('/api/admin/spaces/concurrent-space', { cookie: owner.cookie }),
          slugContext('concurrent-space'),
        )
      ).json()
    ).space;
    expect(afterSecond.visibility).toBe('internal');
    expect(afterSecond.allowMcpWrite).toBe(false);
    expect(afterSecond.version).toBe(4);

    const db = getDb();
    const [stats] = await db
      .select({ version: schema.spaceStats.version })
      .from(schema.spaceStats)
      .where(eq(schema.spaceStats.spaceId, space.id));
    expect(stats.version).toBe(4);
  });

  it('rejects a removed space owner from adding a new owner after removal commits', async () => {
    const siteOwner = await setupOwner();
    const coOwner = await inviteUser(siteOwner.cookie, {
      email: 'co-owner@example.com',
      name: 'Co Owner',
      role: 'admin',
    });
    const nominee = await inviteUser(siteOwner.cookie, {
      email: 'nominee@example.com',
      name: 'Nominee',
      role: 'member',
    });

    const createRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: siteOwner.cookie,
        body: { slug: 'race-vault', name: 'Race Vault', visibility: 'private' },
      }),
    );
    expect(createRes.status).toBe(201);
    const raceSpace = (await createRes.json()).space;

    const addCoOwnerRes = await addSpaceMemberRoute(
      makeRequest('/api/admin/spaces/race-vault/members', {
        cookie: siteOwner.cookie,
        body: { userId: coOwner.user.id, role: 'owner' },
      }),
      slugContext('race-vault'),
    );
    expect(addCoOwnerRes.status).toBe(201);

    // Hold the spaces row so the removal call can pass its non-locking precheck and queue its
    // transaction first. Start the add call while that lock is still held, then release the holder.
    // PostgreSQL grants the row lock to removeSpaceMember first, which removes the co-owner before
    // addSpaceMember can pass its transaction-level live-role check.
    const siteOwnerPrincipal = createUserPrincipal({
      id: siteOwner.user.id,
      email: siteOwner.user.email,
      name: siteOwner.user.name,
      role: 'owner',
    });
    const coOwnerPrincipal = createUserPrincipal({
      id: coOwner.user.id,
      email: coOwner.user.email,
      name: coOwner.user.name,
      role: 'admin',
    });

    const db = getDb();
    const makeGate = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };

    let addPromise!: Promise<Awaited<ReturnType<typeof addSpaceMember>>>;
    let removePromise!: Promise<Awaited<ReturnType<typeof removeSpaceMember>>>;
    if (getDbDriver() === 'postgres') {
      const releaseSpaceLock = makeGate();
      const spaceLockReady = makeGate();
      const removeStarted = makeGate();
      const removeQueued = makeGate();
      const removeLockAcquired = makeGate();
      const removeRelease = makeGate();
      const addPrecheckComplete = makeGate();
      let addPrecheckDidComplete = false;
      let rejectHolderFailure!: (error: unknown) => void;
      const holderFailure = new Promise<never>((_, reject) => {
        rejectHolderFailure = reject;
      });
      const lockHolder = db.transaction(async (tx) => {
        try {
          const holderResult = await tx.execute(sql`SELECT txid_current() AS xid`);
          const holderRows = (holderResult as unknown as { rows: Array<{ xid: number | string }> }).rows;
          const holderTransactionId = Number(holderRows[0]?.xid);
          if (!Number.isSafeInteger(holderTransactionId)) {
            throw new Error('Could not read the PostgreSQL holder transaction ID');
          }
          await tx
            .select({ id: schema.spaces.id })
            .from(schema.spaces)
            .where(eq(schema.spaces.id, raceSpace.id))
            .for('no key update');
          spaceLockReady.resolve();
          await removeStarted.promise;
          await waitForSpaceLockWaiters(tx, holderTransactionId, 1);
          removeQueued.resolve();
          await releaseSpaceLock.promise;
        } catch (error) {
          rejectHolderFailure(error);
          throw error;
        }
      });

      try {
        await Promise.race([spaceLockReady.promise, holderFailure]);
        removePromise = removeSpaceMember(siteOwnerPrincipal, 'race-vault', coOwner.user.id, {
          onLocked: () => {
            removeLockAcquired.resolve();
            return removeRelease.promise;
          },
        });
        removeStarted.resolve();
        await Promise.race([removeQueued.promise, holderFailure]);
        releaseSpaceLock.resolve();
        await Promise.race([removeLockAcquired.promise, holderFailure]);
        addPromise = addSpaceMember(coOwnerPrincipal, 'race-vault', {
          userId: nominee.user.id,
          role: 'owner',
        }, {
          onPrecheckComplete: () => {
            addPrecheckDidComplete = true;
            addPrecheckComplete.resolve();
          },
        }).finally(() => addPrecheckComplete.resolve());
        await Promise.race([addPrecheckComplete.promise, holderFailure]);
        expect(addPrecheckDidComplete).toBe(true);
        removeRelease.resolve();
      } finally {
        releaseSpaceLock.resolve();
        removeRelease.resolve();
        await lockHolder.catch(() => undefined);
        const pendingPromises: Promise<unknown>[] = [];
        if (removePromise) pendingPromises.push(removePromise);
        if (addPromise) pendingPromises.push(addPromise);
        await Promise.allSettled(pendingPromises);
      }
    } else {
      // PGlite serializes transaction work through one embedded connection, so it cannot expose
      // independent lock waiters. Keep the same permission assertion after the removal settles.
      removePromise = removeSpaceMember(siteOwnerPrincipal, 'race-vault', coOwner.user.id);
      await removePromise;
      addPromise = addSpaceMember(coOwnerPrincipal, 'race-vault', {
        userId: nominee.user.id,
        role: 'owner',
      });
    }

    const [removeOutcome, addOutcome] = await Promise.allSettled([removePromise, addPromise]);
    expect(removeOutcome.status).toBe('fulfilled');
    expect(addOutcome.status).toBe('rejected');
    expect((addOutcome as PromiseRejectedResult).reason).toBeInstanceOf(DocsError);
    expect(((addOutcome as PromiseRejectedResult).reason as DocsError).status).toBe(404);

    const remainingMembers = await db
      .select({ userId: schema.spaceMembers.userId })
      .from(schema.spaceMembers)
      .where(eq(schema.spaceMembers.spaceId, raceSpace.id));
    expect(remainingMembers.map((m) => m.userId)).toEqual([siteOwner.user.id]);
  });

  it('rejects creating a space whose slug collides case-insensitively with an active main doc or folder_meta (409), while allowing soft-deleted paths', async () => {
    const owner = await setupOwner();
    const db = getDb();

    await db.insert(schema.documents).values([
      {
        id: 'd_main_roadmap',
        spaceId: DEFAULT_SPACE_ID,
        path: 'Roadmap.mdx',
        title: 'Roadmap',
        description: '',
        content: '---\ntitle: Roadmap\n---\n\nPlan',
        frontmatter: { title: 'Roadmap' },
        contentHash: 'h_roadmap',
        version: 1,
      },
      {
        id: 'd_main_changelog',
        spaceId: DEFAULT_SPACE_ID,
        path: 'changelog.md',
        title: 'Changelog',
        description: '',
        content: '---\ntitle: Changelog\n---\n\nLog',
        frontmatter: { title: 'Changelog' },
        contentHash: 'h_changelog',
        version: 1,
      },
      {
        id: 'd_main_guides',
        spaceId: DEFAULT_SPACE_ID,
        path: 'Guides/getting-started.mdx',
        title: 'Getting Started',
        description: '',
        content: '---\ntitle: Getting Started\n---\n\nStart',
        frontmatter: { title: 'Getting Started' },
        contentHash: 'h_guides',
        version: 1,
      },
      {
        id: 'd_main_deleted',
        spaceId: DEFAULT_SPACE_ID,
        path: 'archived-page.mdx',
        title: 'Archived',
        description: '',
        content: '---\ntitle: Archived\n---\n\nOld',
        frontmatter: { title: 'Archived' },
        contentHash: 'h_archived',
        version: 1,
        deletedAt: new Date(),
      },
    ]);

    await db.insert(schema.folderMeta).values([
      {
        spaceId: DEFAULT_SPACE_ID,
        folder: 'runbooks',
        meta: { title: 'Runbooks' },
        version: 1,
      },
      {
        spaceId: DEFAULT_SPACE_ID,
        folder: 'PlayBooks/ops',
        meta: { title: 'Ops' },
        version: 1,
      },
    ]);

    for (const collidingSlug of ['roadmap', 'changelog', 'guides', 'runbooks', 'playbooks']) {
      const res = await createSpaceRoute(
        makeRequest('/api/admin/spaces', {
          cookie: owner.cookie,
          body: { slug: collidingSlug, name: `Space ${collidingSlug}` },
        }),
      );
      expect(res.status, `expected 409 for colliding slug "${collidingSlug}"`).toBe(409);
      expect((await res.json()).error).toBe('already_exists');
    }

    // Soft-deleted doc does NOT block space creation
    const allowedRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'archived-page', name: 'Archived Page Space' },
      }),
    );
    expect(allowedRes.status).toBe(201);
  });

  it('omits createdBy and memberCount for anonymous GET /api/admin/spaces and GET /api/admin/spaces/[slug]', async () => {
    const owner = await setupOwner();
    await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'public-kb', name: 'Public KB', visibility: 'public' },
      }),
    );

    const anonListRes = await listSpacesRoute(makeRequest('/api/admin/spaces'));
    expect(anonListRes.status).toBe(200);
    expect(anonListRes.headers.get('cache-control')).toBe('no-store');
    const anonList = (await anonListRes.json()).spaces as Array<Record<string, unknown>>;
    expect(anonList.length).toBe(2);
    for (const item of anonList) {
      expect('createdBy' in item).toBe(false);
      expect('memberCount' in item).toBe(false);
    }

    const anonGetRes = await getSpaceRoute(
      makeRequest('/api/admin/spaces/public-kb'),
      slugContext('public-kb'),
    );
    expect(anonGetRes.status).toBe(200);
    const anonItem = (await anonGetRes.json()).space as Record<string, unknown>;
    expect('createdBy' in anonItem).toBe(false);
    expect('memberCount' in anonItem).toBe(false);

    // Authenticated requests still receive createdBy and memberCount
    const authGetRes = await getSpaceRoute(
      makeRequest('/api/admin/spaces/public-kb', { cookie: owner.cookie }),
      slugContext('public-kb'),
    );
    expect(authGetRes.status).toBe(200);
    const authItem = (await authGetRes.json()).space as Record<string, unknown>;
    expect(authItem.createdBy).toBe(owner.user.id);
    expect(authItem.memberCount).toBe(1);
  });

  it('filters GET /api/admin/keys and guards DELETE /api/admin/keys for non-owner site admins without leaking private space keys', async () => {
    const siteOwner = await setupOwner();
    const siteAdmin = await inviteUser(siteOwner.cookie, {
      email: 'scoped-admin@example.com',
      name: 'Scoped Admin',
      role: 'admin',
    });

    // Owner creates a private space (admin is NOT a member) and a public space (admin is NOT a manager)
    const vaultRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: siteOwner.cookie,
        body: { slug: 'top-secret', name: 'Top Secret', visibility: 'private' },
      }),
    );
    expect(vaultRes.status).toBe(201);
    const vaultSpace = (await vaultRes.json()).space;

    const pubRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: siteOwner.cookie,
        body: { slug: 'community-docs', name: 'Community Docs', visibility: 'public' },
      }),
    );
    expect(pubRes.status).toBe(201);
    const pubSpace = (await pubRes.json()).space;

    // Owner issues 4 keys: main-only, private-only, mixed(main+private), public-only
    const ownerMainKey = await (
      await issueKeyRoute(
        makeRequest('/api/admin/keys', {
          cookie: siteOwner.cookie,
          body: {
            name: 'Owner Main Key',
            scopes: ['read'],
            pathPrefixes: ['*'],
            spaceIds: [DEFAULT_SPACE_ID],
          },
        }),
      )
    ).json();

    const ownerVaultKey = await (
      await issueKeyRoute(
        makeRequest('/api/admin/keys', {
          cookie: siteOwner.cookie,
          body: {
            name: 'Secret Vault Bot',
            scopes: ['read'],
            pathPrefixes: ['*'],
            spaceIds: [vaultSpace.id],
          },
        }),
      )
    ).json();

    const ownerMixedKey = await (
      await issueKeyRoute(
        makeRequest('/api/admin/keys', {
          cookie: siteOwner.cookie,
          body: {
            name: 'Mixed Vault Bot',
            scopes: ['read'],
            pathPrefixes: ['*'],
            spaceIds: [DEFAULT_SPACE_ID, vaultSpace.id],
          },
        }),
      )
    ).json();

    const ownerPubKey = await (
      await issueKeyRoute(
        makeRequest('/api/admin/keys', {
          cookie: siteOwner.cookie,
          body: {
            name: 'Community Bot',
            scopes: ['read'],
            pathPrefixes: ['*'],
            spaceIds: [pubSpace.id],
          },
        }),
      )
    ).json();

    // Site admin issues own key on main and own key on public space
    const adminOwnMainKey = await (
      await issueKeyRoute(
        makeRequest('/api/admin/keys', {
          cookie: siteAdmin.cookie,
          body: {
            name: 'Admin Own Main Key',
            scopes: ['read'],
            pathPrefixes: ['*'],
            spaceIds: [DEFAULT_SPACE_ID],
          },
        }),
      )
    ).json();

    const adminOwnPubKey = await (
      await issueKeyRoute(
        makeRequest('/api/admin/keys', {
          cookie: siteAdmin.cookie,
          body: {
            name: 'Admin Own Community Key',
            scopes: ['read'],
            pathPrefixes: ['*'],
            spaceIds: [pubSpace.id],
          },
        }),
      )
    ).json();

    // Non-owner site admin GET /api/admin/keys sees ONLY manageable-space keys & own keys (zero leak of top-secret)
    const adminListRes = await listKeysRoute(
      makeRequest('/api/admin/keys', { cookie: siteAdmin.cookie }),
    );
    expect(adminListRes.status).toBe(200);
    const adminRawText = await adminListRes.text();
    expect(adminRawText).not.toContain('top-secret');
    expect(adminRawText).not.toContain('Secret Vault Bot');
    expect(adminRawText).not.toContain('Mixed Vault Bot');
    expect(adminRawText).not.toContain(ownerVaultKey.key.id);
    expect(adminRawText).not.toContain(ownerMixedKey.key.id);
    expect(adminRawText).not.toContain(ownerPubKey.key.id);

    const adminKeys = (JSON.parse(adminRawText).keys as Array<{ id: string }>).map((k) => k.id);
    expect(adminKeys.sort()).toEqual(
      [ownerMainKey.key.id, adminOwnMainKey.key.id, adminOwnPubKey.key.id].sort(),
    );

    // Site admin CANNOT revoke private-only or mixed-private key -> 404 (no existence leak)
    const revokeVaultRes = await revokeKeyRoute(
      makeRequest('/api/admin/keys', {
        method: 'DELETE',
        cookie: siteAdmin.cookie,
        body: { id: ownerVaultKey.key.id },
      }),
    );
    expect(revokeVaultRes.status).toBe(404);

    const revokeMixedRes = await revokeKeyRoute(
      makeRequest('/api/admin/keys', {
        method: 'DELETE',
        cookie: siteAdmin.cookie,
        body: { id: ownerMixedKey.key.id },
      }),
    );
    expect(revokeMixedRes.status).toBe(404);

    // Site admin CANNOT revoke other user's key on public space they don't manage -> 403
    const revokePubRes = await revokeKeyRoute(
      makeRequest('/api/admin/keys', {
        method: 'DELETE',
        cookie: siteAdmin.cookie,
        body: { id: ownerPubKey.key.id },
      }),
    );
    expect(revokePubRes.status).toBe(403);

    // Site admin CAN revoke ownerMainKey (manages space_main) and adminOwnPubKey (own key)
    const revokeMainRes = await revokeKeyRoute(
      makeRequest('/api/admin/keys', {
        method: 'DELETE',
        cookie: siteAdmin.cookie,
        body: { id: ownerMainKey.key.id },
      }),
    );
    expect(revokeMainRes.status).toBe(200);

    const revokeOwnPubRes = await revokeKeyRoute(
      makeRequest('/api/admin/keys', {
        method: 'DELETE',
        cookie: siteAdmin.cookie,
        body: { id: adminOwnPubKey.key.id },
      }),
    );
    expect(revokeOwnPubRes.status).toBe(200);

    // Site owner retains global governance view across all 6 keys and can revoke vault key
    const ownerListRes = await listKeysRoute(
      makeRequest('/api/admin/keys', { cookie: siteOwner.cookie }),
    );
    expect(ownerListRes.status).toBe(200);
    expect((await ownerListRes.json()).keys).toHaveLength(6);

    const ownerRevokeVaultRes = await revokeKeyRoute(
      makeRequest('/api/admin/keys', {
        method: 'DELETE',
        cookie: siteOwner.cookie,
        body: { id: ownerVaultKey.key.id },
      }),
    );
    expect(ownerRevokeVaultRes.status).toBe(200);
  });

  it('binds key pathPrefixes immutably to space:<spaceId>:<rel>, rejects ambiguous multi-space prefixes (400), and revokes keys whose prefixes empty on space deletion', async () => {
    const owner = await setupOwner();
    const designRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'design', name: 'Design', visibility: 'private' },
      }),
    );
    expect(designRes.status).toBe(201);
    const designSpace = (await designRes.json()).space;

    // 1. Single-space main key persists space:space_main:<rel> and formats PublicKey cleanly
    const mainKeyRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: owner.cookie,
        body: {
          name: 'Main Scoped Key',
          scopes: ['read'],
          pathPrefixes: ['main/mcp/*', 'guides/*'],
        },
      }),
    );
    expect(mainKeyRes.status).toBe(200);
    const mainKey = await mainKeyRes.json();
    expect(mainKey.key.pathPrefixes).toEqual(['mcp', 'guides']);

    const mainPrincipal = await verifyToken(mainKey.token);
    expect(mainPrincipal?.pathPrefixes).toEqual([
      `space:${DEFAULT_SPACE_ID}:mcp`,
      `space:${DEFAULT_SPACE_ID}:guides`,
    ]);

    // 2. Multi-space key rejects ambiguous bare prefix with 400
    const ambiguousRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: owner.cookie,
        body: {
          name: 'Ambiguous Multi Key',
          scopes: ['read'],
          pathPrefixes: ['guides/*'],
          spaceIds: [DEFAULT_SPACE_ID, designSpace.id],
        },
      }),
    );
    expect(ambiguousRes.status).toBe(400);

    // Unbound explicit space:<id>:<rel> is also rejected with 400
    const unboundExplicitRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: owner.cookie,
        body: {
          name: 'Unbound Prefix Key',
          scopes: ['read'],
          pathPrefixes: [`space:${designSpace.id}:specs`],
          spaceIds: [DEFAULT_SPACE_ID],
        },
      }),
    );
    expect(unboundExplicitRes.status).toBe(400);

    // 3. Multi-space key with prefixes in BOTH main & design
    const bothPrefixedRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: owner.cookie,
        body: {
          name: 'Both Prefixed Key',
          scopes: ['read'],
          pathPrefixes: ['main/guides/*', 'design/specs/*'],
          spaceIds: [DEFAULT_SPACE_ID, designSpace.id],
        },
      }),
    );
    expect(bothPrefixedRes.status).toBe(200);
    const bothPrefixed = await bothPrefixedRes.json();
    expect(bothPrefixed.key.pathPrefixes).toEqual(['main/guides', 'design/specs']);
    expect((await verifyToken(bothPrefixed.token))?.pathPrefixes).toEqual([
      `space:${DEFAULT_SPACE_ID}:guides`,
      `space:${designSpace.id}:specs`,
    ]);

    // 4. Multi-space key bound to [main, design] whose ONLY pathPrefix targets design/only/*
    // can no longer be issued, so shape one the way it was saved before that rule.
    const designOnlyPrefixedRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: owner.cookie,
        body: {
          name: 'Design Prefix Only Multi Key',
          scopes: ['read'],
          pathPrefixes: ['*'],
          spaceIds: [DEFAULT_SPACE_ID, designSpace.id],
        },
      }),
    );
    expect(designOnlyPrefixedRes.status).toBe(200);
    const designOnlyPrefixed = await designOnlyPrefixedRes.json();
    await getDb()
      .update(schema.apiKeys)
      .set({ pathPrefixes: [`space:${designSpace.id}:only`] })
      .where(eq(schema.apiKeys.id, designOnlyPrefixed.key.id));
    expect((await verifyToken(designOnlyPrefixed.token))?.pathPrefixes).toEqual([
      `space:${designSpace.id}:only`,
    ]);

    // Delete `design` space
    const delDesignRes = await deleteSpaceRoute(
      makeRequest('/api/admin/spaces/design', {
        method: 'DELETE',
        cookie: owner.cookie,
      }),
      slugContext('design'),
    );
    expect(delDesignRes.status).toBe(200);

    // Key with remaining main prefix stays active with ONLY space_main prefix left
    const bothAfter = await verifyToken(bothPrefixed.token);
    expect(bothAfter).not.toBeNull();
    expect(bothAfter?.spaceIds).toEqual([DEFAULT_SPACE_ID]);
    expect(bothAfter?.pathPrefixes).toEqual([`space:${DEFAULT_SPACE_ID}:guides`]);

    // Key whose prefix list became empty MUST be revoked immediately (never becomes wildcard on main!)
    expect(await verifyToken(designOnlyPrefixed.token)).toBeNull();

    const db = getDb();
    const [revokedRow] = await db
      .select({
        pathPrefixes: schema.apiKeys.pathPrefixes,
        revokedAt: schema.apiKeys.revokedAt,
      })
      .from(schema.apiKeys)
      .where(eq(schema.apiKeys.id, designOnlyPrefixed.key.id));
    expect(revokedRow?.pathPrefixes).toEqual([]);
    expect(revokedRow?.revokedAt).not.toBeNull();
  });

  it('blocks starter content/docs slugs on unseeded DB when seeding is enabled, and allows them when NEXTSTIAN_SKIP_STARTER_SEED=1 with empty main', async () => {
    const prevSkip = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
    try {
      // 1. Seeding enabled (env unset) & space_main unseeded -> blocks starter top-level names (409)
      delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
      await resetDbForTests({ dataDir: 'memory://' });
      const owner = await setupOwner();

      const db = getDb();
      const [mainSpace] = await db
        .select({ seededAt: schema.spaces.seededAt })
        .from(schema.spaces)
        .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
      expect(mainSpace?.seededAt).toBeNull();

      for (const collidingSlug of ['mcp', 'index', 'ai', 'architecture']) {
        const res = await createSpaceRoute(
          makeRequest('/api/admin/spaces', {
            cookie: owner.cookie,
            body: { slug: collidingSlug, name: `Collide ${collidingSlug}` },
          }),
        );
        expect(res.status, `expected 409 for unseeded starter slug "${collidingSlug}"`).toBe(409);
      }

      // Non-colliding slug succeeds cleanly
      const okRes = await createSpaceRoute(
        makeRequest('/api/admin/spaces', {
          cookie: owner.cookie,
          body: { slug: 'product-docs', name: 'Product Docs' },
        }),
      );
      expect(okRes.status).toBe(201);

      // 2. Even when `main` already contains unrelated live documents (`hello.mdx`),
      // NEXTSTIAN_SKIP_STARTER_SEED=1 must skip the starter content/docs guard and allow creating `mcp`,
      // while still blocking slugs that collide with an ACTUAL live document in `main` (`hello`).
      process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
      const now = new Date();
      await db.insert(schema.documents).values({
        id: 'doc_hello_unrelated',
        spaceId: DEFAULT_SPACE_ID,
        path: 'hello.mdx',
        title: 'Hello',
        description: '',
        content: '---\ntitle: Hello\n---\n\n# Hello\n',
        frontmatter: { title: 'Hello' },
        contentHash: 'hash_hello_unrelated',
        version: 1,
        createdAt: now,
        updatedAt: now,
      });

      const mcpSpaceRes = await createSpaceRoute(
        makeRequest('/api/admin/spaces', {
          cookie: owner.cookie,
          body: { slug: 'mcp', name: 'MCP Space' },
        }),
      );
      expect(mcpSpaceRes.status).toBe(201);
      expect((await mcpSpaceRes.json()).space.slug).toBe('mcp');

      // Actual live document `hello.mdx` in `main` still blocks creating space `hello` with 409
      const helloConflictRes = await createSpaceRoute(
        makeRequest('/api/admin/spaces', {
          cookie: owner.cookie,
          body: { slug: 'hello', name: 'Hello Conflict' },
        }),
      );
      expect(helloConflictRes.status).toBe(409);
    } finally {
      if (prevSkip === undefined) {
        delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
      } else {
        process.env.NEXTSTIAN_SKIP_STARTER_SEED = prevSkip;
      }
    }
  });

  it('does not touch space_main membership or version when previousSiteRole === nextSiteRole, while still demoting site admin -> member', async () => {
    const owner = await setupOwner();
    const db = getDb();

    const viewerMember = await inviteUser(owner.cookie, {
      email: 'viewer-only@example.com',
      name: 'Viewer Member',
      role: 'member',
    });
    const siteAdmin = await inviteUser(owner.cookie, {
      email: 'demote-admin@example.com',
      name: 'Site Admin',
      role: 'admin',
    });

    // Explicitly set viewerMember's main space role to `viewer`
    const setViewerRes = await patchSpaceMemberRoute(
      makeRequest('/api/admin/spaces/main/members', {
        method: 'PATCH',
        cookie: owner.cookie,
        body: { userId: viewerMember.user.id, role: 'viewer' },
      }),
      slugContext('main'),
    );
    expect(setViewerRes.status).toBe(200);

    // Case 1: Idempotent PATCH role: 'member' on a member who is 'viewer' in space_main must keep 'viewer'
    const noopMemberPatch = await patchUserRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: owner.cookie,
        body: { id: viewerMember.user.id, action: 'role', role: 'member' },
      }),
    );
    expect(noopMemberPatch.status).toBe(200);

    const [viewerRoleAfter] = await db
      .select({ role: schema.spaceMembers.role })
      .from(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID),
          eq(schema.spaceMembers.userId, viewerMember.user.id),
        ),
      );
    expect(viewerRoleAfter?.role).toBe('viewer');

    // Case 2: No-op PATCH role: 'admin' on a site admin who was explicitly set to 'viewer' in space_main
    // must NOT re-promote them to 'admin' and must NOT bump space_main.version
    const setAdminToViewerRes = await patchSpaceMemberRoute(
      makeRequest('/api/admin/spaces/main/members', {
        method: 'PATCH',
        cookie: owner.cookie,
        body: { userId: siteAdmin.user.id, role: 'viewer' },
      }),
      slugContext('main'),
    );
    expect(setAdminToViewerRes.status).toBe(200);

    const [mainBeforeNoop] = await db
      .select({ version: schema.spaces.version })
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));

    const noopAdminPatch = await patchUserRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: owner.cookie,
        body: { id: siteAdmin.user.id, action: 'role', role: 'admin' },
      }),
    );
    expect(noopAdminPatch.status).toBe(200);

    const [adminNoopRoleAfter] = await db
      .select({ role: schema.spaceMembers.role })
      .from(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID),
          eq(schema.spaceMembers.userId, siteAdmin.user.id),
        ),
      );
    expect(adminNoopRoleAfter?.role).toBe('viewer');

    const [mainAfterNoop] = await db
      .select({ version: schema.spaces.version })
      .from(schema.spaces)
      .where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    expect(mainAfterNoop?.version).toBe(mainBeforeNoop?.version);

    // Restore siteAdmin to 'admin' in space_main before testing demotion to site 'member'
    const restoreAdminRes = await patchSpaceMemberRoute(
      makeRequest('/api/admin/spaces/main/members', {
        method: 'PATCH',
        cookie: owner.cookie,
        body: { userId: siteAdmin.user.id, role: 'admin' },
      }),
      slugContext('main'),
    );
    expect(restoreAdminRes.status).toBe(200);

    // Case 3: Demoting a site admin whose space_main role is 'admin' downgrades them to 'editor'
    const demoteAdminRes = await patchUserRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: owner.cookie,
        body: { id: siteAdmin.user.id, action: 'role', role: 'member' },
      }),
    );
    expect(demoteAdminRes.status).toBe(200);

    const [demotedRoleAfter] = await db
      .select({ role: schema.spaceMembers.role })
      .from(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID),
          eq(schema.spaceMembers.userId, siteAdmin.user.id),
        ),
      );
    expect(demotedRoleAfter?.role).toBe('editor');

    // Case 4: Site admin explicitly downgraded to 'viewer' in space_main, then demoted to site 'member' -> stays 'viewer'
    const adminAsViewer = await inviteUser(owner.cookie, {
      email: 'admin-viewer@example.com',
      name: 'Admin Viewer',
      role: 'admin',
    });
    const lowerAdminToViewer = await patchSpaceMemberRoute(
      makeRequest('/api/admin/spaces/main/members', {
        method: 'PATCH',
        cookie: owner.cookie,
        body: { userId: adminAsViewer.user.id, role: 'viewer' },
      }),
      slugContext('main'),
    );
    expect(lowerAdminToViewer.status).toBe(200);

    const demoteAdminViewer = await patchUserRoute(
      makeRequest('/api/admin/users', {
        method: 'PATCH',
        cookie: owner.cookie,
        body: { id: adminAsViewer.user.id, action: 'role', role: 'member' },
      }),
    );
    expect(demoteAdminViewer.status).toBe(200);

    const [adminViewerRoleAfter] = await db
      .select({ role: schema.spaceMembers.role })
      .from(schema.spaceMembers)
      .where(
        and(
          eq(schema.spaceMembers.spaceId, DEFAULT_SPACE_ID),
          eq(schema.spaceMembers.userId, adminAsViewer.user.id),
        ),
      );
    expect(adminViewerRoleAfter?.role).toBe('viewer');
  });

  it('concurrently deleting two spaces locks api_keys in deterministic order and revokes shared keys with zero orphans', async () => {
    const owner = await setupOwner();

    const alphaRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'alpha-del', name: 'Alpha Delete' },
      }),
    );
    expect(alphaRes.status).toBe(201);
    const alpha = (await alphaRes.json()).space;

    const betaRes = await createSpaceRoute(
      makeRequest('/api/admin/spaces', {
        cookie: owner.cookie,
        body: { slug: 'beta-del', name: 'Beta Delete' },
      }),
    );
    expect(betaRes.status).toBe(201);
    const beta = (await betaRes.json()).space;

    // Issue a key bound strictly to [alpha, beta] and verify default writeMode === 'propose'
    const sharedKeyRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: owner.cookie,
        body: {
          name: 'Shared Alpha Beta Key',
          scopes: ['read', 'write'],
          pathPrefixes: ['alpha-del/*', 'beta-del/*'],
          spaceIds: [alpha.id, beta.id],
        },
      }),
    );
    expect(sharedKeyRes.status).toBe(200);
    const sharedKey = await sharedKeyRes.json();

    const verifiedBefore = await verifyToken(sharedKey.token);
    expect(verifiedBefore).not.toBeNull();
    expect(verifiedBefore?.writeMode).toBe('propose');

    // Update writeMode directly in DB to verify verifyToken passes through 'direct'
    const db = getDb();
    await db
      .update(schema.apiKeys)
      .set({ writeMode: 'direct' })
      .where(eq(schema.apiKeys.id, sharedKey.key.id));
    expect((await verifyToken(sharedKey.token))?.writeMode).toBe('direct');

    // Concurrently delete both spaces
    const [delAlphaRes, delBetaRes] = await Promise.all([
      deleteSpaceRoute(
        makeRequest('/api/admin/spaces/alpha-del', {
          method: 'DELETE',
          cookie: owner.cookie,
        }),
        slugContext('alpha-del'),
      ),
      deleteSpaceRoute(
        makeRequest('/api/admin/spaces/beta-del', {
          method: 'DELETE',
          cookie: owner.cookie,
        }),
        slugContext('beta-del'),
      ),
    ]);
    expect(delAlphaRes.status).toBe(200);
    expect(delBetaRes.status).toBe(200);

    // Shared key must be fully revoked with empty spaceIds & pathPrefixes (never left orphaned/active)
    expect(await verifyToken(sharedKey.token)).toBeNull();
    const [keyAfter] = await db
      .select({
        spaceIds: schema.apiKeys.spaceIds,
        pathPrefixes: schema.apiKeys.pathPrefixes,
        revokedAt: schema.apiKeys.revokedAt,
      })
      .from(schema.apiKeys)
      .where(eq(schema.apiKeys.id, sharedKey.key.id));
    expect(keyAfter?.spaceIds).toEqual([]);
    expect(keyAfter?.pathPrefixes).toEqual([]);
    expect(keyAfter?.revokedAt).not.toBeNull();
  });

  it('disambiguates single-space main subdirectory named "main" (space:space_main:main -> "main/main") from whole-space "main"', async () => {
    const owner = await setupOwner();

    const wholeSpaceRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: owner.cookie,
        body: {
          name: 'Whole Main Key',
          scopes: ['read'],
          pathPrefixes: ['*'],
        },
      }),
    );
    expect(wholeSpaceRes.status).toBe(200);
    const wholeSpaceBody = await wholeSpaceRes.json();
    expect(wholeSpaceBody.key.pathPrefixes).toEqual(['main']);
    expect((await verifyToken(wholeSpaceBody.token))?.pathPrefixes).toEqual([
      `space:${DEFAULT_SPACE_ID}:`,
    ]);

    const mainSubdirRes = await issueKeyRoute(
      makeRequest('/api/admin/keys', {
        cookie: owner.cookie,
        body: {
          name: 'Main Subdir Key',
          scopes: ['read'],
          pathPrefixes: ['main/main/*', 'main/main/nested/*', 'main/mcp/*'],
        },
      }),
    );
    expect(mainSubdirRes.status).toBe(200);
    const mainSubdirBody = await mainSubdirRes.json();
    expect(mainSubdirBody.key.pathPrefixes).toEqual(['main/main', 'main/main/nested', 'mcp']);
    expect((await verifyToken(mainSubdirBody.token))?.pathPrefixes).toEqual([
      `space:${DEFAULT_SPACE_ID}:main`,
      `space:${DEFAULT_SPACE_ID}:main/nested`,
      `space:${DEFAULT_SPACE_ID}:mcp`,
    ]);

    // Verify GET /api/admin/keys formats them identically and unambiguously
    const listRes = await listKeysRoute(
      makeRequest('/api/admin/keys', { method: 'GET', cookie: owner.cookie }),
    );
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()).keys as Array<{ id: string; pathPrefixes: string[] }>;
    expect(listed.find((k) => k.id === wholeSpaceBody.key.id)?.pathPrefixes).toEqual(['main']);
    expect(listed.find((k) => k.id === mainSubdirBody.key.id)?.pathPrefixes).toEqual([
      'main/main',
      'main/main/nested',
      'mcp',
    ]);
  });
});
