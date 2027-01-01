import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createUserPrincipal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { listPagePermissionsForSpace, updatePageAccess } from '@/lib/docs/page-permissions';
import { createDoc, readDoc, summaries } from '@/lib/docs/service';
import {
  BUILT_IN_TEMPLATES,
  isTemplatePath,
  referencesAssets,
  spaceTemplates,
  templateBody,
} from '@/lib/docs/templates';
import { openingMode } from '@/lib/editor/opening';

vi.mock('server-only', () => ({}));

const user = (id: string) => createUserPrincipal({ id, email: `${id}@example.com`, name: id, role: 'member' });
const owner = createUserPrincipal({ id: 'tpl-owner', email: 'tpl-owner@example.com', name: 'o', role: 'owner' });
const granted = user('tpl-granted');
const other = user('tpl-other');

describe('template helpers', () => {
  it('lists pages under templates/ except the directory home page, by title', () => {
    const docs = [
      { path: 'templates/weekly.mdx', title: '周报' },
      { path: 'templates/index.mdx', title: '模板' },
      { path: 'Templates/Review.md', title: '复盘' },
      { path: 'templates/team/retro.mdx', title: '回顾' },
      { path: 'guide/templates/x.mdx', title: 'X' },
      { path: 'templates.mdx', title: 'Y' },
    ];
    expect(spaceTemplates(docs).map((doc) => doc.path)).toEqual([
      'Templates/Review.md',
      'templates/team/retro.mdx',
      'templates/weekly.mdx',
    ]);
    expect(isTemplatePath('templates/index.md')).toBe(false);
  });

  it('drops the template frontmatter and keeps the body', () => {
    expect(templateBody('---\ntitle: 周报\nicon: BookOpen\n---\n\n## 本周\n\n- 事项\n')).toBe('## 本周\n\n- 事项\n');
    expect(templateBody('## 没有 frontmatter\n')).toBe('## 没有 frontmatter\n');
    expect(templateBody('---\ntitle: T\n---\n\n---\n\n正文')).toBe('\n---\n\n正文');
  });

  it('notices attachments of this site', () => {
    expect(referencesAssets('![图](/api/spaces/main/assets/asset_abc-1)')).toBe(true);
    expect(referencesAssets('[外链](https://example.com/a.png)')).toBe(false);
  });
});

describe('creating a page from a template', () => {
  const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

  beforeAll(async () => {
    process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
    await resetDbForTests({ dataDir: 'memory://' });
    const db = await ensureDbReady();
    for (const item of [owner, granted, other]) {
      await db
        .insert(schema.user)
        .values({ id: item.userId, name: item.name, email: item.email, emailVerified: true, role: item.role });
    }
    await db.insert(schema.spaceMembers).values([
      { spaceId: DEFAULT_SPACE_ID, userId: owner.userId, role: 'owner' },
      { spaceId: DEFAULT_SPACE_ID, userId: granted.userId, role: 'editor' },
      { spaceId: DEFAULT_SPACE_ID, userId: other.userId, role: 'editor' },
    ]);
    await createDoc(owner, { space: 'main', path: 'templates/open.mdx', title: '公开模板', content: '## 公开\n\n正文' });
    const secret = await createDoc(owner, {
      space: 'main',
      path: 'templates/secret.mdx',
      content: '---\ntitle: 受限模板\ndescription: 模板说明\n---\n\n## 受限\n\n只给部分人\n',
    });
    const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, secret.docId));
    await updatePageAccess(db, owner, { id: DEFAULT_SPACE_ID, visibility: 'public', allowMcpWrite: true }, 'owner', row, {
      accessMode: 'restricted',
      grants: [{ subjectType: 'user', subjectId: granted.userId, role: 'viewer' }],
    });
  });

  afterAll(async () => {
    await closeDb();
    if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
    else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
  });

  it('offers only the templates the writer may read', async () => {
    expect(spaceTemplates(await summaries(granted, '', 'main')).map((doc) => doc.path)).toEqual([
      'templates/open.mdx',
      'templates/secret.mdx',
    ]);
    expect(spaceTemplates(await summaries(other, '', 'main')).map((doc) => doc.path)).toEqual(['templates/open.mdx']);
    await expect(readDoc(other, 'templates/secret.mdx', 'main')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('takes the title the writer typed and none of the template page access', async () => {
    const template = await readDoc(granted, 'templates/secret.mdx', 'main');
    const created = await createDoc(granted, { space: 'main', title: '我的页面', content: templateBody(template.content) });
    const page = await readDoc(other, created.path, 'main');
    expect(page.title).toBe('我的页面');
    expect(page.description ?? '').toBe('');
    expect(page.content).toContain('只给部分人');

    const db = await ensureDbReady();
    const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, created.docId));
    expect(row.accessMode).toBe('inherit');
    expect((await listPagePermissionsForSpace(db, DEFAULT_SPACE_ID)).get(created.docId) ?? []).toEqual([]);
  });

  it('creates valid pages from the built-in templates that open in the block editor', async () => {
    for (const template of BUILT_IN_TEMPLATES) {
      const created = await createDoc(owner, { space: 'main', title: `从${template.title}新建`, content: template.body });
      const page = await readDoc(owner, created.path, 'main');
      expect(page.title).toBe(`从${template.title}新建`);
      expect(openingMode(page.content, 'mdx')).toEqual({ blocks: true });
    }
  });
});
