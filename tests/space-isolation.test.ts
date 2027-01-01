import { createHash, randomBytes } from 'node:crypto';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { eq } from 'drizzle-orm';
import { strToU8, zipSync } from 'fflate';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DELETE as docDeleteRoute,
  GET as docGetRoute,
  POST as docPostRoute,
  PUT as docPutRoute,
} from '@/app/api/admin/doc/route';
import { GET as exportRoute } from '@/app/api/admin/export/route';
import { POST as importRoute } from '@/app/api/admin/import/route';
import { POST as createInvitationRoute } from '@/app/api/admin/invitations/route';
import {
  DELETE as revokeKeyRoute,
  GET as listKeysRoute,
  POST as issueKeyRoute,
} from '@/app/api/admin/keys/route';
import {
  GET as revisionsGetRoute,
  POST as restoreRevisionRoute,
} from '@/app/api/admin/revisions/route';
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
import { POST as mcpPostRoute } from '@/app/api/mcp/route';
import { GET as searchRoute } from '@/app/api/search/route';
import { GET as statsRoute } from '@/app/api/stats/route';
import { GET as llmsFullRoute } from '@/app/llms-full.txt/route';
import { GET as llmsMdxRoute } from '@/app/llms.mdx/[...path]/route';
import { GET as llmsTxtRoute } from '@/app/llms.txt/route';
import { resetAuthCache } from '@/lib/auth/better-auth';
import { verifyToken } from '@/lib/auth/keys';
import { resolvePrincipal } from '@/lib/auth/principal';
import { resetRateLimitsForTests } from '@/lib/auth/rate-limit';
import { ANONYMOUS_PRINCIPAL, type Principal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, getDb, getDbTarget, resetDbForTests, schema } from '@/lib/db';
import { migrateLegacyApiKeyPrefixes, runMigrations } from '@/lib/db/migrate';
import { parseDocsRouteSlug } from '@/lib/docs/paths';
import * as docs from '@/lib/docs/service';
import { buildSource, clearSearchCacheForTests } from '@/lib/docs/source';
import { DocsError } from '@/lib/errors';
import { createDocsMcpServer } from '@/lib/mcp/server';

const ENV_KEYS = [
  'BETTER_AUTH_SECRET',
  'BETTER_AUTH_URL',
  'NEXTSTIAN_SETUP_TOKEN',
  'NEXTSTIAN_SKIP_STARTER_SEED',
] as const;

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

const PUBLIC_SECRET = 'MAIN_PUBLIC_SUNSHINE_TOKEN';
const INTERNAL_SECRET = 'INTERNAL_COBALT_ROADMAP_TOKEN';
const PRIVATE_SECRET = 'PRIVATE_OBSIDIAN_LAUNCHCODE_TOKEN';
const PRIVATE_SUB_SECRET = 'PRIVATE_RESTRICTED_SUBFOLDER_TOKEN';

