import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  expireUnusedPendingAssets,
  linkProposalAssetsTx,
  PENDING_ASSET_MAX_BYTES,
  PENDING_ASSET_MAX_COUNT,
  PENDING_ASSET_UNUSED_HOURS,
} from '@/lib/assets/pending';
import {
  consumeAssetUploadToken,
  deleteAsset,
  getAssetContent,
  issueAssetUploadToken,
  listAssets,
  listDeletedAssets,
  restoreAsset,
  uploadAsset,
} from '@/lib/assets/service';
import { setAssetStorageDriverForTests, type AssetStorageDriver } from '@/lib/assets/storage';
import { issueKey, verifyToken } from '@/lib/auth/keys';
import {
  createAuthorizationCode,
  redeemAuthorizationCode,
  refreshOAuthToken,
  registerOAuthClient,
  verifyOAuthAccessToken,
} from '@/lib/auth/oauth';
import { ANONYMOUS_PRINCIPAL, createUserPrincipal, type ApiKeyPrincipal } from '@/lib/auth/types';
import { closeDb, createPgPool, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { listBrokenLinks } from '@/lib/docs/links';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import * as docs from '@/lib/docs/service';
import { clearSearchCacheForTests } from '@/lib/docs/source';
import { approveProposal, rejectProposal } from '@/lib/proposals/service';

const PNG_HEADER = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
];

function png(size = PNG_HEADER.length): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(PNG_HEADER);
  return bytes;
}

const owner = createUserPrincipal({ id: 'u_pa_owner', email: 'pa-owner@example.com', name: 'Owner', role: 'owner' });
const editor = createUserPrincipal({ id: 'u_pa_editor', email: 'pa-editor@example.com', name: 'Editor', role: 'member' });
const viewer = createUserPrincipal({ id: 'u_pa_viewer', email: 'pa-viewer@example.com', name: 'Viewer', role: 'member' });

const prevSkipStarterSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;
let db: AppDb;

beforeAll(() => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
});

afterAll(async () => {
  setAssetStorageDriverForTests(null);
  if (prevSkipStarterSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = prevSkipStarterSeed;
  await closeDb();
});

beforeEach(async () => {
  clearSearchCacheForTests();
  const objects = new Map<string, Uint8Array>();
  const driver: AssetStorageDriver = {
    async put(key, bytes) {
      objects.set(key, new Uint8Array(bytes));
    },
    async get(key) {
      return objects.get(key) ?? null;
    },
    async delete(key) {
      objects.delete(key);
    },
  };
  setAssetStorageDriverForTests(driver);
  db = await resetDbForTests({ dataDir: 'memory://' });
  await db.insert(schema.user).values(
    [owner, editor, viewer].map((user) => ({ id: user.userId, name: user.name, email: user.email, emailVerified: true, role: user.role })),
  );
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
  ]);
});

async function key(name: string, writeMode: 'direct' | 'propose' = 'propose'): Promise<ApiKeyPrincipal> {
  const issued = await issueKey(owner, {
    name,
    scopes: ['read', 'write', 'delete'],
    pathPrefixes: ['*'],
    spaceIds: [DEFAULT_SPACE_ID],
    writeMode,
  });
  return (await verifyToken(issued.token))!;
}

async function visibleTo(principal: Parameters<typeof listAssets>[0], assetId: string): Promise<boolean> {
  const listed = (await listAssets(principal, 'main')).some((asset) => asset.id === assetId);
  const readable = await getAssetContent(principal, 'main', assetId).then(
    () => true,
    (error) => {
      expect(error).toMatchObject({ code: 'not_found' });
      return false;
    },
  );
  expect(listed).toBe(readable);
  return readable;
}

async function assetRow(id: string) {
  const [row] = await db.select().from(schema.assets).where(eq(schema.assets.id, id));
  return row;
}

