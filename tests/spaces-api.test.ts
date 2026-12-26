import { and, eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POST as createInvitationRoute } from '@/app/api/admin/invitations/route';
import {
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
import { PATCH as patchUserRoute } from '@/app/api/admin/users/route';
import { POST as postInviteRoute } from '@/app/api/auth/invite/route';
import { POST as postSetupRoute } from '@/app/api/auth/setup/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { verifyToken } from '@/lib/auth/keys';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { intersectSpaceKeyScopes } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, getDb, resetDbForTests, schema } from '@/lib/db';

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
}, 20_000);

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  resetAuthCache();
  resetRateLimitsForTests();
}, 20_000);

afterAll(async () => {
  await closeDb();
}, 20_000);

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

    // Verify space_main memberships: admin -> admin, member -> editor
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
    expect(memberMain[0].role).toBe('editor');

    // Verify neither admin nor member was auto-added to the private space
    const privMembers = await db
      .select()
      .from(schema.spaceMembers)
      .where(eq(schema.spaceMembers.spaceId, privSpace.id));
    expect(privMembers.map((m) => m.userId)).toEqual([owner.user.id]);
  }, 20_000);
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
  }, 20_000);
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
  }, 20_000);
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
  }, 20_000);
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
  }, 20_000);
});
