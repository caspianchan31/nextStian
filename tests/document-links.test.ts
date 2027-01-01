import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as brokenLinksRoute } from '@/app/api/spaces/[slug]/broken-links/route';
import { GET as backlinksRoute } from '@/app/api/spaces/[slug]/pages/[id]/backlinks/route';
import { deleteAsset, uploadAsset } from '@/lib/assets/service';
import { setAssetStorageDriverForTests } from '@/lib/assets/storage';
import { requireAuthenticated } from '@/lib/auth/principal';
import {
  ANONYMOUS_PRINCIPAL,
  createApiKeyPrincipal,
  createUserPrincipal,
  type Principal,
  type UserPrincipal,
} from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { classifyHref, extractPageLinks, resetLinkFreshness } from '@/lib/docs/link-index';
import { listBacklinks, listBrokenLinks } from '@/lib/docs/links';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import * as docs from '@/lib/docs/service';
import { buildSource } from '@/lib/docs/source';
import { PLATFORM_MIGRATIONS } from '@/lib/platform/contract';
import { createSpace } from '@/lib/spaces/service';

vi.mock('@/lib/auth/principal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/principal')>();
  return { ...actual, requireAuthenticated: vi.fn(actual.requireAuthenticated) };
});

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

const user = (id: string, role: 'owner' | 'member') =>
  createUserPrincipal({ id, email: `${id}@example.com`, name: id, role });
const owner = user('links-owner', 'owner');
const viewer = user('links-viewer', 'member');
const outsider = user('links-outsider', 'member');

let db: AppDb;
let assetsDir: string;

const page = (file: string, title: string, body: string, space = 'main', parentId?: string) =>
  docs.createDoc(owner, {
    space,
    path: file,
    title,
    content: `---\ntitle: ${title}\n---\n\n${body}\n`,
    ...(parentId ? { parentId } : {}),
  });

async function restrict(docId: string, spaceId = DEFAULT_SPACE_ID) {
  const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, docId));
  const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, spaceId));
  await updatePageAccess(db, owner, space, 'owner', row, { accessMode: 'restricted', grants: [] });
}

async function backlinkTitles(principal: Principal, space: string, file: string) {
  const source = await buildSource(principal, space);
  const target = source.getPages().find((item) => item.data.summary.path === file)!;
  const listing = await listBacklinks(principal, source, target.data.summary.docId);
  expect(listing.complete).toBe(true);
  return listing.pages.map((item) => item.title);
}

async function broken(principal: Principal, space = 'main') {
  const listing = await listBrokenLinks(principal, space);
  expect(listing.complete).toBe(true);
  return listing.items.map((item) => ({ from: item.source.path, href: item.href, reason: item.reason }));
}

beforeEach(async () => {
  vi.stubEnv('NEXTSTIAN_SKIP_STARTER_SEED', '1');
  assetsDir = mkdtempSync(path.join(tmpdir(), 'nextstian-links-'));
  vi.stubEnv('NEXTSTIAN_ASSETS_DIR', assetsDir);
  setAssetStorageDriverForTests(null);
  resetLinkFreshness();
  db = await resetDbForTests();
  await db.insert(schema.user).values(
    [owner, viewer, outsider].map((principal) => ({
      id: principal.userId,
      name: principal.actor.name,
      email: `${principal.userId}@example.com`,
      emailVerified: true,
      role: principal.role,
    })),
  );
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
    { spaceId: DEFAULT_SPACE_ID, userId: outsider.userId, role: 'viewer' },
  ]);
});

afterEach(() => {
  setAssetStorageDriverForTests(null);
  vi.unstubAllEnvs();
  rmSync(assetsDir, { recursive: true, force: true });
});

afterAll(async () => {
  await closeDb();
});

