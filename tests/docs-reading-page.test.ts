import { isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Page from '@/app/(shell)/docs/[[...slug]]/page';
import { resolvePrincipal } from '@/lib/auth/principal';
import { createUserPrincipal, type Principal } from '@/lib/auth/types';
import { closeDb, ensureDbReady, resetDbForTests, schema } from '@/lib/db';
import { createDoc } from '@/lib/docs/service';

vi.mock('server-only', () => ({}));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: () => {}, replace: () => {}, push: () => {} }),
  usePathname: () => '/docs/reading/guide',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/auth/principal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/principal')>()),
  resolvePrincipal: vi.fn(),
}));

const owner = createUserPrincipal({ id: 'reading-owner', email: 'reading-owner@example.com', name: '林编辑', role: 'owner' });

async function open(principal: Principal, ...slug: string[]) {
  vi.mocked(resolvePrincipal).mockResolvedValue(principal);
  const element = await Page({ params: Promise.resolve({ slug }), searchParams: Promise.resolve({}) });
  if (!isValidElement(element)) throw new Error('expected an element');
  return renderToStaticMarkup(element);
}

const previousSkipSeed = process.env.NEXTSTIAN_SKIP_STARTER_SEED;

beforeAll(async () => {
  process.env.NEXTSTIAN_SKIP_STARTER_SEED = '1';
  await resetDbForTests({ dataDir: 'memory://' });
  const db = await ensureDbReady();
  await db
    .insert(schema.user)
    .values({ id: owner.userId, name: owner.name, email: owner.email, emailVerified: true, role: owner.role });
  await db.insert(schema.spaces).values({ id: 'space_reading', slug: 'reading', name: '阅读', visibility: 'internal' });
  await createDoc(owner, {
    space: 'reading',
    path: 'guide.mdx',
    title: 'Guide',
    content: '## 第一节\n\n正文\n\n## 第二节\n\n正文',
  });
  await createDoc(owner, { space: 'reading', path: 'flat.mdx', title: 'Flat', content: '没有小标题' });
});

afterAll(async () => {
  await closeDb();
  if (previousSkipSeed === undefined) delete process.env.NEXTSTIAN_SKIP_STARTER_SEED;
  else process.env.NEXTSTIAN_SKIP_STARTER_SEED = previousSkipSeed;
});

describe('reading page', () => {
  it('says who changed the page, when and which version in one line, without internal names', async () => {
    const html = await open(owner, 'reading', 'guide');
    expect(html).toMatch(/data-sky="byline"[^>]*>.*林编辑.*修改于 <time[^>]*dateTime="[^"]+"[^>]*>[^<]+<\/time> · v1<\/p>/);
    expect(html.match(/>v1</g) ?? []).toHaveLength(0);
    for (const hidden of ['create_doc', '文档路径', '当前版本', 'HTTP / MCP', '同源', '实时同步', 'Copy Markdown']) {
      expect(html).not.toContain(hidden);
    }
    expect(html).toContain('复制 Markdown');
    expect(html).toContain('AI 索引');
    expect(html).toContain('aria-label="页面位置"');
  });

  it('offers the outline on narrow screens when the page has headings', async () => {
    const html = await open(owner, 'reading', 'guide');
    expect(html).toContain('aria-label="本页大纲"');
    expect(html).toContain('aria-label="页面大纲"');

    const flat = await open(owner, 'reading', 'flat');
    expect(flat).not.toContain('aria-label="本页大纲"');
    expect(flat).not.toContain('aria-label="页面大纲"');
  });
});