describe('images uploaded by proposal-mode keys', () => {
  it('stays visible only to the uploader and reviewers until approval, then becomes a page attachment', async () => {
    const bot = await key('Proposal Bot');
    const otherBot = await key('Other Bot', 'direct');
    const { asset, markdownRef } = await uploadAsset(bot, 'main', { filename: 'diagram.png', bytes: png() });
    expect(asset.pendingReview).toBe(true);

    expect(await visibleTo(bot, asset.id)).toBe(true);
    expect(await visibleTo(owner, asset.id)).toBe(true);
    expect(await visibleTo(editor, asset.id)).toBe(true);
    expect(await visibleTo(viewer, asset.id)).toBe(false);
    expect(await visibleTo(ANONYMOUS_PRINCIPAL, asset.id)).toBe(false);
    expect(await visibleTo(otherBot, asset.id)).toBe(false);
    await expect(deleteAsset(otherBot, 'main', asset.id)).rejects.toMatchObject({ code: 'not_found' });

    await expect(deleteAsset(bot, 'main', asset.id)).rejects.toMatchObject({ code: 'forbidden' });

    const created = await docs.createDoc(bot, {
      space: 'main',
      path: 'guides/with-image.mdx',
      title: 'With image',
      content: `## Diagram\n\n${markdownRef}`,
    });
    expect(created).toMatchObject({ proposed: true });
    const proposalId = (created as { proposalId: string }).proposalId;

    const approved = await approveProposal(owner, proposalId);
    expect(approved.conflict).toBe(false);
    const row = await assetRow(asset.id);
    expect(row.pendingOwner).toBeNull();
    expect(row.documentId).toBe(approved.conflict ? null : approved.document.id);
    expect(await visibleTo(ANONYMOUS_PRINCIPAL, asset.id)).toBe(true);
    expect(await visibleTo(otherBot, asset.id)).toBe(true);
    expect((await listBrokenLinks(owner, 'main')).items.filter((item) => item.reason === 'asset')).toEqual([]);
  });

  it('moves the images of rejected and stale proposals to the trash unless another pending proposal uses them', async () => {
    const bot = await key('Proposal Bot');
    const page = await docs.createDoc(owner, {
      space: 'main',
      path: 'guides/sections.mdx',
      title: 'Sections',
      content: '## One\n\nFirst.\n\n## Two\n\nSecond.',
    });
    const shared = await uploadAsset(bot, 'main', { filename: 'shared.png', bytes: png() });
    const single = await uploadAsset(bot, 'main', { filename: 'single.png', bytes: png() });

    const first = (await docs.patchSection(bot, {
      space: 'main',
      path: 'guides/sections.mdx',
      heading: 'One',
      content: `First with ${shared.markdownRef} and ${single.markdownRef}`,
      expectedVersion: page.version,
    })) as { proposalId: string };
    const second = (await docs.replaceDoc(bot, {
      space: 'main',
      path: 'guides/sections.mdx',
      content: `---\ntitle: Sections\n---\n\n## One\n\n${shared.markdownRef}\n`,
      expectedVersion: page.version,
    })) as { proposalId: string };

    await rejectProposal(owner, first.proposalId);
    expect((await assetRow(single.asset.id)).deletedAt).not.toBeNull();
    expect((await assetRow(shared.asset.id)).deletedAt).toBeNull();
    expect(await visibleTo(bot, single.asset.id)).toBe(false);
    expect((await listDeletedAssets(owner, 'main')).map((asset) => asset.id)).toContain(single.asset.id);
    await expect(restoreAsset(bot, 'main', single.asset.id)).rejects.toMatchObject({ code: 'forbidden' });

    await docs.replaceDoc(owner, {
      space: 'main',
      path: 'guides/sections.mdx',
      content: '---\ntitle: Sections\n---\n\n## One\n\nChanged by a person.\n',
      expectedVersion: page.version,
    });
    const stale = await approveProposal(owner, second.proposalId);
    expect(stale.conflict).toBe(true);
    expect((await assetRow(shared.asset.id)).deletedAt).not.toBeNull();
  });

  it('links only the submitter\u2019s own pending images in the same space', async () => {
    const bot = await key('Proposal Bot');
    const otherBot = await key('Other Proposal Bot');
    const foreign = await uploadAsset(otherBot, 'main', { filename: 'foreign.png', bytes: png() });
    const created = (await docs.createDoc(bot, {
      space: 'main',
      path: 'guides/foreign.mdx',
      title: 'Foreign',
      content: foreign.markdownRef,
    })) as { proposalId: string };
    await approveProposal(owner, created.proposalId);
    expect((await assetRow(foreign.asset.id)).pendingOwner).not.toBeNull();
    expect(await visibleTo(ANONYMOUS_PRINCIPAL, foreign.asset.id)).toBe(false);
    expect(await visibleTo(bot, foreign.asset.id)).toBe(false);
  });

  it('hides the images of a proposal on a restricted page from editors who cannot review it', async () => {
    const bot = await key('Proposal Bot');
    const page = await docs.createDoc(owner, {
      space: 'main',
      path: 'guides/restricted.mdx',
      title: 'Restricted',
      content: '## One\n\nFirst.',
    });
    const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    await updatePageAccess(db, owner, space!, 'owner', {
      id: page.docId, spaceId: DEFAULT_SPACE_ID, accessMode: 'inherit', path: page.path,
    }, {
      accessMode: 'restricted',
      grants: [{ subjectType: bot.pagePermissionSubject.type, subjectId: bot.pagePermissionSubject.id, role: 'editor' }],
    });

    const { asset, markdownRef } = await uploadAsset(bot, 'main', { filename: 'restricted.png', bytes: png() });
    expect(await visibleTo(editor, asset.id)).toBe(true);

    await docs.patchSection(bot, {
      space: 'main',
      path: page.path,
      heading: 'One',
      content: `First with ${markdownRef}`,
      expectedVersion: page.version,
    });
    expect(await visibleTo(bot, asset.id)).toBe(true);
    expect(await visibleTo(owner, asset.id)).toBe(true);
    expect(await visibleTo(editor, asset.id)).toBe(false);
  });

  it('limits the size of each image and the images waiting per key', async () => {
    const bot = await key('Proposal Bot');
    await expect(
      uploadAsset(bot, 'main', { filename: 'big.png', bytes: png(PENDING_ASSET_MAX_BYTES + 1) }),
    ).rejects.toMatchObject({ status: 413 });

    for (let index = 0; index < PENDING_ASSET_MAX_COUNT; index += 1) {
      await uploadAsset(bot, 'main', { filename: `n${index}.png`, bytes: png() });
    }
    await expect(uploadAsset(bot, 'main', { filename: 'over.png', bytes: png() })).rejects.toMatchObject({
      status: 413,
      errorKey: 'pending_quota_exceeded',
    });
    await expect(issueAssetUploadToken(bot, 'main', { filename: 'over.png' })).rejects.toMatchObject({
      errorKey: 'pending_quota_exceeded',
    });

    const otherBot = await key('Other Proposal Bot');
    await expect(uploadAsset(otherBot, 'main', { filename: 'ok.png', bytes: png() })).resolves.toBeDefined();
  });

  it('caps the total size of the images waiting per key', async () => {
    const bot = await key('Proposal Bot');
    for (let index = 0; index < 10; index += 1) {
      await uploadAsset(bot, 'main', { filename: `big${index}.png`, bytes: png(PENDING_ASSET_MAX_BYTES) });
    }
    await expect(uploadAsset(bot, 'main', { filename: 'over.png', bytes: png() })).rejects.toMatchObject({
      errorKey: 'pending_quota_exceeded',
    });
  });

  it('trashes images no pending proposal uses after a day', async () => {
    const bot = await key('Proposal Bot');
    const unused = await uploadAsset(bot, 'main', { filename: 'unused.png', bytes: png() });
    const used = await uploadAsset(bot, 'main', { filename: 'used.png', bytes: png() });
    await docs.createDoc(bot, { space: 'main', path: 'guides/used.mdx', title: 'Used', content: used.markdownRef });

    expect(await expireUnusedPendingAssets(db)).toBe(0);
    const later = new Date(Date.now() + (PENDING_ASSET_UNUSED_HOURS + 1) * 60 * 60 * 1000);
    expect(await expireUnusedPendingAssets(db, later)).toBe(1);
    expect((await assetRow(unused.asset.id)).deletedAt).not.toBeNull();
    expect((await assetRow(used.asset.id)).deletedAt).toBeNull();
  });

  it('lets a proposal-mode OAuth grant upload through a token and keeps the image across token refresh', async () => {
    const client = await registerOAuthClient({ name: 'Agent', redirectUris: ['http://127.0.0.1:43999/callback'] });
    const verifier = 'verifier-' + 'b'.repeat(50);
    const code = await createAuthorizationCode({
      clientId: client.clientId,
      user: owner,
      redirectUri: client.redirectUris[0],
      codeChallenge: createHash('sha256').update(verifier).digest('base64url'),
      scopes: ['read', 'write', 'offline_access'],
      writeMode: 'propose',
    });
    const tokens = await redeemAuthorizationCode({ code, clientId: client.clientId, redirectUri: client.redirectUris[0], codeVerifier: verifier });
    const grant = (await verifyOAuthAccessToken(tokens.access_token))!;
    expect(grant.writeMode).toBe('propose');

    const ticket = await issueAssetUploadToken(grant, 'main', { filename: 'shot.png' });
    expect(ticket.pendingReview).toBe(true);
    const { asset } = await consumeAssetUploadToken(ticket.uploadToken, png());
    expect(asset.pendingReview).toBe(true);
    expect((await assetRow(asset.id)).pendingOwner).toMatch(/^oauth:/);

    const refreshed = await refreshOAuthToken({ refreshToken: tokens.refresh_token!, clientId: client.clientId });
    const sameGrant = (await verifyOAuthAccessToken(refreshed.access_token))!;
    expect(sameGrant.keyId).not.toBe(grant.keyId);
    expect(await visibleTo(sameGrant, asset.id)).toBe(true);
    expect(await visibleTo(await key('Other Bot', 'direct'), asset.id)).toBe(false);
  });
});