describe('link extraction', () => {
  it('reads links from the Markdown tree, resolved like the browser resolves them', () => {
    const body = [
      '## Setup steps',
      '',
      '[absolute](/docs/main/guides/intro#setup) [relative](./sibling) [up](../other.md) [self](#setup-steps)',
      '[external](https://example.com/docs/main/x) [mail](mailto:a@example.com)',
      '![pic](/api/spaces/main/assets/asset_1) [ref][r]',
      '',
      '`[not a link](/docs/main/code)`',
      '',
      '```md',
      '[fenced](/docs/main/fenced)',
      '```',
      '',
      '<Cards><Card title="Card" href="/docs/team/plan" /></Cards>',
      '',
      '<Accordions><Accordion title="More" id="faq-more">x</Accordion></Accordions>',
      '',
      '[r]: /docs/main/referenced',
    ].join('\n');
    const { links, anchors } = extractPageLinks(`---\ntitle: T\n---\n\n${body}`, 'guides/intro.mdx', 'main');
    expect(links.map((link) => [link.kind, link.targetKey ?? link.assetId, link.anchor])).toEqual([
      ['page', 'main/guides/intro', 'setup'],
      ['page', 'main/guides/sibling', null],
      ['page', 'main/other', null],
      ['page', 'main/guides/intro', 'setup-steps'],
      ['asset', 'asset_1', null],
      ['page', 'team/plan', null],
      ['page', 'main/referenced', null],
    ]);
    expect(links[0]).toMatchObject({ label: 'absolute', line: 7 });
    expect(anchors).toEqual(expect.arrayContaining(['setup-steps', 'faq-more']));
  });

  it('ignores addresses that are not pages or attachments of this site', () => {
    for (const href of ['https://other.test/docs/main', '//evil.test/docs/main', 'javascript:alert(1)', '/api/search', '/spaces/main']) {
      expect(classifyHref(href, '/docs/main/a')).toBeNull();
    }
    expect(classifyHref('/docs/main/%E4%B8%AD%E6%96%87', '/docs/main/a')).toMatchObject({ targetKey: 'main/中文' });
    expect(classifyHref('/docs/main/a.md', '/docs/main/a')).toMatchObject({ targetKey: 'main/a' });
  });
});

describe('backlinks', () => {
  it('lists pages that link here, through old addresses too, and follows edits', async () => {
    const target = await page('target.mdx', 'Target', '## Intro\n\nbody');
    await page('a.mdx', 'Alpha', '[to target](/docs/main/target)');
    await page('b.mdx', 'Beta', '[legacy](/docs/target) and [anchor](target#intro)');
    await page('c.mdx', 'Gamma', '[elsewhere](/docs/main/a)');
    expect(await backlinkTitles(viewer, 'main', 'target.mdx')).toEqual(['Alpha', 'Beta']);

    await docs.moveDoc(owner, { space: 'main', from: 'target.mdx', to: 'moved.mdx' });
    expect(await backlinkTitles(viewer, 'main', 'moved.mdx')).toEqual(['Alpha', 'Beta']);

    const alpha = await docs.readDoc(owner, 'a.mdx', 'main');
    await docs.replaceDoc(owner, {
      space: 'main',
      path: 'a.mdx',
      content: '---\ntitle: Alpha\n---\n\nno links now\n',
      expectedVersion: alpha.version,
    });
    expect(await backlinkTitles(viewer, 'main', 'moved.mdx')).toEqual(['Beta']);
    expect(target.docId).toBeTruthy();
  });

  it('never shows linking pages the reader cannot open', async () => {
    await page('target.mdx', 'Target', 'body');
    const secret = await page('secret.mdx', 'Secret plan', '[x](/docs/main/target)');
    await restrict(secret.docId);
    await createSpace(owner, { slug: 'team', name: 'Team', visibility: 'private' });
    await page('plan.mdx', 'Team roadmap', '[x](/docs/main/target)', 'team');
    await page('open.mdx', 'Open', '[x](/docs/main/target)');

    expect(await backlinkTitles(owner, 'main', 'target.mdx')).toEqual(['Open', 'Secret plan', 'Team roadmap']);
    expect(await backlinkTitles(viewer, 'main', 'target.mdx')).toEqual(['Open']);
    expect(await backlinkTitles(ANONYMOUS_PRINCIPAL, 'main', 'target.mdx')).toEqual(['Open']);

    const source = await buildSource(viewer, 'main');
    const docId = source.getPages().find((item) => item.data.summary.path === 'target.mdx')!.data.summary.docId;
    const listing = await listBacklinks(viewer, source, docId);
    expect(JSON.stringify(listing)).not.toMatch(/Secret|secret|Team|team|roadmap|plan/);
  });

  it('respects the path limits of an API key', async () => {
    await page('target.mdx', 'Target', 'body');
    await page('guides/inside.mdx', 'Inside', '[x](/docs/main/target)');
    await page('notes/outside.mdx', 'Outside', '[x](/docs/main/target)');
    const key = createApiKeyPrincipal({
      keyId: 'links-key',
      keyName: 'links-key',
      userId: owner.userId,
      userRole: 'owner',
      scopes: ['read'],
      pathPrefixes: [`space:${DEFAULT_SPACE_ID}:guides`, `space:${DEFAULT_SPACE_ID}:target`],
      spaceIds: [DEFAULT_SPACE_ID],
      writeMode: 'direct',
    });
    expect(await backlinkTitles(key, 'main', 'target.mdx')).toEqual(['Inside']);
  });

  it('names a child page by its parent page title, never one the reader cannot open', async () => {
    await page('target.mdx', 'Target', 'body');
    const parent = await page('airport.mdx', 'AI 机场', 'parent body');
    await page('airport/game.mdx', 'Game', '[x](/docs/main/target)', 'main', parent.docId);
    const trails = async (principal: Principal) => {
      const source = await buildSource(principal, 'main');
      const target = source.getPages().find((item) => item.data.summary.path === 'target.mdx')!;
      const listing = await listBacklinks(principal, source, target.data.summary.docId);
      return listing.pages.map((item) => ({ title: item.title, breadcrumbs: item.breadcrumbs }));
    };

    expect(await trails(viewer)).toEqual([{ title: 'Game', breadcrumbs: [expect.any(String), 'AI 机场'] }]);

    const key = createApiKeyPrincipal({
      keyId: 'links-child-key',
      keyName: 'links-child-key',
      userId: owner.userId,
      userRole: 'owner',
      scopes: ['read'],
      pathPrefixes: [`space:${DEFAULT_SPACE_ID}:airport/game`, `space:${DEFAULT_SPACE_ID}:target`],
      spaceIds: [DEFAULT_SPACE_ID],
      writeMode: 'direct',
    });
    expect(JSON.stringify(await trails(key))).not.toContain('AI 机场');

    await restrict(parent.docId);
    expect(JSON.stringify(await trails(viewer))).not.toContain('AI 机场');
    expect(JSON.stringify(await trails(ANONYMOUS_PRINCIPAL))).not.toContain('AI 机场');
  });

  it('answers the delete dialog over the API with only pages the caller can open', async () => {
    const target = await page('target.mdx', 'Target', 'body');
    const secret = await page('secret.mdx', 'Secret plan', '[x](/docs/main/target)');
    await restrict(secret.docId);
    await page('open.mdx', 'Open', '[x](/docs/main/target) [y](/docs/main/secret)');
    const call = (principal: Principal | null, docId: string) => {
      if (principal) vi.mocked(requireAuthenticated).mockResolvedValueOnce(principal as UserPrincipal);
      return backlinksRoute(
        new Request(`http://127.0.0.1:3000/api/spaces/main/pages/${docId}/backlinks`, {
          headers: { host: '127.0.0.1:3000' },
        }),
        { params: Promise.resolve({ slug: 'main', id: docId }) },
      );
    };

    const anonymous = await call(null, target.docId);
    expect(anonymous.status).toBe(401);

    const asViewer = await call(viewer, target.docId);
    expect(asViewer.status).toBe(200);
    expect(asViewer.headers.get('cache-control')).toContain('no-store');
    const body = await asViewer.json();
    expect(body.pages.map((item: { title: string }) => item.title)).toEqual(['Open']);
    expect(body.more).toBe(0);
    expect(JSON.stringify(body)).not.toMatch(/Secret|secret/);

    const asOwner = await (await call(owner, target.docId)).json();
    expect(asOwner.pages.map((item: { title: string }) => item.title)).toEqual(['Open', 'Secret plan']);

    expect((await (await call(owner, secret.docId)).json()).pages).toHaveLength(1);
    expect(await (await call(viewer, secret.docId)).json()).toEqual({ complete: true, pages: [], more: 0 });
  });
});

