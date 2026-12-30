import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET as referencesRoute } from '@/app/api/spaces/[slug]/assets/[id]/references/route';
import { AssetReferenceSummary } from '@/components/asset-delete-dialog';
import { listAssetReferences } from '@/lib/assets/references';
import { uploadAsset } from '@/lib/assets/service';
import { setAssetStorageDriverForTests } from '@/lib/assets/storage';
import { ANONYMOUS_PRINCIPAL, createUserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import * as docs from '@/lib/docs/service';
import { createSpace } from '@/lib/spaces/service';

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

const owner = createUserPrincipal({ id: 'ref-owner', email: 'owner@example.com', name: 'Owner', role: 'owner' });
const editor = createUserPrincipal({ id: 'ref-editor', email: 'editor@example.com', name: 'Editor', role: 'member' });
const viewer = createUserPrincipal({ id: 'ref-viewer', email: 'viewer@example.com', name: 'Viewer', role: 'member' });

let db: AppDb;
let assetsDir: string;

async function page(space: string, file: string, title: string, body: string) {
  return docs.createDoc(owner, { space, path: file, title, content: `---\ntitle: ${title}\n---\n\n${body}\n` });
}

beforeEach(async () => {
  vi.stubEnv('NEXTSTIAN_SKIP_STARTER_SEED', '1');
  assetsDir = mkdtempSync(path.join(tmpdir(), 'nextstian-asset-refs-'));
  vi.stubEnv('NEXTSTIAN_ASSETS_DIR', assetsDir);
  setAssetStorageDriverForTests(null);
  db = await resetDbForTests();
  await db.insert(schema.user).values(
    [owner, editor, viewer].map((principal) => ({
      id: principal.userId,
      name: principal.actor.name,
      email: `${principal.userId}@example.com`,
      emailVerified: true,
      role: principal.role,
    })),
  );
  await db.insert(schema.spaceMembers).values([
    { spaceId: DEFAULT_SPACE_ID, userId: editor.userId, role: 'editor' },
    { spaceId: DEFAULT_SPACE_ID, userId: viewer.userId, role: 'viewer' },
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

describe('asset references', () => {
  it('names the pages the caller can read and only counts the others', async () => {
    const { asset } = await uploadAsset(owner, 'main', { filename: 'shared.png', bytes: PNG_BYTES });
    await createSpace(owner, { slug: 'team', name: '产品团队', visibility: 'private' });
    await page('main', 'open.mdx', '公开页', asset.markdownRef);
    const locked = await page('main', 'locked.mdx', '受限页', asset.markdownRef);
    await page('team', 'secret.mdx', '团队页', asset.markdownRef);
    await page('main', 'unrelated.mdx', '无关页', '没有图片');
    await db
      .update(schema.documents)
      .set({ accessMode: 'restricted' })
      .where(and(eq(schema.documents.spaceId, DEFAULT_SPACE_ID), eq(schema.documents.id, locked.docId)));

    const seenByEditor = await listAssetReferences(editor, 'main', asset.id);
    expect(seenByEditor.pages).toEqual([{ title: '公开页', url: '/docs/main/open', spaceSlug: 'main' }]);
    expect(seenByEditor.hiddenCount).toBe(2);
    expect(JSON.stringify(seenByEditor)).not.toMatch(/受限页|团队页|locked|secret/);

    const seenByOwner = await listAssetReferences(owner, 'main', asset.id);
    expect(seenByOwner.pages.map((item) => item.title).sort()).toEqual(['公开页', '受限页', '团队页'].sort());
    expect(seenByOwner.hiddenCount).toBe(0);
  });

  it('requires the same rights as deleting the asset', async () => {
    const { asset } = await uploadAsset(owner, 'main', { filename: 'one.png', bytes: PNG_BYTES });

    await expect(listAssetReferences(viewer, 'main', asset.id)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(listAssetReferences(ANONYMOUS_PRINCIPAL, 'main', asset.id)).rejects.toMatchObject({
      code: expect.stringMatching(/unauthorized|not_found/),
    });
    await expect(listAssetReferences(owner, 'main', 'ast_missing')).rejects.toMatchObject({ code: 'not_found' });

    const response = await referencesRoute(
      new Request(`http://127.0.0.1:3000/api/spaces/main/assets/${asset.id}/references`, {
        headers: { host: '127.0.0.1:3000' },
      }),
      { params: Promise.resolve({ slug: 'main', id: asset.id }) },
    );
    expect([401, 404]).toContain(response.status);
  });

  it('ignores deleted pages', async () => {
    const { asset } = await uploadAsset(owner, 'main', { filename: 'two.png', bytes: PNG_BYTES });
    const gone = await page('main', 'gone.mdx', '旧页', asset.markdownRef);
    await db.update(schema.documents).set({ deletedAt: new Date() }).where(eq(schema.documents.id, gone.docId));

    expect(await listAssetReferences(owner, 'main', asset.id)).toEqual({ pages: [], hiddenCount: 0 });
  });
});

describe('delete confirmation summary', () => {
  const render = (pages: { title: string; url: string; spaceSlug: string }[], hiddenCount: number) =>
    renderToStaticMarkup(createElement(AssetReferenceSummary, { references: { pages, hiddenCount }, spaceSlug: 'main' }));

  it('lists the pages and counts the unreadable ones', () => {
    const html = render([{ title: '公开页', url: '/docs/main/open', spaceSlug: 'main' }], 2);
    expect(html).toContain('有 3 个页面正在引用');
    expect(html).toContain('公开页');
    expect(html).toContain('另有 2 个你无权查看的页面也在引用');
  });

  it('says so when nothing references the image', () => {
    expect(render([], 0)).toContain('没有发现正在引用这张图片的页面');
  });
});