describe.runIf(Boolean(process.env.DATABASE_URL))('pending image cleanup racing a new proposal (PostgreSQL)', () => {
  it('keeps an image that a proposal links while another proposal using it is rejected', async () => {
    const bot = await key('Proposal Bot');
    const { asset, markdownRef } = await uploadAsset(bot, 'main', { filename: 'shared.png', bytes: png() });
    const first = (await docs.createDoc(bot, { space: 'main', path: 'guides/first.mdx', title: 'First', content: markdownRef })) as { proposalId: string };
    const second = (await docs.createDoc(bot, { space: 'main', path: 'guides/second.mdx', title: 'Second', content: 'No image yet' })) as { proposalId: string };

    const observer = createPgPool(process.env.DATABASE_URL!, { max: 1 });
    let rejected!: Promise<string>;
    try {
      await db.transaction(async (tx) => {
        const holder = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
        const holderPid = Number((holder as unknown as { rows: Array<{ pid: number }> }).rows[0].pid);
        await linkProposalAssetsTx(tx, { proposalId: second.proposalId, spaceId: DEFAULT_SPACE_ID, spaceSlug: 'main', principal: bot, content: markdownRef });
        let settled = false;
        rejected = rejectProposal(owner, first.proposalId).then(
          () => 'ok',
          (error: { code?: string }) => error.code ?? String(error),
        ).finally(() => {
          settled = true;
        });
        const deadline = Date.now() + 10_000;
        while (!settled && Date.now() < deadline) {
          const blocked = await observer.query(
            'SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))',
            [holderPid],
          );
          if (Number(blocked.rows[0].waiting) > 0) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      });
    } finally {
      await observer.end();
    }

    expect(await rejected).toBe('ok');
    expect((await assetRow(asset.id)).deletedAt).toBeNull();
    const approved = await approveProposal(owner, second.proposalId);
    expect(approved.conflict).toBe(false);
    expect((await assetRow(asset.id)).pendingOwner).toBeNull();
  });
});