describe('broken links', () => {
  it('finds missing and deleted pages, missing anchors and attachments', async () => {
    const gone = await page('gone.mdx', 'Gone', 'body');
    await page('target.mdx', 'Target', '## 安装\n\n## Usage\n\nbody');
    const { asset } = await uploadAsset(owner, 'main', { filename: 'kept.png', bytes: PNG_BYTES });
    const { asset: removed } = await uploadAsset(owner, 'main', { filename: 'removed.png', bytes: PNG_BYTES });
    await page(
      'source.mdx',
      'Source',
      [
        '[ok](/docs/main/target#usage) [cjk](/docs/main/target#安装) [bad anchor](/docs/main/target#nope)',
        '[missing](/docs/main/missing) [deleted](/docs/main/gone) [folder](/docs/main) [self](#nowhere)',
        `![kept](${asset.url}) ![removed](${removed.url}) ![unknown](/api/spaces/main/assets/asset_unknown)`,
      ].join('\n'),
    );
    await docs.deleteDoc(owner, { space: 'main', path: gone.path, expectedVersion: gone.version });
    await deleteAsset(owner, 'main', removed.id);

    expect(await broken(viewer)).toEqual([
      { from: 'source.mdx', href: '/docs/main/target#nope', reason: 'anchor' },
      { from: 'source.mdx', href: '/docs/main/missing', reason: 'page' },
      { from: 'source.mdx', href: '/docs/main/gone', reason: 'page' },
      { from: 'source.mdx', href: '#nowhere', reason: 'anchor' },
      { from: 'source.mdx', href: removed.url, reason: 'asset' },
      { from: 'source.mdx', href: '/api/spaces/main/assets/asset_unknown', reason: 'asset' },
    ]);
    const listing = await listBrokenLinks(owner, 'main');
    expect(listing.items[0]).toMatchObject({ line: 5, label: 'bad anchor', source: { editUrl: '/edit/main/source' } });
    expect((await listBrokenLinks(viewer, 'main')).items[0].source.editUrl).toBeNull();
  });

  it('judges targets and sources by what the reader can open', async () => {
    const secret = await page('secret.mdx', 'Secret', '## Inside\n\nbody');
    await restrict(secret.docId);
    const hiddenSource = await page('hidden-source.mdx', 'Hidden source', '[x](/docs/main/nowhere-hidden)');
    await restrict(hiddenSource.docId);
    await createSpace(owner, { slug: 'team', name: 'Team', visibility: 'private' });
    await page('plan.mdx', 'Plan', '## Goals\n\nbody', 'team');
    await page('team-only.mdx', 'Team only', '[x](/docs/main/nowhere-team)', 'team');
    await page(
      'links.mdx',
      'Links',
      '[secret](/docs/main/secret#inside) [team](/docs/team/plan#goals) [team bad](/docs/team/plan#none)',
    );

    expect(await broken(owner)).toEqual([
      { from: 'hidden-source.mdx', href: '/docs/main/nowhere-hidden', reason: 'page' },
      { from: 'links.mdx', href: '/docs/team/plan#none', reason: 'anchor' },
    ]);
    const forViewer = await broken(viewer);
    expect(forViewer).toEqual([
      { from: 'links.mdx', href: '/docs/main/secret#inside', reason: 'page' },
      { from: 'links.mdx', href: '/docs/team/plan#goals', reason: 'page' },
      { from: 'links.mdx', href: '/docs/team/plan#none', reason: 'page' },
    ]);
    const text = JSON.stringify(await listBrokenLinks(viewer, 'main'));
    expect(text).not.toMatch(/Hidden source|hidden-source|nowhere-hidden|nowhere-team|Team only|Goals/);
    await expect(listBrokenLinks(viewer, 'team')).rejects.toMatchObject({ code: 'not_found' });
    expect(await broken(owner, 'team')).toEqual([{ from: 'team-only.mdx', href: '/docs/main/nowhere-team', reason: 'page' }]);
  });

  it('asks anonymous callers to sign in', async () => {
    const response = await brokenLinksRoute(
      new Request('http://127.0.0.1:3000/api/spaces/main/broken-links', { headers: { host: '127.0.0.1:3000' } }),
      { params: Promise.resolve({ slug: 'main' }) },
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toContain('no-store');
  });

  it('re-reads only pages that changed', async () => {
    const first = await page('one.mdx', 'One', '[x](/docs/main/missing-one)');
    await page('two.mdx', 'Two', '[x](/docs/main/missing-two)');
    expect(await broken(owner)).toHaveLength(2);
    const before = await db.select().from(schema.documentLinkSources);
    const indexedAt = new Map(before.map((row) => [row.documentId, row.indexedAt.getTime()]));

    await docs.replaceDoc(owner, {
      space: 'main',
      path: 'one.mdx',
      content: '---\ntitle: One\n---\n\n[x](/docs/main/two)\n',
      expectedVersion: first.version,
    });
    expect(await broken(owner)).toEqual([{ from: 'two.mdx', href: '/docs/main/missing-two', reason: 'page' }]);
    const after = await db.select().from(schema.documentLinkSources);
    const changed = after.filter((row) => row.indexedAt.getTime() !== indexedAt.get(row.documentId));
    expect(changed.map((row) => row.documentId)).toEqual([first.docId]);
  });
});

describe('link index migration', () => {
  it('is additive and listed in the platform contract', async () => {
    const at = PLATFORM_MIGRATIONS.indexOf('0022_document_links');
    expect(at).toBeGreaterThan(-1);
    expect(PLATFORM_MIGRATIONS[at - 1]).toBe('0021_oauth_grants');
    const { readFileSync } = await import('node:fs');
    const migration = readFileSync(path.join(process.cwd(), 'drizzle', '0022_document_links.sql'), 'utf8');
    expect(migration).not.toMatch(/\bDROP\b|\bALTER\b|\bTRUNCATE\b|DELETE FROM|^\s*UPDATE\b/im);
    const tables = await db.execute(
      sql`SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_name IN ('document_links', 'document_link_sources') ORDER BY 1`,
    );
    expect((tables as unknown as { rows: Array<{ name: string }> }).rows.map((row) => row.name)).toEqual([
      'document_link_sources',
      'document_links',
    ]);
  });
});