function extractCookie(response: Response): string {
  const maybeGetSetCookie = (
    response.headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie;
  const list =
    typeof maybeGetSetCookie === 'function'
      ? maybeGetSetCookie.call(response.headers)
      : response.headers.get('set-cookie')
        ? [response.headers.get('set-cookie')!]
        : [];
  return list.map((entry) => entry.split(';')[0]).join('; ');
}

function makeReq(
  urlPath: string,
  options: {
    method?: string;
    body?: unknown;
    cookie?: string;
    bearer?: string;
    rawAuth?: string;
    headers?: Record<string, string>;
  } = {},
): Request {
  const origin = 'http://127.0.0.1:3000';
  const headers = new Headers({
    host: '127.0.0.1:3000',
    ...(options.headers ?? {}),
  });
  if (options.cookie) headers.set('cookie', options.cookie);
  if (options.bearer !== undefined) headers.set('authorization', `Bearer ${options.bearer}`);
  if (options.rawAuth !== undefined) headers.set('authorization', options.rawAuth);
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  return new Request(`${origin}${urlPath}`, {
    method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

function slugCtx(slug: string) {
  return { params: Promise.resolve({ slug }) };
}

function mdxCtx(path: string[]) {
  return { params: Promise.resolve({ path }) } as Parameters<typeof llmsMdxRoute>[1];
}

function assertPrivateNoStore(response: Response, label: string) {
  const cc = response.headers.get('cache-control') ?? '';
  expect(cc, `${label} missing private, no-store`).toContain('private');
  expect(cc, `${label} missing no-store`).toContain('no-store');
}

async function callMcp(principal: Principal, toolName: string, args: Record<string, unknown> = {}) {
  const server = createDocsMcpServer(principal);
  const client = new Client({ name: 'matrix-test-client', version: '0.3.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const res = await client.callTool({ name: toolName, arguments: args });
    const content = (res.content ?? []) as Array<{ type: string; text?: string }>;
    const text = content.find((c) => c.type === 'text')?.text ?? '';
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      // plain markdown text (list_pages / get_page)
    }
    return { isError: Boolean(res.isError), text, data: data as Record<string, unknown> };
  } finally {
    await client.close();
    await server.close();
  }
}

async function inviteAndAccept(
  ownerCookie: string,
  opts: { email: string; name: string; role: 'admin' | 'member'; password: string },
) {
  const invRes = await createInvitationRoute(
    makeReq('/api/admin/invitations', {
      cookie: ownerCookie,
      body: { email: opts.email, role: opts.role },
    }),
  );
  expect(invRes.status).toBe(200);
  const { token } = (await invRes.json()) as { token: string };

  const accRes = await postInviteRoute(
    makeReq('/api/auth/invite', {
      body: {
        action: 'accept',
        token,
        email: opts.email,
        name: opts.name,
        password: opts.password,
      },
    }),
  );
  expect(accRes.status).toBe(201);
  const payload = (await accRes.json()) as { user: { id: string; email: string; name: string; role: string } };
  return { user: payload.user, cookie: extractCookie(accRes) };
}

async function issueUserKey(
  cookie: string,
  input: { name: string; scopes: string[]; pathPrefixes: string[]; spaceIds?: string[] },
) {
  const res = await issueKeyRoute(
    makeReq('/api/admin/keys', {
      cookie,
      body: { writeMode: 'direct', ...input },
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { token: string; key: { id: string; spaceIds: string[] } };
}

/**
 * Mirrors `/docs/[[...slug]]` page & `generateMetadata` lookup so we verify identical 404 behavior
 * and zero `<title>` leakage between hidden private spaces and non-existent spaces.
 */
async function resolveDocsPageOutlet(principal: Principal, slugSegments: string[]) {
  const visibleSpaces = await docs.listVisibleSpaceSlugs(principal);
  const parsed = parseDocsRouteSlug(slugSegments, visibleSpaces);
  if (!parsed.hasExplicitSpace) {
    try {
      const source = await buildSource(principal, parsed.spaceSlug);
      const legacy = source.getPage(parsed.docSlug);
      if (!legacy) return { status: 404 as const, title: null };
      return { status: 307 as const, title: null };
    } catch (error) {
      if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) {
        return { status: 404 as const, title: null };
      }
      throw error;
    }
  }
  try {
    const source = await buildSource(principal, parsed.spaceSlug);
    const page = source.getPage(parsed.docSlug);
    if (!page) return { status: 404 as const, title: null };
    return { status: 200 as const, title: page.data.title };
  } catch (error) {
    if (error instanceof DocsError && (error.code === 'not_found' || error.code === 'forbidden')) {
      return { status: 404 as const, title: null };
    }
    throw error;
  }
}

beforeEach(async () => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  process.env.BETTER_AUTH_SECRET = 'space-isolation-matrix-secret-v03-9999999999';
  process.env.NEXTSTIAN_SETUP_TOKEN = 'space-isolation-setup-token-v03-24chars';
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  resetAuthCache();
  resetRateLimitsForTests();
  clearSearchCacheForTests();
  await resetDbForTests({ dataDir: 'memory://' });
}, 25_000);

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  resetAuthCache();
  resetRateLimitsForTests();
  clearSearchCacheForTests();
});

afterAll(async () => {
  await closeDb();
});

describe('v0.3 identity × outlet space isolation security matrix', () => {
  async function seedMatrixEnvironment() {
    // 1. Site Owner
    const setupRes = await postSetupRoute(
      makeReq('/api/auth/setup', {
        body: {
          setupToken: process.env.NEXTSTIAN_SETUP_TOKEN,
          email: 'owner@example.com',
          name: 'Alice Owner',
          password: 'OwnerPassword123!',
        },
      }),
    );
    expect(setupRes.status).toBe(201);
    const ownerCookie = extractCookie(setupRes);
    const ownerUser = (await setupRes.json()).user as { id: string };

    // 2. Invite users covering every identity class
    const nonMemberSiteAdmin = await inviteAndAccept(ownerCookie, {
      email: 'site-admin-outsider@example.com',
      name: 'Carl OutsiderAdmin',
      role: 'admin',
      password: 'Password123!',
    });
    const nonMemberSiteMember = await inviteAndAccept(ownerCookie, {
      email: 'site-member-outsider@example.com',
      name: 'Dana OutsiderMember',
      role: 'member',
      password: 'Password123!',
    });
    const privViewer = await inviteAndAccept(ownerCookie, {
      email: 'priv-viewer@example.com',
      name: 'Eve Viewer',
      role: 'member',
      password: 'Password123!',
    });
    const privEditor = await inviteAndAccept(ownerCookie, {
      email: 'priv-editor@example.com',
      name: 'Frank Editor',
      role: 'member',
      password: 'Password123!',
    });
    const privAdmin = await inviteAndAccept(ownerCookie, {
      email: 'priv-admin@example.com',
      name: 'Grace SpaceAdmin',
      role: 'member',
      password: 'Password123!',
    });
    const ephemeralMember = await inviteAndAccept(ownerCookie, {
      email: 'ephemeral@example.com',
      name: 'Henry Ephemeral',
      role: 'admin',
      password: 'Password123!',
    });

    // 3. Create internal space `team-hub` and private space `secret-lab`
    const teamRes = await createSpaceRoute(
      makeReq('/api/admin/spaces', {
        cookie: ownerCookie,
        body: {
          slug: 'team-hub',
          name: 'Team Hub',
          description: 'Internal team docs',
          visibility: 'internal',
          allowMcpWrite: true,
        },
      }),
    );
    expect(teamRes.status).toBe(201);
    const teamSpace = (await teamRes.json()).space as { id: string; slug: string };

    const secretRes = await createSpaceRoute(
      makeReq('/api/admin/spaces', {
        cookie: ownerCookie,
        body: {
          slug: 'secret-lab',
          name: 'Secret Lab',
          description: 'Classified space',
          visibility: 'private',
          allowMcpWrite: true,
        },
      }),
    );
    expect(secretRes.status).toBe(201);
    const secretSpace = (await secretRes.json()).space as { id: string; slug: string };

    // Assign explicit memberships on secret-lab
    for (const entry of [
      { userId: privViewer.user.id, role: 'viewer' },
      { userId: privEditor.user.id, role: 'editor' },
      { userId: privAdmin.user.id, role: 'admin' },
      { userId: ephemeralMember.user.id, role: 'admin' },
    ]) {
      const addRes = await addSpaceMemberRoute(
        makeReq('/api/admin/spaces/secret-lab/members', {
          cookie: ownerCookie,
          body: entry,
        }),
        slugCtx('secret-lab'),
      );
      expect(addRes.status).toBe(201);
    }

    // 4. Seed documents across all 3 spaces
    const ownerPrincipal = await resolvePrincipal(makeReq('/docs', { cookie: ownerCookie }));

    await docs.createDoc(ownerPrincipal, {
      path: 'index.mdx',
      space: 'main',
      title: 'Public Welcome',
      content: `## Public Overview\n\n${PUBLIC_SECRET}\n`,
    });
    await docs.createDoc(ownerPrincipal, {
      path: 'handbook.mdx',
      space: 'team-hub',
      title: 'Team Handbook',
      content: `## Internal Guide\n\n${INTERNAL_SECRET}\n`,
    });
    const vaultV1 = await docs.createDoc(ownerPrincipal, {
      path: 'vault.mdx',
      space: 'secret-lab',
      title: 'Classified Vault',
      content: `## Launch Procedure\n\n${PRIVATE_SECRET} v1\n`,
    });
    await docs.patchSection(ownerPrincipal, {
      path: 'vault.mdx',
      space: 'secret-lab',
      heading: 'Launch Procedure',
      content: `${PRIVATE_SECRET} v2`,
      mode: 'replace',
      expectedVersion: vaultV1.version,
    });
    await docs.createDoc(ownerPrincipal, {
      path: 'sub/restricted.mdx',
      space: 'secret-lab',
      title: 'Restricted Subdoc',
      content: `## Sub Detail\n\n${PRIVATE_SUB_SECRET}\n`,
    });

    // 5. Issue API keys for identities 6, 7, 8, 9, 10
    const mainOnlyReadKey = await issueUserKey(ownerCookie, {
      name: 'Main Only Reader',
      scopes: ['read'],
      pathPrefixes: ['*'],
      spaceIds: [DEFAULT_SPACE_ID],
    });
    const privWriteKey = await issueUserKey(privEditor.cookie, {
      name: 'Secret Lab Writer',
      scopes: ['read', 'write', 'tree', 'delete'],
      pathPrefixes: ['*'],
      spaceIds: [secretSpace.id],
    });
    const privOwnerAdminKey = await issueUserKey(ownerCookie, {
      name: 'Secret Lab Full Admin Key',
      scopes: ['admin'],
      pathPrefixes: ['*'],
      spaceIds: [DEFAULT_SPACE_ID, secretSpace.id],
    });
    const privPrefixRestrictedKey = await issueUserKey(ownerCookie, {
      name: 'Secret Lab Sub-Only Key',
      scopes: ['read'],
      pathPrefixes: ['secret-lab/sub/*'],
      spaceIds: [secretSpace.id],
    });
    const ephemeralAdminKey = await issueUserKey(ephemeralMember.cookie, {
      name: 'Ephemeral Admin Key',
      scopes: ['admin'],
      pathPrefixes: ['*'],
      spaceIds: [secretSpace.id],
    });
    const revokedOwnerKey = await issueUserKey(ownerCookie, {
      name: 'Revoked Owner Key',
      scopes: ['admin'],
      pathPrefixes: ['*'],
      spaceIds: [DEFAULT_SPACE_ID, secretSpace.id],
    });
    const revokeRes = await revokeKeyRoute(
      makeReq('/api/admin/keys', {
        method: 'DELETE',
        cookie: ownerCookie,
        body: { id: revokedOwnerKey.key.id },
      }),
    );
    expect(revokeRes.status).toBe(200);

    return {
      ownerCookie,
      ownerUser,
      ownerPrincipal,
      nonMemberSiteAdmin,
      nonMemberSiteMember,
      privViewer,
      privEditor,
      privAdmin,
      ephemeralMember,
      teamSpace,
      secretSpace,
      mainOnlyReadKey,
      privWriteKey,
      privOwnerAdminKey,
      privPrefixRestrictedKey,
      ephemeralAdminKey,
      revokedOwnerKey,
    };
  }

  it('enforces uniform 404 isolation, zero cache/title/layout leakage, and strict Cache-Control across identities 1–7 and all outlets', async () => {
    const env = await seedMatrixEnvironment();

    // Prime the search cache first with an authorized user (site Owner & space Admin)
    const ownerSearch = await searchRoute(
      makeReq(`/api/search?query=${PRIVATE_SECRET}`, { cookie: env.ownerCookie }),
    );
    expect(ownerSearch.status).toBe(200);
    assertPrivateNoStore(ownerSearch, 'owner /api/search');
    expect(await ownerSearch.text()).toContain(PRIVATE_SECRET);

    const privAdminSearch = await searchRoute(
      makeReq(`/api/search?space=secret-lab&query=${PRIVATE_SECRET}`, { cookie: env.privAdmin.cookie }),
    );
    expect(privAdminSearch.status).toBe(200);
    assertPrivateNoStore(privAdminSearch, 'privAdmin /api/search');
    expect(await privAdminSearch.text()).toContain(PRIVATE_SECRET);

    // Identities that MUST have ZERO visibility into `secret-lab` (uniform 404 identical to ghost-space-xyz)
    const unauthorizedCases: Array<{
      label: string;
      reqOpts: { cookie?: string; bearer?: string };
      expectInternalVisible: boolean;
    }> = [
      { label: '1. anonymous', reqOpts: {}, expectInternalVisible: false },
      {
        label: '2a. non-member site member',
        reqOpts: { cookie: env.nonMemberSiteMember.cookie },
        expectInternalVisible: true,
      },
      {
        label: '2b. non-member site admin',
        reqOpts: { cookie: env.nonMemberSiteAdmin.cookie },
        expectInternalVisible: true,
      },
      {
        label: '6. main-only read API key',
        reqOpts: { bearer: env.mainOnlyReadKey.token },
        expectInternalVisible: false,
      },
    ];

    for (const c of unauthorizedCases) {
      const principal = await resolvePrincipal(makeReq('/docs', c.reqOpts));

      // Outlet A: /docs/<space>/<slug> page & generateMetadata title -> uniform 404 vs ghost-space-xyz
      const secretPage = await resolveDocsPageOutlet(principal, ['secret-lab', 'vault']);
      const ghostPage = await resolveDocsPageOutlet(principal, ['ghost-space-xyz', 'vault']);
      expect(secretPage, `${c.label} /docs/secret-lab/vault`).toEqual({ status: 404, title: null });
      expect(ghostPage, `${c.label} /docs/ghost-space-xyz/vault`).toEqual({ status: 404, title: null });

      // Outlet B: Layout space list (/api/admin/spaces) -> zero private space leakage
      const spacesRes = await listSpacesRoute(makeReq('/api/admin/spaces', c.reqOpts));
      expect(spacesRes.status).toBe(200);
      if (principal.kind !== 'anonymous') assertPrivateNoStore(spacesRes, `${c.label} /api/admin/spaces`);
      const spaceSlugs = ((await spacesRes.json()).spaces as Array<{ slug: string }>).map((s) => s.slug);
      expect(spaceSlugs, `${c.label} spaces list`).not.toContain('secret-lab');
      if (c.expectInternalVisible) {
        expect(spaceSlugs).toContain('team-hub');
      } else {
        expect(spaceSlugs).not.toContain('team-hub');
      }

      // Outlet C: /api/admin/spaces/[slug] & /members -> uniform 404 vs ghost-space-xyz
      const secretMeta = await getSpaceRoute(
        makeReq('/api/admin/spaces/secret-lab', c.reqOpts),
        slugCtx('secret-lab'),
      );
      const ghostMeta = await getSpaceRoute(
        makeReq('/api/admin/spaces/ghost-space-xyz', c.reqOpts),
        slugCtx('ghost-space-xyz'),
      );
      expect(secretMeta.status).toBe(404);
      expect(ghostMeta.status).toBe(404);
      assertPrivateNoStore(secretMeta, `${c.label} secret space 404`);

      const secretMembers = await listSpaceMembersRoute(
        makeReq('/api/admin/spaces/secret-lab/members', c.reqOpts),
        slugCtx('secret-lab'),
      );
      expect(secretMembers.status).toBe(404);
      assertPrivateNoStore(secretMembers, `${c.label} secret members 404`);

      // Outlet D: /docs/<space>/<slug>.md (/llms.mdx/[...path]) -> uniform 404
      const secretMd = await llmsMdxRoute(
        makeReq('/llms.mdx/docs/secret-lab/vault.md', c.reqOpts),
        mdxCtx(['docs', 'secret-lab', 'vault.md']),
      );
      const ghostMd = await llmsMdxRoute(
        makeReq('/llms.mdx/docs/ghost-space-xyz/vault.md', c.reqOpts),
        mdxCtx(['docs', 'ghost-space-xyz', 'vault.md']),
      );
      expect(secretMd.status).toBe(404);
      expect(ghostMd.status).toBe(404);
      assertPrivateNoStore(secretMd, `${c.label} secret md 404`);

      // Outlet E: /llms.txt & /llms-full.txt (global & ?space=secret-lab)
      for (const [name, routeFn, pathUrl] of [
        ['llms.txt', llmsTxtRoute, '/llms.txt'],
        ['llms-full.txt', llmsFullRoute, '/llms-full.txt'],
      ] as const) {
        const globalRes = await routeFn(makeReq(pathUrl, c.reqOpts));
        expect(globalRes.status).toBe(200);
        if (principal.kind !== 'anonymous') assertPrivateNoStore(globalRes, `${c.label} ${name}`);
        const text = await globalRes.text();
        expect(text, `${c.label} ${name} leaked private`).not.toContain(PRIVATE_SECRET);
        expect(text, `${c.label} ${name} leaked private title`).not.toContain('Classified Vault');
        if (!c.expectInternalVisible) {
          expect(text, `${c.label} ${name} leaked internal`).not.toContain(INTERNAL_SECRET);
        }

        const scopedSecret = await routeFn(makeReq(`${pathUrl}?space=secret-lab`, c.reqOpts));
        const scopedGhost = await routeFn(makeReq(`${pathUrl}?space=ghost-space-xyz`, c.reqOpts));
        expect(scopedSecret.status).toBe(404);
        expect(scopedGhost.status).toBe(404);
        assertPrivateNoStore(scopedSecret, `${c.label} ${name}?space=secret-lab 404`);
      }

      // Outlet F: /api/search (even IMMEDIATELY after owner/admin primed the search cache!)
      const globalSearch = await searchRoute(
        makeReq(`/api/search?query=${PRIVATE_SECRET}`, c.reqOpts),
      );
      expect(globalSearch.status).toBe(200);
      expect(await globalSearch.json(), `${c.label} search cache isolation`).toEqual([]);

      const scopedSearchSecret = await searchRoute(
        makeReq(`/api/search?space=secret-lab&query=${PRIVATE_SECRET}`, c.reqOpts),
      );
      const scopedSearchGhost = await searchRoute(
        makeReq(`/api/search?space=ghost-space-xyz&query=${PRIVATE_SECRET}`, c.reqOpts),
      );
      expect(scopedSearchSecret.status).toBe(404);
      expect(scopedSearchGhost.status).toBe(404);
      assertPrivateNoStore(scopedSearchSecret, `${c.label} search 404`);

      // Outlet G: /api/stats?space=secret-lab vs ghost-space-xyz
      const secretStats = await statsRoute(makeReq('/api/stats?space=secret-lab', c.reqOpts));
      const ghostStats = await statsRoute(makeReq('/api/stats?space=ghost-space-xyz', c.reqOpts));
      expect(secretStats.status).toBe(404);
      expect(ghostStats.status).toBe(404);
      assertPrivateNoStore(secretStats, `${c.label} stats 404`);

      // Outlet H: /api/admin/export?space=secret-lab (401 for anon/api_key, 404 for logged-in non-member)
      const secretExport = await exportRoute(makeReq('/api/admin/export?space=secret-lab', c.reqOpts));
      if (principal.kind === 'user') {
        expect(secretExport.status).toBe(404);
      } else {
        expect(secretExport.status).toBe(401);
      }
      assertPrivateNoStore(secretExport, `${c.label} export`);

      // Outlet I: MCP tools (when API key or direct MCP principal)
      if (principal.kind === 'api_key') {
        const readRes = await callMcp(principal, 'read_doc', { space: 'secret-lab', path: 'vault.mdx' });
        expect(readRes.isError).toBe(true);
        expect(readRes.data.error).toBe('not_found');

        const treeRes = await callMcp(principal, 'get_tree', { space: 'secret-lab' });
        expect(treeRes.isError).toBe(true);
        expect(treeRes.data.error).toBe('not_found');

        const searchMcp = await callMcp(principal, 'search_docs', { query: PRIVATE_SECRET });
        expect(searchMcp.isError).toBe(false);
        expect(searchMcp.data.hits).toEqual([]);

        const listPages = await callMcp(principal, 'list_pages', {});
        expect(listPages.isError).toBe(false);
        expect(listPages.text).not.toContain('secret-lab');

        const getPage = await callMcp(principal, 'get_page', { url: '/docs/secret-lab/vault' });
        expect(getPage.isError).toBe(true);
        expect(getPage.data.error).toBe('not_found');
      }
    }

    // Prefix-restricted key in the SAME private space must not see cached hits from sibling docs
    const subKeySearchVault = await searchRoute(
      makeReq(`/api/search?space=secret-lab&query=${PRIVATE_SECRET}`, {
        bearer: env.privPrefixRestrictedKey.token,
      }),
    );
    expect(subKeySearchVault.status).toBe(200);
    assertPrivateNoStore(subKeySearchVault, 'prefix key search');
    expect(await subKeySearchVault.json()).toEqual([]);

    const subKeySearchSub = await searchRoute(
      makeReq(`/api/search?space=secret-lab&query=${PRIVATE_SUB_SECRET}`, {
        bearer: env.privPrefixRestrictedKey.token,
      }),
    );
    expect(subKeySearchSub.status).toBe(200);
    expect(await subKeySearchSub.text()).toContain(PRIVATE_SUB_SECRET);

    // Anonymous actor redaction on /api/stats (main space) vs authenticated full actor name
    const anonMainStats = await statsRoute(makeReq('/api/stats?space=main'));
    expect(anonMainStats.status).toBe(200);
    const anonStatsJson = (await anonMainStats.json()) as { docs: Array<{ actor: string }> };
    expect(anonStatsJson.docs.length).toBeGreaterThan(0);
    expect(anonStatsJson.docs[0].actor).toBe('Maintainer');
    expect(JSON.stringify(anonStatsJson)).not.toContain('Alice Owner');

    const authMainStats = await statsRoute(makeReq('/api/stats?space=main', { cookie: env.ownerCookie }));
    expect(authMainStats.status).toBe(200);
    assertPrivateNoStore(authMainStats, 'auth stats');
    const authStatsJson = (await authMainStats.json()) as { docs: Array<{ actor: string }> };
    expect(authStatsJson.docs[0].actor).toBe('Alice Owner');

    // Identities 3, 4, 5: viewer vs editor vs admin role boundaries inside `secret-lab`
    // 3. Viewer: can read /docs, .md, llms, search, stats; CANNOT edit (403), restore (403), export (403), or manage members (403)
    const viewerPrincipal = await resolvePrincipal(makeReq('/docs', { cookie: env.privViewer.cookie }));
    expect(await resolveDocsPageOutlet(viewerPrincipal, ['secret-lab', 'vault'])).toEqual({
      status: 200,
      title: 'Classified Vault',
    });
    const viewerMd = await llmsMdxRoute(
      makeReq('/llms.mdx/docs/secret-lab/vault.md', { cookie: env.privViewer.cookie }),
      mdxCtx(['docs', 'secret-lab', 'vault.md']),
    );
    expect(viewerMd.status).toBe(200);
    assertPrivateNoStore(viewerMd, 'viewer md');

    const viewerPut = await docPutRoute(
      makeReq('/api/admin/doc', {
        method: 'PUT',
        cookie: env.privViewer.cookie,
        body: {
          space: 'secret-lab',
          path: 'vault.mdx',
          content: '---\ntitle: Hacked\n---\n\nviewer write attempt',
          expectedVersion: 2,
        },
      }),
    );
    expect(viewerPut.status).toBe(403);
    assertPrivateNoStore(viewerPut, 'viewer put 403');

    const viewerExport = await exportRoute(
      makeReq('/api/admin/export?space=secret-lab', { cookie: env.privViewer.cookie }),
    );
    expect(viewerExport.status).toBe(403);

    // 4. Editor: can edit (200), CANNOT restore_revision (403), CANNOT export (403), CANNOT manage members (403)
    const editorPut = await docPutRoute(
      makeReq('/api/admin/doc', {
        method: 'PUT',
        cookie: env.privEditor.cookie,
        body: {
          space: 'secret-lab',
          path: 'vault.mdx',
          content: `---\ntitle: Classified Vault\n---\n\n## Launch Procedure\n\n${PRIVATE_SECRET} v3 by editor\n`,
          expectedVersion: 2,
        },
      }),
    );
    expect(editorPut.status).toBe(200);
    assertPrivateNoStore(editorPut, 'editor put');

    const editorRestore = await restoreRevisionRoute(
      makeReq('/api/admin/revisions', {
        cookie: env.privEditor.cookie,
        body: { space: 'secret-lab', path: 'vault.mdx', version: 1, expectedVersion: 3 },
      }),
    );
    expect(editorRestore.status).toBe(403);
    assertPrivateNoStore(editorRestore, 'editor restore 403');

    const editorExport = await exportRoute(
      makeReq('/api/admin/export?space=secret-lab', { cookie: env.privEditor.cookie }),
    );
    expect(editorExport.status).toBe(403);

    const editorMembers = await listSpaceMembersRoute(
      makeReq('/api/admin/spaces/secret-lab/members', { cookie: env.privEditor.cookie }),
      slugCtx('secret-lab'),
    );
    expect(editorMembers.status).toBe(403);

    // 5. Space Admin: CAN restore_revision (200), CAN export (200), CAN list members (200)
    const adminRestore = await restoreRevisionRoute(
      makeReq('/api/admin/revisions', {
        cookie: env.privAdmin.cookie,
        body: { space: 'secret-lab', path: 'vault.mdx', version: 2, expectedVersion: 3 },
      }),
    );
    expect(adminRestore.status).toBe(200);
    assertPrivateNoStore(adminRestore, 'admin restore');

    const adminExport = await exportRoute(
      makeReq('/api/admin/export?space=secret-lab', { cookie: env.privAdmin.cookie }),
    );
    expect(adminExport.status).toBe(200);
    assertPrivateNoStore(adminExport, 'admin export');

    // 7. Space-bound write API key: can read & patch `secret-lab`, cannot cross-space move or access `main`
    const writeKeyPrincipal = await resolvePrincipal(
      makeReq('/api/mcp', { bearer: env.privWriteKey.token }),
    );
    const writeKeyPatch = await callMcp(writeKeyPrincipal, 'patch_section', {
      space: 'secret-lab',
      path: 'vault.mdx',
      heading: 'Launch Procedure',
      content: `${PRIVATE_SECRET} v5 by key`,
      mode: 'replace',
      expectedVersion: 4,
    });
    expect(writeKeyPatch.isError).toBe(false);

    const writeKeyMainRead = await callMcp(writeKeyPrincipal, 'read_doc', {
      space: 'main',
      path: 'index.mdx',
    });
    expect(writeKeyMainRead.isError).toBe(true);
    expect(writeKeyMainRead.data.error).toBe('not_found');

    // Cross-space move_doc rejected even for full admin API key holding both spaces
    const fullAdminKeyPrincipal = await resolvePrincipal(
      makeReq('/api/mcp', { bearer: env.privOwnerAdminKey.token }),
    );
    const crossSpaceMove = await callMcp(fullAdminKeyPrincipal, 'move_doc', {
      from: 'secret-lab/vault.mdx',
      to: 'main/leaked-vault.mdx',
    });
    expect(crossSpaceMove.isError).toBe(true);
    expect(crossSpaceMove.data.error).toBe('bad_request');
  }, 30_000);

  it('enforces immediate dynamic downgrade/removal on API keys (identity 8) and allow_mcp_write=false kill-switch (identity 9)', async () => {
    const env = await seedMatrixEnvironment();

    // Baseline: ephemeralAdminKey can read, patch, list_revisions, and restore_revision in secret-lab
    const ephPrincipal = await resolvePrincipal(
      makeReq('/api/mcp', { bearer: env.ephemeralAdminKey.token }),
    );
    expect((await callMcp(ephPrincipal, 'read_doc', { space: 'secret-lab', path: 'vault.mdx' })).isError).toBe(false);
    expect((await callMcp(ephPrincipal, 'list_revisions', { space: 'secret-lab', path: 'vault.mdx' })).isError).toBe(false);

    // 8a. Demote ephemeral creator from admin -> editor: restore_revision immediately forbidden, patch_section still works
    const demoteToEditor = await patchSpaceMemberRoute(
      makeReq('/api/admin/spaces/secret-lab/members', {
        method: 'PATCH',
        cookie: env.ownerCookie,
        body: { userId: env.ephemeralMember.user.id, role: 'editor' },
      }),
      slugCtx('secret-lab'),
    );
    expect(demoteToEditor.status).toBe(200);

    const ephAfterEditor = await resolvePrincipal(
      makeReq('/api/mcp', { bearer: env.ephemeralAdminKey.token }),
    );
    const restoreAsEditor = await callMcp(ephAfterEditor, 'restore_revision', {
      space: 'secret-lab',
      path: 'vault.mdx',
      version: 1,
      expectedVersion: 2,
    });
    expect(restoreAsEditor.isError).toBe(true);
    expect(restoreAsEditor.data.error).toBe('forbidden');

    const patchAsEditor = await callMcp(ephAfterEditor, 'patch_section', {
      space: 'secret-lab',
      path: 'vault.mdx',
      heading: 'Launch Procedure',
      content: 'editor key patch ok',
      mode: 'replace',
      expectedVersion: 2,
    });
    expect(patchAsEditor.isError).toBe(false);

    // 8b. Demote ephemeral creator from editor -> viewer: patch_section immediately forbidden, read still works
    const demoteToViewer = await patchSpaceMemberRoute(
      makeReq('/api/admin/spaces/secret-lab/members', {
        method: 'PATCH',
        cookie: env.ownerCookie,
        body: { userId: env.ephemeralMember.user.id, role: 'viewer' },
      }),
      slugCtx('secret-lab'),
    );
    expect(demoteToViewer.status).toBe(200);

    const patchAsViewer = await callMcp(ephAfterEditor, 'patch_section', {
      space: 'secret-lab',
      path: 'vault.mdx',
      heading: 'Launch Procedure',
      content: 'viewer key patch denied',
      mode: 'replace',
      expectedVersion: 3,
    });
    expect(patchAsViewer.isError).toBe(true);
    expect(patchAsViewer.data.error).toBe('forbidden');
    expect((await callMcp(ephAfterEditor, 'read_doc', { space: 'secret-lab', path: 'vault.mdx' })).isError).toBe(false);

    // 8c. Remove ephemeral creator from secret-lab completely: old key IMMEDIATELY returns 404 everywhere!
    const removeRes = await deleteSpaceMemberRoute(
      makeReq('/api/admin/spaces/secret-lab/members', {
        method: 'DELETE',
        cookie: env.ownerCookie,
        body: { userId: env.ephemeralMember.user.id },
      }),
      slugCtx('secret-lab'),
    );
    expect(removeRes.status).toBe(200);

    const removedMcpRead = await callMcp(ephAfterEditor, 'read_doc', {
      space: 'secret-lab',
      path: 'vault.mdx',
    });
    expect(removedMcpRead.isError).toBe(true);
    expect(removedMcpRead.data.error).toBe('not_found');

    const removedLlms = await llmsTxtRoute(
      makeReq('/llms.txt?space=secret-lab', { bearer: env.ephemeralAdminKey.token }),
    );
    expect(removedLlms.status).toBe(404);

    const removedSearch = await searchRoute(
      makeReq(`/api/search?space=secret-lab&query=${PRIVATE_SECRET}`, {
        bearer: env.ephemeralAdminKey.token,
      }),
    );
    expect(removedSearch.status).toBe(404);

    const removedStats = await statsRoute(
      makeReq('/api/stats?space=secret-lab', { bearer: env.ephemeralAdminKey.token }),
    );
    expect(removedStats.status).toBe(404);

    // 9. Turn off `allow_mcp_write = false` on secret-lab
    const disableMcpRes = await patchSpaceRoute(
      makeReq('/api/admin/spaces/secret-lab', {
        method: 'PATCH',
        cookie: env.ownerCookie,
        body: { allowMcpWrite: false },
      }),
      slugCtx('secret-lab'),
    );
    expect(disableMcpRes.status).toBe(200);
    expect((await disableMcpRes.json()).space.allowMcpWrite).toBe(false);

    const ownerKeyPrincipal = await resolvePrincipal(
      makeReq('/api/mcp', { bearer: env.privOwnerAdminKey.token }),
    );

    // All MCP write/tree/delete/admin tools MUST fail with forbidden when allow_mcp_write = false
    for (const [toolName, args] of [
      ['patch_section', { space: 'secret-lab', path: 'vault.mdx', heading: 'Launch Procedure', content: 'blocked', mode: 'append', expectedVersion: 3 }],
      ['create_doc', { space: 'secret-lab', path: 'blocked.mdx', title: 'Blocked', content: 'nope' }],
      ['delete_doc', { space: 'secret-lab', path: 'vault.mdx', expectedVersion: 3 }],
      ['restore_revision', { space: 'secret-lab', path: 'vault.mdx', version: 1, expectedVersion: 3 }],
    ] as const) {
      const res = await callMcp(ownerKeyPrincipal, toolName, args);
      expect(res.isError, `MCP ${toolName} should be blocked`).toBe(true);
      expect(res.data.error, `MCP ${toolName} error code`).toBe('forbidden');
    }

    // MCP read tools STILL succeed when allow_mcp_write = false
    expect((await callMcp(ownerKeyPrincipal, 'read_doc', { space: 'secret-lab', path: 'vault.mdx' })).isError).toBe(false);
    expect((await callMcp(ownerKeyPrincipal, 'get_tree', { space: 'secret-lab' })).isError).toBe(false);
    expect((await callMcp(ownerKeyPrincipal, 'get_page', { url: '/docs/secret-lab/vault' })).isError).toBe(false);

    // Web editor (cookie) STILL succeeds when allow_mcp_write = false
    const webEditStillWorks = await docPutRoute(
      makeReq('/api/admin/doc', {
        method: 'PUT',
        cookie: env.privEditor.cookie,
        body: {
          space: 'secret-lab',
          path: 'vault.mdx',
          content: `---\ntitle: Classified Vault\n---\n\n## Launch Procedure\n\n${PRIVATE_SECRET} web edit ok\n`,
          expectedVersion: 3,
        },
      }),
    );
    expect(webEditStillWorks.status).toBe(200);
    assertPrivateNoStore(webEditStillWorks, 'web edit with allowMcpWrite=false');
  }, 30_000);

  it('never falls back to attached Owner Cookie when Authorization Bearer header is invalid, revoked, or malformed (identity 10)', async () => {
    const env = await seedMatrixEnvironment();

    const badAuthVariants: Array<{ label: string; opts: { cookie: string; bearer?: string; rawAuth?: string } }> = [
      {
        label: 'invalid Bearer + Owner Cookie',
        opts: { cookie: env.ownerCookie, bearer: 'sk_doc_invalid_nonexistent_token_99999999' },
      },
      {
        label: 'revoked Owner Bearer + Owner Cookie',
        opts: { cookie: env.ownerCookie, bearer: env.revokedOwnerKey.token },
      },
      {
        label: 'blank Bearer + Owner Cookie',
        opts: { cookie: env.ownerCookie, rawAuth: 'Bearer   ' },
      },
    ];

    for (const variant of badAuthVariants) {
      // resolvePrincipal must return ANONYMOUS_PRINCIPAL
      const principal = await resolvePrincipal(makeReq('/docs', variant.opts));
      expect(principal, variant.label).toEqual(ANONYMOUS_PRINCIPAL);

      // /api/admin/spaces must NOT list secret-lab or team-hub
      const spacesRes = await listSpacesRoute(makeReq('/api/admin/spaces', variant.opts));
      expect(spacesRes.status).toBe(200);
      const slugs = ((await spacesRes.json()).spaces as Array<{ slug: string }>).map((s) => s.slug);
      expect(slugs, `${variant.label} /api/admin/spaces`).toEqual(['main']);

      // /api/admin/spaces/secret-lab -> 404
      const secretSpaceRes = await getSpaceRoute(
        makeReq('/api/admin/spaces/secret-lab', variant.opts),
        slugCtx('secret-lab'),
      );
      expect(secretSpaceRes.status, `${variant.label} space get`).toBe(404);

      // /llms.txt & /llms-full.txt -> never leak private/internal, ?space=secret-lab -> 404
      const llmsRes = await llmsTxtRoute(makeReq('/llms.txt', variant.opts));
      expect(llmsRes.status).toBe(200);
      const llmsText = await llmsRes.text();
      expect(llmsText).not.toContain(PRIVATE_SECRET);
      expect(llmsText).not.toContain(INTERNAL_SECRET);

      const llmsSecret = await llmsFullRoute(makeReq('/llms-full.txt?space=secret-lab', variant.opts));
      expect(llmsSecret.status, `${variant.label} llms-full secret`).toBe(404);

      // /llms.mdx/docs/secret-lab/vault.md -> 404
      const mdRes = await llmsMdxRoute(
        makeReq('/llms.mdx/docs/secret-lab/vault.md', variant.opts),
        mdxCtx(['docs', 'secret-lab', 'vault.md']),
      );
      expect(mdRes.status, `${variant.label} md secret`).toBe(404);

      // /api/search -> zero private hits, ?space=secret-lab -> 404
      const searchGlobal = await searchRoute(
        makeReq(`/api/search?query=${PRIVATE_SECRET}`, variant.opts),
      );
      expect(searchGlobal.status).toBe(200);
      expect(await searchGlobal.json()).toEqual([]);

      const searchSecret = await searchRoute(
        makeReq(`/api/search?space=secret-lab&query=${PRIVATE_SECRET}`, variant.opts),
      );
      expect(searchSecret.status, `${variant.label} search secret`).toBe(404);

      // /api/stats?space=secret-lab -> 404
      const statsSecret = await statsRoute(makeReq('/api/stats?space=secret-lab', variant.opts));
      expect(statsSecret.status, `${variant.label} stats secret`).toBe(404);

      // /api/mcp -> 401 with private, no-store
      const mcpRes = await mcpPostRoute(
        makeReq('/api/mcp', {
          ...variant.opts,
          headers: { accept: 'application/json, text/event-stream' },
          body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        }),
      );
      expect(mcpRes.status, `${variant.label} /api/mcp`).toBe(401);
      assertPrivateNoStore(mcpRes, `${variant.label} /api/mcp 401`);

      // /api/admin/export & /api/admin/doc -> 401 (not authorized as Owner!)
      const exportRes = await exportRoute(
        makeReq('/api/admin/export?space=secret-lab', variant.opts),
      );
      expect(exportRes.status, `${variant.label} export`).toBe(401);
      assertPrivateNoStore(exportRes, `${variant.label} export 401`);

      const docRes = await docGetRoute(
        makeReq('/api/admin/doc?space=secret-lab&path=vault.mdx', variant.opts),
      );
      expect(docRes.status, `${variant.label} admin doc`).toBe(401);
      assertPrivateNoStore(docRes, `${variant.label} admin doc 401`);
    }
  }, 25_000);

  it('synchronizes site admin <-> member role changes across main management routes (PATCH, restore, export, replace import) without altering private space grants', async () => {
    const env = await seedMatrixEnvironment();

    // Update main index to v2 so restore_revision has a valid target
    const mainEdit = await docPutRoute(
      makeReq('/api/admin/doc', {
        method: 'PUT',
        cookie: env.ownerCookie,
        body: {
          space: 'main',
          path: 'index.mdx',
          content: `---\ntitle: Public Welcome\n---\n\n## Public Overview\n\n${PUBLIC_SECRET} v2\n`,
          expectedVersion: 1,
        },
      }),
    );
    expect(mainEdit.status).toBe(200);

    // Give nonMemberSiteAdmin explicit space admin role on a separate private space
    const extraPriv = await createSpaceRoute(
      makeReq('/api/admin/spaces', {
        cookie: env.nonMemberSiteAdmin.cookie,
        body: { slug: 'admin-owned-priv', name: 'Admin Owned Private', visibility: 'private' },
      }),
    );
    expect(extraPriv.status).toBe(201);

    // Baseline: site admin can manage `main` (PATCH visibility & export)
    const prePatch = await patchSpaceRoute(
      makeReq('/api/admin/spaces/main', {
        method: 'PATCH',
        cookie: env.nonMemberSiteAdmin.cookie,
        body: { description: 'Updated by site admin' },
      }),
      slugCtx('main'),
    );
    expect(prePatch.status).toBe(200);

    // 1. Demote site admin -> member
    const demoteRes = await patchUserRoute(
      makeReq('/api/admin/users', {
        method: 'PATCH',
        cookie: env.ownerCookie,
        body: { id: env.nonMemberSiteAdmin.user.id, action: 'role', role: 'member' },
      }),
    );
    expect(demoteRes.status).toBe(200);

    // All `main` management operations MUST immediately return 403 for the demoted user
    const demotedPatchVis = await patchSpaceRoute(
      makeReq('/api/admin/spaces/main', {
        method: 'PATCH',
        cookie: env.nonMemberSiteAdmin.cookie,
        body: { visibility: 'internal' },
      }),
      slugCtx('main'),
    );
    expect(demotedPatchVis.status).toBe(403);

    const demotedRestore = await restoreRevisionRoute(
      makeReq('/api/admin/revisions', {
        cookie: env.nonMemberSiteAdmin.cookie,
        body: { space: 'main', path: 'index.mdx', version: 1, expectedVersion: 2 },
      }),
    );
    expect(demotedRestore.status).toBe(403);

    const demotedExport = await exportRoute(
      makeReq('/api/admin/export?space=main', { cookie: env.nonMemberSiteAdmin.cookie }),
    );
    expect(demotedExport.status).toBe(403);

    const replaceZip = zipSync({
      'index.mdx': strToU8('---\ntitle: Replaced\n---\n\nReplaced body\n'),
    });
    const demotedImport = await importRoute(
      new Request('http://127.0.0.1:3000/api/admin/import?space=main&mode=replace&confirmReplace=true', {
        method: 'POST',
        headers: {
          host: '127.0.0.1:3000',
          origin: 'http://127.0.0.1:3000',
          cookie: env.nonMemberSiteAdmin.cookie,
          'content-type': 'application/zip',
        },
        body: Buffer.from(replaceZip),
      }),
    );
    expect(demotedImport.status).toBe(403);

    // Independent private space ownership is untouched!
    const privStillManaged = await patchSpaceRoute(
      makeReq('/api/admin/spaces/admin-owned-priv', {
        method: 'PATCH',
        cookie: env.nonMemberSiteAdmin.cookie,
        body: { description: 'Still space owner' },
      }),
      slugCtx('admin-owned-priv'),
    );
    expect(privStillManaged.status).toBe(200);

    // 2. Promote site member -> admin restores `main` management rights, leaving other private spaces untouched
    const promoteRes = await patchUserRoute(
      makeReq('/api/admin/users', {
        method: 'PATCH',
        cookie: env.ownerCookie,
        body: { id: env.privViewer.user.id, action: 'role', role: 'admin' },
      }),
    );
    expect(promoteRes.status).toBe(200);

    const promotedExport = await exportRoute(
      makeReq('/api/admin/export?space=main', { cookie: env.privViewer.cookie }),
    );
    expect(promotedExport.status).toBe(200);

    const promotedRestore = await restoreRevisionRoute(
      makeReq('/api/admin/revisions', {
        cookie: env.privViewer.cookie,
        body: { space: 'main', path: 'index.mdx', version: 1, expectedVersion: 2 },
      }),
    );
    expect(promotedRestore.status).toBe(200);

    // Still only a viewer in `secret-lab` (cannot export or manage)
    const promotedSecretExport = await exportRoute(
      makeReq('/api/admin/export?space=secret-lab', { cookie: env.privViewer.cookie }),
    );
    expect(promotedSecretExport.status).toBe(403);
  }, 30_000);

  it('closes all Wave R1/R2 cross-module invariants: bound prefixes on removal/deletion, no-guess 404 writes, REST+MCP allow_mcp_write=false, admin key filtering, per-space MCP stats, anon redaction & Cache-Control', async () => {
    const env = await seedMatrixEnvironment();

    // 1. Real issueKey bound to `team` & `squad` spaces + overlapping `main/team/*` & `main/squad/*` docs
    const teamRes = await createSpaceRoute(
      makeReq('/api/admin/spaces', {
        cookie: env.ownerCookie,
        body: { slug: 'team', name: 'Team Private', visibility: 'private' },
      }),
    );
    expect(teamRes.status).toBe(201);
    const teamSpace = (await teamRes.json()).space as { id: string; slug: string };

    const squadRes = await createSpaceRoute(
      makeReq('/api/admin/spaces', {
        cookie: env.ownerCookie,
        body: { slug: 'squad', name: 'Squad Private', visibility: 'private' },
      }),
    );
    expect(squadRes.status).toBe(201);
    const squadSpace = (await squadRes.json()).space as { id: string; slug: string };

    // Add privAdmin to `team` and `squad`, then seed docs in `team`, `squad`, `main/team`, `main/squad`
    for (const slug of ['team', 'squad']) {
      const addRes = await addSpaceMemberRoute(
        makeReq(`/api/admin/spaces/${slug}/members`, {
          cookie: env.ownerCookie,
          body: { userId: env.privAdmin.user.id, role: 'admin' },
        }),
        slugCtx(slug),
      );
      expect(addRes.status).toBe(201);
    }

    await docs.createDoc(env.ownerPrincipal, {
      space: 'team',
      path: 'plan.mdx',
      title: 'Team Plan',
      content: 'Private team plan.',
    });
    await docs.createDoc(env.ownerPrincipal, {
      space: 'main',
      path: 'team/public.mdx',
      title: 'Main Team Public',
      content: 'Public doc under main/team.',
    });
    await docs.createDoc(env.ownerPrincipal, {
      space: 'squad',
      path: 'ops.mdx',
      title: 'Squad Ops',
      content: 'Private squad ops.',
    });
    await docs.createDoc(env.ownerPrincipal, {
      space: 'main',
      path: 'squad/public.mdx',
      title: 'Main Squad Public',
      content: 'Public doc under main/squad.',
    });

    const issuedTeamKey = await issueUserKey(env.privAdmin.cookie, {
      name: 'Bound Team Key',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      spaceIds: [DEFAULT_SPACE_ID, teamSpace.id],
    });
    const issuedSquadKey = await issueUserKey(env.ownerCookie, {
      name: 'Bound Squad Multi-Space Key',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      spaceIds: [DEFAULT_SPACE_ID, squadSpace.id],
    });
    // Keys saved before every space needed a path.
    for (const [issued, spaceId] of [
      [issuedTeamKey, teamSpace.id],
      [issuedSquadKey, squadSpace.id],
    ] as const) {
      await getDb()
        .update(schema.apiKeys)
        .set({ pathPrefixes: [`space:${spaceId}:`] })
        .where(eq(schema.apiKeys.id, issued.key.id));
    }

    // Remove privAdmin from `team` -> team/* returns 404, main/team/* returns 403 (zero re-interpretation!)
    const removeFromTeam = await deleteSpaceMemberRoute(
      makeReq('/api/admin/spaces/team/members', {
        method: 'DELETE',
        cookie: env.ownerCookie,
        body: { userId: env.privAdmin.user.id },
      }),
      slugCtx('team'),
    );
    expect(removeFromTeam.status).toBe(200);

    const teamKeyPrincipal = await resolvePrincipal(
      makeReq('/api/mcp', { bearer: issuedTeamKey.token }),
    );
    expect(teamKeyPrincipal.kind).toBe('api_key');

    const teamAccessExplicit = await callMcp(teamKeyPrincipal, 'read_doc', {
      space: 'team',
      path: 'plan.mdx',
    });
    expect(teamAccessExplicit.isError).toBe(true);
    expect(teamAccessExplicit.data.error).toBe('not_found');

    const teamWriteBare = await callMcp(teamKeyPrincipal, 'create_doc', {
      path: 'team/escaped.mdx',
      title: 'Escaped',
      content: 'Nope',
    });
    expect(teamWriteBare.isError).toBe(true);
    expect(teamWriteBare.data.error).toBe('not_found');

    const mainTeamAccess = await callMcp(teamKeyPrincipal, 'read_doc', {
      path: 'main/team/public.mdx',
    });
    expect(mainTeamAccess.isError).toBe(true);
    expect(mainTeamAccess.data.error).toBe('forbidden');

    // Delete `squad` space -> multi-space key with only `squad` prefix is IMMEDIATELY REVOKED!
    const delSquad = await deleteSpaceRoute(
      makeReq('/api/admin/spaces/squad', {
        method: 'DELETE',
        cookie: env.ownerCookie,
      }),
      slugCtx('squad'),
    );
    expect(delSquad.status).toBe(200);
    expect(await verifyToken(issuedSquadKey.token)).toBeNull();

    const squadMcpAfterDelete = await mcpPostRoute(
      makeReq('/api/mcp', {
        bearer: issuedSquadKey.token,
        headers: { accept: 'application/json, text/event-stream' },
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      }),
    );
    expect(squadMcpAfterDelete.status).toBe(401);

    // 2. Main-only key & key that lost `secretproj` permission writing to invisible/nonexistent spaces via MCP & REST -> uniform 404, 0 writes in main
    const privNotesRes = await createSpaceRoute(
      makeReq('/api/admin/spaces', {
        cookie: env.ownerCookie,
        body: { slug: 'private-notes', name: 'Private Notes', visibility: 'private' },
      }),
    );
    expect(privNotesRes.status).toBe(201);
    const secretProjRes = await createSpaceRoute(
      makeReq('/api/admin/spaces', {
        cookie: env.ownerCookie,
        body: { slug: 'secretproj', name: 'Secret Project', visibility: 'private' },
      }),
    );
    expect(secretProjRes.status).toBe(201);
    const secretProj = (await secretProjRes.json()).space as { id: string };

    await addSpaceMemberRoute(
      makeReq('/api/admin/spaces/secretproj/members', {
        cookie: env.ownerCookie,
        body: { userId: env.privEditor.user.id, role: 'editor' },
      }),
      slugCtx('secretproj'),
    );
    const mainOnlyWriteKey = await issueUserKey(env.ownerCookie, {
      name: 'Main Only Writer',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      spaceIds: [DEFAULT_SPACE_ID],
    });
    const lostSecretProjKey = await issueUserKey(env.privEditor.cookie, {
      name: 'Lost SecretProj Writer',
      scopes: ['read', 'write'],
      pathPrefixes: ['*'],
      spaceIds: [DEFAULT_SPACE_ID, secretProj.id],
    });
    await deleteSpaceMemberRoute(
      makeReq('/api/admin/spaces/secretproj/members', {
        method: 'DELETE',
        cookie: env.ownerCookie,
        body: { userId: env.privEditor.user.id },
      }),
      slugCtx('secretproj'),
    );

    const db = getDb();
    const mainDocsBefore = await db
      .select({ id: schema.documents.id })
      .from(schema.documents)
      .where(eq(schema.documents.spaceId, DEFAULT_SPACE_ID));

    for (const token of [mainOnlyWriteKey.token, lostSecretProjKey.token]) {
      const principal = await resolvePrincipal(makeReq('/api/mcp', { bearer: token }));
      const targets = [
        'private-notes/salary.mdx',
        'secretproj/notes2.mdx',
        'no-such-space/salary.mdx',
      ];
      const mcpBodies: Array<Record<string, unknown>> = [];
      const restBodies: Array<Record<string, unknown>> = [];
      for (const target of targets) {
        const mcpRes = await callMcp(principal, 'create_doc', {
          path: target,
          title: 'Leak Attempt',
          content: 'Should never land in main',
        });
        expect(mcpRes.isError).toBe(true);
        expect(mcpRes.data.error).toBe('not_found');
        mcpBodies.push(mcpRes.data);

        const restRes = await docPostRoute(
          makeReq('/api/admin/doc', {
            method: 'POST',
            bearer: token,
            body: { path: target, title: 'Leak Attempt', content: 'Should never land in main' },
          }),
        );
        expect(restRes.status).toBe(404);
        restBodies.push((await restRes.json()) as Record<string, unknown>);
      }
      expect(mcpBodies[0]).toEqual(mcpBodies[2]);
      expect(mcpBodies[1]).toEqual(mcpBodies[2]);
      expect(restBodies[0]).toEqual(restBodies[2]);
      expect(restBodies[1]).toEqual(restBodies[2]);
    }

    const mainDocsAfter = await db
      .select({ id: schema.documents.id })
      .from(schema.documents)
      .where(eq(schema.documents.spaceId, DEFAULT_SPACE_ID));
    expect(mainDocsAfter.length).toBe(mainDocsBefore.length);

    // 3. allow_mcp_write = false blocks API key across BOTH MCP and REST (/api/admin/doc POST/PUT/DELETE + /api/admin/revisions POST), while human user succeeds
    const lockRes = await patchSpaceRoute(
      makeReq('/api/admin/spaces/secret-lab', {
        method: 'PATCH',
        cookie: env.ownerCookie,
        body: { allowMcpWrite: false },
      }),
      slugCtx('secret-lab'),
    );
    expect(lockRes.status).toBe(200);

    const restPostBlocked = await docPostRoute(
      makeReq('/api/admin/doc', {
        method: 'POST',
        bearer: env.privOwnerAdminKey.token,
        body: { space: 'secret-lab', path: 'rest-blocked.mdx', title: 'Blocked', content: 'No' },
      }),
    );
    expect(restPostBlocked.status).toBe(403);

    const restPutBlocked = await docPutRoute(
      makeReq('/api/admin/doc', {
        method: 'PUT',
        bearer: env.privOwnerAdminKey.token,
        body: {
          space: 'secret-lab',
          path: 'vault.mdx',
          content: '---\ntitle: Blocked\n---\n\nNo',
          expectedVersion: 2,
        },
      }),
    );
    expect(restPutBlocked.status).toBe(403);

    const restDeleteBlocked = await docDeleteRoute(
      makeReq('/api/admin/doc', {
        method: 'DELETE',
        bearer: env.privOwnerAdminKey.token,
        body: { space: 'secret-lab', path: 'vault.mdx', expectedVersion: 2 },
      }),
    );
    expect(restDeleteBlocked.status).toBe(403);

    const restRestoreBlocked = await restoreRevisionRoute(
      makeReq('/api/admin/revisions', {
        bearer: env.privOwnerAdminKey.token,
        body: { space: 'secret-lab', path: 'vault.mdx', version: 1, expectedVersion: 2 },
      }),
    );
    expect(restRestoreBlocked.status).toBe(403);

    const mcpOwnerKey = await resolvePrincipal(
      makeReq('/api/mcp', { bearer: env.privOwnerAdminKey.token }),
    );
    const mcpWriteBlocked = await callMcp(mcpOwnerKey, 'create_doc', {
      space: 'secret-lab',
      path: 'mcp-blocked.mdx',
      title: 'Blocked',
      content: 'No',
    });
    expect(mcpWriteBlocked.isError).toBe(true);
    expect(mcpWriteBlocked.data.error).toBe('forbidden');

    // Human web user still succeeds on REST POST/PUT/restore/DELETE
    const humanPost = await docPostRoute(
      makeReq('/api/admin/doc', {
        method: 'POST',
        cookie: env.ownerCookie,
        body: { space: 'secret-lab', path: 'human-ok.mdx', title: 'Human OK', content: 'Allowed' },
      }),
    );
    expect(humanPost.status).toBe(201);
    const humanDelete = await docDeleteRoute(
      makeReq('/api/admin/doc', {
        method: 'DELETE',
        cookie: env.ownerCookie,
        body: { space: 'secret-lab', path: 'human-ok.mdx', expectedVersion: 1 },
      }),
    );
    expect(humanDelete.status).toBe(200);

    // 4. Non-owner site admin calling HTTP GET/DELETE /api/admin/keys sees zero private space keys and cannot revoke them
    const outsiderKeysRes = await listKeysRoute(
      makeReq('/api/admin/keys', { cookie: env.nonMemberSiteAdmin.cookie }),
    );
    expect(outsiderKeysRes.status).toBe(200);
    const outsiderKeysText = await outsiderKeysRes.text();
    expect(outsiderKeysText).not.toContain(env.privWriteKey.key.id);
    expect(outsiderKeysText).not.toContain('Secret Lab Writer');
    expect(outsiderKeysText).not.toContain('secret-lab');

    const outsiderRevokePriv = await revokeKeyRoute(
      makeReq('/api/admin/keys', {
        method: 'DELETE',
        cookie: env.nonMemberSiteAdmin.cookie,
        body: { id: env.privWriteKey.key.id },
      }),
    );
    expect(outsiderRevokePriv.status).toBe(404);

    // 5. Private space MCP calls do NOT increment anonymous /api/stats `calls`
    const anonStatsBefore = (await (await statsRoute(makeReq('/api/stats?space=main'))).json()) as {
      calls: number;
    };
    const privMcpHttp = await mcpPostRoute(
      makeReq('/api/mcp', {
        bearer: env.privWriteKey.token,
        headers: { accept: 'application/json, text/event-stream' },
        body: {
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'read_doc', arguments: { space: 'secret-lab', path: 'vault.mdx' } },
        },
      }),
    );
    expect(privMcpHttp.status).toBe(200);
    expect(await privMcpHttp.text()).toContain(PRIVATE_SECRET);

    const anonStatsAfter = (await (await statsRoute(makeReq('/api/stats?space=main'))).json()) as {
      calls: number;
    };
    expect(anonStatsAfter.calls).toBe(anonStatsBefore.calls);

    const secretStatsAfter = (
      await (
        await statsRoute(makeReq('/api/stats?space=secret-lab', { cookie: env.ownerCookie }))
      ).json()
    ) as { calls: number };
    expect(secretStatsAfter.calls).toBeGreaterThanOrEqual(1);

    // 6. Anonymous GET /api/admin/spaces omits `createdBy` & `memberCount`; invalid Authorization always emits `private, no-store`
    const anonSpacesRes = await listSpacesRoute(makeReq('/api/admin/spaces'));
    expect(anonSpacesRes.status).toBe(200);
    const anonSpacesJson = (await anonSpacesRes.json()) as {
      spaces: Array<Record<string, unknown>>;
    };
    expect(anonSpacesJson.spaces.length).toBeGreaterThan(0);
    for (const s of anonSpacesJson.spaces) {
      expect('createdBy' in s).toBe(false);
      expect('memberCount' in s).toBe(false);
    }

    for (const badHeaderOpts of [
      { bearer: 'sk_doc_invalid_header_check_12345' },
      { bearer: env.revokedOwnerKey.token, cookie: env.ownerCookie },
      { rawAuth: 'Basic dXNlcjpwYXNz' },
      { rawAuth: 'Bearer   ', cookie: env.ownerCookie },
    ]) {
      assertPrivateNoStore(
        await listSpacesRoute(makeReq('/api/admin/spaces', badHeaderOpts)),
        'badAuth /api/admin/spaces',
      );
      assertPrivateNoStore(
        await statsRoute(makeReq('/api/stats?space=main', badHeaderOpts)),
        'badAuth /api/stats',
      );
      assertPrivateNoStore(
        await searchRoute(makeReq('/api/search?query=Public', badHeaderOpts)),
        'badAuth /api/search',
      );
      assertPrivateNoStore(
        await llmsTxtRoute(makeReq('/llms.txt', badHeaderOpts)),
        'badAuth /llms.txt',
      );
      assertPrivateNoStore(
        await llmsFullRoute(makeReq('/llms-full.txt', badHeaderOpts)),
        'badAuth /llms-full.txt',
      );
      assertPrivateNoStore(
        await llmsMdxRoute(
          makeReq('/llms.mdx/docs/main.md', badHeaderOpts),
          mdxCtx(['docs', 'main.md']),
        ),
        'badAuth /llms.mdx',
      );
    }
  }, 35_000);

  it('handles concurrent deleteSpace vs createDoc/replaceDoc and concurrent space PATCH + doc writes with zero 500/40P01 errors and strict version monotonicity', async () => {
    const env = await seedMatrixEnvironment();

    // 1. Concurrent deleteSpace vs same-space createDoc & replaceDoc
    const doomedRes = await createSpaceRoute(
      makeReq('/api/admin/spaces', {
        cookie: env.ownerCookie,
        body: { slug: 'doomed-space', name: 'Doomed Space', visibility: 'private' },
      }),
    );
    expect(doomedRes.status).toBe(201);

    await docs.createDoc(env.ownerPrincipal, {
      space: 'doomed-space',
      path: 'base.mdx',
      title: 'Base Doc',
      content: 'Base body.',
    });

    const raceResponses = await Promise.all([
      deleteSpaceRoute(
        makeReq('/api/admin/spaces/doomed-space', { method: 'DELETE', cookie: env.ownerCookie }),
        slugCtx('doomed-space'),
      ),
      docPostRoute(
        makeReq('/api/admin/doc', {
          method: 'POST',
          cookie: env.ownerCookie,
          body: { space: 'doomed-space', path: 'race-new-1.mdx', title: 'R1', content: 'Body 1' },
        }),
      ),
      docPostRoute(
        makeReq('/api/admin/doc', {
          method: 'POST',
          cookie: env.ownerCookie,
          body: { space: 'doomed-space', path: 'race-new-2.mdx', title: 'R2', content: 'Body 2' },
        }),
      ),
      docPutRoute(
        makeReq('/api/admin/doc', {
          method: 'PUT',
          cookie: env.ownerCookie,
          body: {
            space: 'doomed-space',
            path: 'base.mdx',
            content: '---\ntitle: Base Doc\n---\n\nUpdated body.',
            expectedVersion: 1,
          },
        }),
      ),
    ]);

    expect(raceResponses[0].status).toBe(200);
    for (const res of raceResponses.slice(1)) {
      // Strictly allowed outcomes: 200/201 (ran before delete), 404 (space deleted), or 409 (conflict) — NEVER 500!
      expect([200, 201, 404, 409]).toContain(res.status);
    }

    // 2. Concurrent PATCH space visibility + name + same-space doc write -> no lost fields, version strictly increases
    const liveSpaceRes = await createSpaceRoute(
      makeReq('/api/admin/spaces', {
        cookie: env.ownerCookie,
        body: { slug: 'live-patch-race', name: 'Initial Name', visibility: 'public' },
      }),
    );
    expect(liveSpaceRes.status).toBe(201);
    const initialVersion = ((await liveSpaceRes.json()).space as { version: number }).version;

    const [visPatch, namePatch, docWrite] = await Promise.all([
      patchSpaceRoute(
        makeReq('/api/admin/spaces/live-patch-race', {
          method: 'PATCH',
          cookie: env.ownerCookie,
          body: { visibility: 'private' },
        }),
        slugCtx('live-patch-race'),
      ),
      patchSpaceRoute(
        makeReq('/api/admin/spaces/live-patch-race', {
          method: 'PATCH',
          cookie: env.ownerCookie,
          body: { name: 'Renamed Concurrently' },
        }),
        slugCtx('live-patch-race'),
      ),
      docPostRoute(
        makeReq('/api/admin/doc', {
          method: 'POST',
          cookie: env.ownerCookie,
          body: {
            space: 'live-patch-race',
            path: 'concurrent-doc.mdx',
            title: 'Concurrent Doc',
            content: 'Written during space PATCH.',
          },
        }),
      ),
    ]);

    expect(visPatch.status).toBe(200);
    expect(namePatch.status).toBe(200);
    expect(docWrite.status).toBe(201);

    const finalSpace = (
      await (
        await getSpaceRoute(
          makeReq('/api/admin/spaces/live-patch-race', { cookie: env.ownerCookie }),
          slugCtx('live-patch-race'),
        )
      ).json()
    ).space as { visibility: string; name: string; version: number; docCount: number };

    expect(finalSpace.visibility).toBe('private');
    expect(finalSpace.name).toBe('Renamed Concurrently');
    expect(finalSpace.docCount).toBe(1);
    // Both visibility change (+1) and doc creation (+1) strictly incremented version
    expect(finalSpace.version).toBe(initialVersion + 2);
  }, 30_000);

  it('handles 6 concurrent same-space document creates without deadlock and returns clean version_conflict with currentVersion on concurrent updates', async () => {
    const env = await seedMatrixEnvironment();

    const batchSpaceRes = await createSpaceRoute(
      makeReq('/api/admin/spaces', {
        cookie: env.ownerCookie,
        body: { slug: 'concurrent-batch', name: 'Concurrent Batch', visibility: 'private' },
      }),
    );
    expect(batchSpaceRes.status).toBe(201);

    // 1. 6 concurrent creates of distinct documents in the exact same space must all succeed (no PG19 FOR SHARE -> UPDATE deadlock)
    const createResponses = await Promise.all(
      Array.from({ length: 6 }, (_, idx) =>
        docPostRoute(
          makeReq('/api/admin/doc', {
            method: 'POST',
            cookie: env.ownerCookie,
            body: {
              space: 'concurrent-batch',
              path: `batch/doc-${idx + 1}.mdx`,
              title: `Batch Doc ${idx + 1}`,
              content: `## Body ${idx + 1}\n\nConcurrent document #${idx + 1}.`,
            },
          }),
        ),
      ),
    );

    const createdPayloads = await Promise.all(createResponses.map((r) => r.json()));
    for (let i = 0; i < createResponses.length; i += 1) {
      expect(createResponses[i].status, `doc-${i + 1} failed: ${JSON.stringify(createdPayloads[i])}`).toBe(201);
      expect(createdPayloads[i].version).toBe(1);
    }

    const listRes = await docGetRoute(
      makeReq('/api/admin/doc?space=concurrent-batch', { cookie: env.ownerCookie }),
    );
    expect(listRes.status).toBe(200);
    const listData = (await listRes.json()) as { docs: Array<{ path: string }> };
    expect(listData.docs).toHaveLength(6);

    // 2. Concurrent updates to the exact same document: exactly 1 succeeds, others get 409 version_conflict + currentVersion
    const updateResponses = await Promise.all(
      ['alpha', 'beta', 'gamma', 'delta'].map((tag) =>
        docPutRoute(
          makeReq('/api/admin/doc', {
            method: 'PUT',
            cookie: env.ownerCookie,
            body: {
              space: 'concurrent-batch',
              path: 'batch/doc-1.mdx',
              content: `---\ntitle: Batch Doc 1\n---\n\n## Body 1\n\nUpdated by ${tag}.\n`,
              expectedVersion: 1,
            },
          }),
        ),
      ),
    );
    const updateBodies = await Promise.all(updateResponses.map((r) => r.json()));
    const winners = updateResponses.filter((r) => r.status === 200);
    const conflicts = updateResponses
      .map((r, idx) => ({ status: r.status, body: updateBodies[idx] }))
      .filter((entry) => entry.status !== 200);

    expect(winners).toHaveLength(1);
    expect(conflicts).toHaveLength(3);
    for (const conflict of conflicts) {
      expect(conflict.status).toBe(409);
      expect(conflict.body.error).toBe('version_conflict');
      expect(conflict.body.currentVersion).toBe(2);
    }
  }, 30_000);

  it('opens, saves, lists revisions, previews, and rolls back via /api/admin/doc & /api/admin/revisions using explicit space + pure relative path (including same-name directory guide/intro.mdx)', async () => {
    const env = await seedMatrixEnvironment();

    // Seed starter-like docs in main: index.mdx (exists from seedMatrixEnvironment) + mcp/overview.mdx
    const createMcpOverview = await docPostRoute(
      makeReq('/api/admin/doc', {
        method: 'POST',
        cookie: env.ownerCookie,
        body: {
          space: 'main',
          path: 'mcp/overview.mdx',
          title: 'MCP Overview',
          content: '## MCP Intro\n\nOriginal overview body.',
        },
      }),
    );
    expect(createMcpOverview.status).toBe(201);

    // 1. Open, save, inspect revisions, and rollback `?space=main&path=index.mdx` and `?space=main&path=mcp/overview.mdx`
    for (const relPath of ['index.mdx', 'mcp/overview.mdx']) {
      const openRes = await docGetRoute(
        makeReq(`/api/admin/doc?space=main&path=${encodeURIComponent(relPath)}`, {
          cookie: env.ownerCookie,
        }),
      );
      expect(openRes.status).toBe(200);
      const opened = (await openRes.json()) as { path: string; version: number; content: string };
      expect(opened.path).toBe(relPath);

      const saveRes = await docPutRoute(
        makeReq('/api/admin/doc', {
          method: 'PUT',
          cookie: env.ownerCookie,
          body: {
            space: 'main',
            path: relPath,
            content: `${opened.content.trimEnd()}\n\nEdited marker for ${relPath}\n`,
            expectedVersion: opened.version,
          },
        }),
      );
      expect(saveRes.status).toBe(200);
      const saved = (await saveRes.json()) as { version: number };
      expect(saved.version).toBe(opened.version + 1);

      const revListRes = await revisionsGetRoute(
        makeReq(`/api/admin/revisions?space=main&path=${encodeURIComponent(relPath)}`, {
          cookie: env.ownerCookie,
        }),
      );
      expect(revListRes.status).toBe(200);
      const revList = (await revListRes.json()) as { revisions: Array<{ version: number }> };
      expect(revList.revisions.length).toBeGreaterThanOrEqual(2);

      const revGetRes = await revisionsGetRoute(
        makeReq(
          `/api/admin/revisions?space=main&path=${encodeURIComponent(relPath)}&version=${opened.version}`,
          { cookie: env.ownerCookie },
        ),
      );
      expect(revGetRes.status).toBe(200);
      const revSnap = (await revGetRes.json()) as { content: string };
      expect(revSnap.content).not.toContain(`Edited marker for ${relPath}`);

      const rollbackRes = await restoreRevisionRoute(
        makeReq('/api/admin/revisions', {
          method: 'POST',
          cookie: env.ownerCookie,
          body: {
            space: 'main',
            path: relPath,
            version: opened.version,
            expectedVersion: saved.version,
          },
        }),
      );
      expect(rollbackRes.status).toBe(200);
      const rolled = (await rollbackRes.json()) as { version: number };
      expect(rolled.version).toBe(saved.version + 1);
    }

    // 2. Create space `guide` containing BOTH `intro.mdx` and `guide/intro.mdx` — zero interference, zero 404
    const createGuideSpace = await createSpaceRoute(
      makeReq('/api/admin/spaces', {
        cookie: env.ownerCookie,
        body: { slug: 'guide', name: 'Guide Space', visibility: 'private' },
      }),
    );
    expect(createGuideSpace.status).toBe(201);

    const createRootIntro = await docPostRoute(
      makeReq('/api/admin/doc', {
        method: 'POST',
        cookie: env.ownerCookie,
        body: {
          space: 'guide',
          path: 'intro.mdx',
          title: 'Root Intro',
          content: '## Root\n\nROOT_INTRO_UNIQUE_V1',
        },
      }),
    );
    expect(createRootIntro.status).toBe(201);

    const createNestedIntro = await docPostRoute(
      makeReq('/api/admin/doc', {
        method: 'POST',
        cookie: env.ownerCookie,
        body: {
          space: 'guide',
          path: 'guide/intro.mdx',
          title: 'Nested Guide Intro',
          content: '## Nested\n\nNESTED_GUIDE_INTRO_UNIQUE_V1',
        },
      }),
    );
    expect(createNestedIntro.status).toBe(201);

    // Save distinct v2 edits to both documents
    const saveRoot = await docPutRoute(
      makeReq('/api/admin/doc', {
        method: 'PUT',
        cookie: env.ownerCookie,
        body: {
          space: 'guide',
          path: 'intro.mdx',
          content: '---\ntitle: Root Intro\n---\n\n## Root\n\nROOT_INTRO_UNIQUE_V2\n',
          expectedVersion: 1,
        },
      }),
    );
    expect(saveRoot.status).toBe(200);

    const saveNested = await docPutRoute(
      makeReq('/api/admin/doc', {
        method: 'PUT',
        cookie: env.ownerCookie,
        body: {
          space: 'guide',
          path: 'guide/intro.mdx',
          content: '---\ntitle: Nested Guide Intro\n---\n\n## Nested\n\nNESTED_GUIDE_INTRO_UNIQUE_V2\n',
          expectedVersion: 1,
        },
      }),
    );
    expect(saveNested.status).toBe(200);

    // Read both back via `?space=guide&path=...` and verify zero cross-talk
    const openRoot = await (
      await docGetRoute(
        makeReq('/api/admin/doc?space=guide&path=intro.mdx', { cookie: env.ownerCookie }),
      )
    ).json();
    const openNested = await (
      await docGetRoute(
        makeReq('/api/admin/doc?space=guide&path=guide%2Fintro.mdx', { cookie: env.ownerCookie }),
      )
    ).json();
    expect(openRoot.path).toBe('intro.mdx');
    expect(openRoot.content).toContain('ROOT_INTRO_UNIQUE_V2');
    expect(openRoot.content).not.toContain('NESTED_GUIDE_INTRO');
    expect(openNested.path).toBe('guide/intro.mdx');
    expect(openNested.content).toContain('NESTED_GUIDE_INTRO_UNIQUE_V2');
    expect(openNested.content).not.toContain('ROOT_INTRO_UNIQUE');

    // Roll back ONLY `guide/intro.mdx` to v1 -> `intro.mdx` remains at v2!
    const rollbackNested = await restoreRevisionRoute(
      makeReq('/api/admin/revisions', {
        method: 'POST',
        cookie: env.ownerCookie,
        body: { space: 'guide', path: 'guide/intro.mdx', version: 1, expectedVersion: 2 },
      }),
    );
    expect(rollbackNested.status).toBe(200);

    const afterRoot = await (
      await docGetRoute(
        makeReq('/api/admin/doc?space=guide&path=intro.mdx', { cookie: env.ownerCookie }),
      )
    ).json();
    const afterNested = await (
      await docGetRoute(
        makeReq('/api/admin/doc?space=guide&path=guide%2Fintro.mdx', { cookie: env.ownerCookie }),
      )
    ).json();
    expect(afterRoot.version).toBe(2);
    expect(afterRoot.content).toContain('ROOT_INTRO_UNIQUE_V2');
    expect(afterNested.version).toBe(3);
    expect(afterNested.content).toContain('NESTED_GUIDE_INTRO_UNIQUE_V1');

    // MCP search_docs with explicit space='guide' and pathPrefix='guide' matches ONLY guide/intro.mdx
    const searchRes = await callMcp(env.ownerPrincipal, 'search_docs', {
      space: 'guide',
      pathPrefix: 'guide',
      query: 'NESTED_GUIDE_INTRO_UNIQUE_V1',
    });
    expect(searchRes.isError).toBe(false);
    const searchHits = (searchRes.data as { hits: Array<{ path: string }> }).hits;
    expect(searchHits.length).toBeGreaterThan(0);
    expect(new Set(searchHits.map((h) => h.path))).toEqual(new Set(['guide/intro.mdx']));

    const searchRootExcluded = await callMcp(env.ownerPrincipal, 'search_docs', {
      space: 'guide',
      pathPrefix: 'guide',
      query: 'ROOT_INTRO_UNIQUE_V2',
    });
    expect(searchRootExcluded.isError).toBe(false);
    expect((searchRootExcluded.data as { hits: unknown[] }).hits).toEqual([]);
  }, 30_000);

  it('preserves legacy v0.2 bare path_prefixes on space_main (main, main/*, main/mcp/*, content/docs/main/mcp/*) without leaking private spaces', async () => {
    const env = await seedMatrixEnvironment();
    const db = getDb();

    // Seed an `mcp/overview.mdx` doc in main alongside existing `index.mdx`
    await docs.createDoc(env.ownerPrincipal, {
      space: 'main',
      path: 'mcp/overview.mdx',
      title: 'MCP Overview',
      content: '## MCP\n\nLegacy key compatibility test.',
    });

    async function insertLegacyDbKey(name: string, rawPrefixes: string[]) {
      const token = `sk_doc_legacy_${randomBytes(16).toString('base64url')}`;
      const keyHash = createHash('sha256').update(token, 'utf8').digest('hex');
      const id = `key_legacy_${randomBytes(5).toString('hex')}`;
      await db.insert(schema.apiKeys).values({
        id,
        userId: env.ownerUser.id,
        name,
        keyPrefix: token.slice(0, 11),
        keyHash,
        scopes: ['read', 'write'],
        pathPrefixes: rawPrefixes,
        spaceIds: [DEFAULT_SPACE_ID],
      });
      const principal = await verifyToken(token);
      expect(principal).not.toBeNull();
      return { token, principal: principal! };
    }

    const fullMainKey1 = await insertLegacyDbKey('v02-main', ['main']);
    const fullMainKey2 = await insertLegacyDbKey('v02-main-star', ['main/*']);
    const mcpKey1 = await insertLegacyDbKey('v02-main-mcp-star', ['main/mcp/*']);
    const mcpKey2 = await insertLegacyDbKey('v02-content-docs-main-mcp-star', [
      'content/docs/main/mcp/*',
    ]);

    // 1. ['main'] and ['main/*'] can read, write, and list tree across the entire main space
    for (const [idx, keyObj] of [fullMainKey1, fullMainKey2].entries()) {
      const readIdx = await docGetRoute(
        makeReq('/api/admin/doc?space=main&path=index.mdx', { bearer: keyObj.token }),
      );
      expect(readIdx.status).toBe(200);
      const readMcp = await docGetRoute(
        makeReq('/api/admin/doc?space=main&path=mcp%2Foverview.mdx', { bearer: keyObj.token }),
      );
      expect(readMcp.status).toBe(200);

      const createDocRes = await docPostRoute(
        makeReq('/api/admin/doc', {
          method: 'POST',
          bearer: keyObj.token,
          body: {
            space: 'main',
            path: `legacy-full-${idx}.mdx`,
            title: `Legacy Full ${idx}`,
            content: 'Written by legacy full-main key.',
          },
        }),
      );
      expect(createDocRes.status).toBe(201);

      const treeRes = await callMcp(keyObj.principal, 'get_tree', { space: 'main' });
      expect(treeRes.isError).toBe(false);
      expect((treeRes.data as { tree: Array<{ name: string }> }).tree.length).toBeGreaterThanOrEqual(2);
    }

    // 2. ['main/mcp/*'] and ['content/docs/main/mcp/*'] can read/write/tree under mcp/*,
    //    and are strictly rejected with 403 on non-mcp docs (index.mdx)
    for (const [idx, keyObj] of [mcpKey1, mcpKey2].entries()) {
      const readMcp = await docGetRoute(
        makeReq('/api/admin/doc?space=main&path=mcp%2Foverview.mdx', { bearer: keyObj.token }),
      );
      expect(readMcp.status).toBe(200);

      const createMcpDoc = await docPostRoute(
        makeReq('/api/admin/doc', {
          method: 'POST',
          bearer: keyObj.token,
          body: {
            space: 'main',
            path: `mcp/legacy-sub-${idx}.mdx`,
            title: `Legacy MCP ${idx}`,
            content: 'Written under mcp/ by legacy key.',
          },
        }),
      );
      expect(createMcpDoc.status).toBe(201);

      const treeRes = await callMcp(keyObj.principal, 'get_tree', { space: 'main' });
      expect(treeRes.isError).toBe(false);
      expect((treeRes.data as { tree: Array<{ name: string }> }).tree.map((node) => node.name)).toEqual([
        'mcp',
      ]);

      // Non-mcp doc in main -> 403 forbidden
      const readIndexForbidden = await docGetRoute(
        makeReq('/api/admin/doc?space=main&path=index.mdx', { bearer: keyObj.token }),
      );
      expect(readIndexForbidden.status).toBe(403);

      const writeRootForbidden = await docPostRoute(
        makeReq('/api/admin/doc', {
          method: 'POST',
          bearer: keyObj.token,
          body: {
            space: 'main',
            path: `outside-mcp-${idx}.mdx`,
            title: 'Forbidden',
            content: 'Should be rejected.',
          },
        }),
      );
      expect(writeRootForbidden.status).toBe(403);
    }

    // 3. All 4 legacy keys are strictly denied with uniform 404 on private spaces
    for (const keyObj of [fullMainKey1, fullMainKey2, mcpKey1, mcpKey2]) {
      const privRead = await docGetRoute(
        makeReq('/api/admin/doc?space=secret-ops&path=launch.mdx', { bearer: keyObj.token }),
      );
      expect(privRead.status).toBe(404);

      const privMcp = await callMcp(keyObj.principal, 'read_doc', {
        space: 'secret-ops',
        path: 'launch.mdx',
      });
      expect(privMcp.isError).toBe(true);
      expect((privMcp.data as { error: string }).error).toBe('not_found');
    }

    // 4. Issuing new keys with legacy prefix syntaxes normalizes cleanly to space:space_main:<rel>
    const issuedRes = await issueKeyRoute(
      makeReq('/api/admin/keys', {
        cookie: env.ownerCookie,
        body: {
          name: 'Normalized Legacy Syntax Key',
          scopes: ['read'],
          pathPrefixes: ['main/*', 'main/mcp/*', 'content/docs/main/mcp/*'],
        },
      }),
    );
    expect(issuedRes.status).toBe(200);
    const issued = await issuedRes.json();
    const verifiedIssued = await verifyToken(issued.token);
    expect(verifiedIssued?.pathPrefixes).toEqual([
      `space:${DEFAULT_SPACE_ID}:`,
      `space:${DEFAULT_SPACE_ID}:mcp`,
    ]);
  }, 30_000);

  it('idempotently migrates legacy bare API key prefixes in runMigrations() and preserves space:space_main:drafts when deleting a "drafts" space', async () => {
    const env = await seedMatrixEnvironment();
    const db = getDb();

    async function insertRawKey(name: string, rawPrefixes: string[], spaceIds: string[]) {
      const token = `sk_doc_mig_${randomBytes(16).toString('base64url')}`;
      const keyHash = createHash('sha256').update(token, 'utf8').digest('hex');
      const id = `key_mig_${randomBytes(5).toString('hex')}`;
      await db.insert(schema.apiKeys).values({
        id,
        userId: env.ownerUser.id,
        name,
        keyPrefix: token.slice(0, 11),
        keyHash,
        scopes: ['read', 'write'],
        pathPrefixes: rawPrefixes,
        spaceIds,
      });
      return { id, token };
    }

    const kMain = await insertRawKey('mig-main', ['main'], [DEFAULT_SPACE_ID]);
    const kMainStar = await insertRawKey('mig-main-star', ['main/*'], [DEFAULT_SPACE_ID]);
    const kMainMcp = await insertRawKey('mig-main-mcp', ['main/mcp/*'], [DEFAULT_SPACE_ID]);
    const kContentMcp = await insertRawKey(
      'mig-content-mcp',
      ['content/docs/main/mcp/*'],
      [DEFAULT_SPACE_ID],
    );
    const kDrafts = await insertRawKey('mig-drafts', ['drafts'], [DEFAULT_SPACE_ID]);
    const kUnattributable = await insertRawKey(
      'mig-orphan',
      ['main/secret/*'],
      ['space_nonexistent_ghost'],
    );

    // Run runMigrations() twice in a row to verify persistence + strict idempotency
    const target = getDbTarget();
    await runMigrations(target);
    const secondRunMutated = await migrateLegacyApiKeyPrefixes(db);
    expect(secondRunMutated).toBe(0);
    await runMigrations(target);

    async function readKeyRow(id: string) {
      const [row] = await db
        .select({
          pathPrefixes: schema.apiKeys.pathPrefixes,
          revokedAt: schema.apiKeys.revokedAt,
        })
        .from(schema.apiKeys)
        .where(eq(schema.apiKeys.id, id));
      return row;
    }

    expect((await readKeyRow(kMain.id))?.pathPrefixes).toEqual([`space:${DEFAULT_SPACE_ID}:`]);
    expect((await readKeyRow(kMainStar.id))?.pathPrefixes).toEqual([`space:${DEFAULT_SPACE_ID}:`]);
    expect((await readKeyRow(kMainMcp.id))?.pathPrefixes).toEqual([`space:${DEFAULT_SPACE_ID}:mcp`]);
    expect((await readKeyRow(kContentMcp.id))?.pathPrefixes).toEqual([
      `space:${DEFAULT_SPACE_ID}:mcp`,
    ]);
    expect((await readKeyRow(kDrafts.id))?.pathPrefixes).toEqual([
      `space:${DEFAULT_SPACE_ID}:drafts`,
    ]);
    expect((await readKeyRow(kDrafts.id))?.revokedAt).toBeNull();

    // Unattributable key whose non-empty pathPrefixes became empty MUST be revoked to prevent widening
    const orphanRow = await readKeyRow(kUnattributable.id);
    expect(orphanRow?.pathPrefixes).toEqual([]);
    expect(orphanRow?.revokedAt).not.toBeNull();
    expect(await verifyToken(kUnattributable.token)).toBeNull();

    // Creating and deleting a space literally named `drafts` MUST NOT revoke the migrated `space:space_main:drafts` key!
    const createDraftsSpace = await createSpaceRoute(
      makeReq('/api/admin/spaces', {
        cookie: env.ownerCookie,
        body: { slug: 'drafts', name: 'Drafts Space', visibility: 'private' },
      }),
    );
    expect(createDraftsSpace.status).toBe(201);

    const deleteDraftsSpace = await deleteSpaceRoute(
      makeReq('/api/admin/spaces/drafts', { method: 'DELETE', cookie: env.ownerCookie }),
      slugCtx('drafts'),
    );
    expect(deleteDraftsSpace.status).toBe(200);

    const draftsKeyAfter = await readKeyRow(kDrafts.id);
    expect(draftsKeyAfter?.pathPrefixes).toEqual([`space:${DEFAULT_SPACE_ID}:drafts`]);
    expect(draftsKeyAfter?.revokedAt).toBeNull();
    const verifiedDrafts = await verifyToken(kDrafts.token);
    expect(verifiedDrafts).not.toBeNull();
    expect(verifiedDrafts?.pathPrefixes).toEqual([`space:${DEFAULT_SPACE_ID}:drafts`]);
  }, 30_000);
});
