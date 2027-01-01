import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { GET as statusGet, POST as statusPost } from '@/app/api/search/status/route';
import * as principalMod from '@/lib/auth/principal';
import { SearchIndexPanel } from '@/components/search-index-panel';
import { ANONYMOUS_PRINCIPAL, createApiKeyPrincipal, createUserPrincipal, type Principal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { updatePageAccess } from '@/lib/docs/page-permissions';
import { clearSearchCacheForTests, searchReadableSpaces } from '@/lib/docs/source';
import { createDocsMcpServer } from '@/lib/mcp/server';
import { parseSearchFilters } from '@/lib/search/facets';
import {
  getSearchIndexHealth,
  INLINE_SYNC_LIMIT,
  rebuildSearchIndex,
  waitForSearchRebuild,
} from '@/lib/search/indexer';
import { getRetrievalStatus, registerVectorProvider } from '@/lib/search/retrieval';
import { parseSearchQuery, toTsVector } from '@/lib/search/tokenize';

const owner = createUserPrincipal({ id: 'search-owner', email: 'owner@example.com', name: 'Owner', role: 'owner' });
const member = createUserPrincipal({ id: 'search-member', email: 'member@example.com', name: 'Member', role: 'member' });

let db: AppDb;

async function insertDoc(id: string, title: string, body: string, extra: Partial<typeof schema.documents.$inferInsert> = {}) {
  const content = `---\ntitle: ${title}\n---\n\n${body}\n`;
  await db.insert(schema.documents).values({
    id,
    spaceId: DEFAULT_SPACE_ID,
    path: `${id}.mdx`,
    title,
    content,
    frontmatter: { title },
    contentHash: `${id}-1`,
    ...extra,
  });
}

const pagesOf = (hits: Array<{ url: string }>) => [...new Set(hits.map((hit) => hit.url.split('#')[0]))];
const urls = async (query: string, principal: Principal = ANONYMOUS_PRINCIPAL, space?: string) =>
  pagesOf(await searchReadableSpaces(principal, query, space));
const indexRows = () => db.select().from(schema.documentSearchIndex);

beforeEach(async () => {
  await waitForSearchRebuild();
  clearSearchCacheForTests();
  db = await resetDbForTests();
  await db.insert(schema.user).values([
    { id: owner.userId, name: 'Owner', email: owner.email, emailVerified: true, role: 'owner' },
    { id: member.userId, name: 'Member', email: member.email, emailVerified: true, role: 'member' },
  ]);
  await db.update(schema.spaces).set({ visibility: 'public', seededAt: new Date() }).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
  await db.delete(schema.documents);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await waitForSearchRebuild();
  await closeDb();
});

describe('CJK tokenization', () => {
  it('indexes words, bigrams and run endings, and searches single characters by prefix', () => {
    const { vector } = toTsVector([{ weight: 'A', text: 'ＰｏｓｔｇｒｅＳＱＬ 知识库' }]);
    expect(vector).toBe("'postgresql':1A '知识':1A '识库':1A '库':1A");
    expect(parseSearchQuery('库')?.anyQuery).toBe("'库':*");
    expect(parseSearchQuery('知识库 Guide')?.allQuery).toBe("'知识' & '识库' & 'guide':*");
    expect(parseSearchQuery('。？')).toBeNull();
  });

  it('joins Chinese lines and flags documents too large to index completely', () => {
    expect(toTsVector([{ weight: 'C', text: '知\n识' }]).vector).toContain("'知识'");
    const huge = Array.from({ length: 70_000 }, (_, index) => `w${index}`).join(' ');
    expect(toTsVector([{ weight: 'C', text: huge }]).truncated).toBe(true);
  });
});

describe('indexed CJK search', () => {
  it.each([
    ['单字', '限', '权限模型说明'],
    ['跨分词子串', '子纠', '量子纠缠现象'],
    ['代码块内中文', '幂等键校验', '```ts\n// 幂等键校验\n```'],
    ['中英混合', '向量召回 PostgreSQL', '向量召回使用 PostgreSQL 完成'],
    ['中文换行', '跨行短语', '这是一段跨行\n短语内容'],
  ])('finds %s', async (_kind, query, body) => {
    await insertDoc('target', '目标页面', body);
    await insertDoc('other', '无关页面', '完全不同的内容');
    expect(await urls(query)).toEqual(['/docs/main/target']);
    expect(await indexRows()).toHaveLength(2);
  });

  it('ranks title phrases, then body phrases, then partial matches', async () => {
    await insertDoc('partial', '丙', '只提到归档');
    await insertDoc('body', '乙', '这里记录归档策略：超时');
    await insertDoc('scattered', '丁', '归档说明和档策，另有策略，超时');
    await insertDoc('title', '归档策略', '正文');
    expect(await urls('归档策略')).toEqual([
      '/docs/main/title', '/docs/main/body', '/docs/main/scattered', '/docs/main/partial',
    ]);
    expect((await urls('归档策略：超时'))[0]).toBe('/docs/main/body');
  });

  it('returns the same anchors and breadcrumbs as the in-memory search', async () => {
    await insertDoc('guide', '部署指南', '## 灰度放量\n\n灰度放量分三步进行。', { path: 'ops/guide.mdx' });
    await db.insert(schema.folderMeta).values({ spaceId: DEFAULT_SPACE_ID, folder: 'ops', meta: { title: '运维' } });
    const indexed = await searchReadableSpaces(ANONYMOUS_PRINCIPAL, '灰度放量');
    expect(await indexRows()).toHaveLength(1);

    vi.stubEnv('NEXTSTIAN_SEARCH_ENGINE', 'memory');
    const memory = await searchReadableSpaces(ANONYMOUS_PRINCIPAL, '灰度放量');
    const shape = (hits: typeof memory) =>
      hits.map(({ type, url, content, breadcrumbs }) => ({ type, url, content, breadcrumbs })).sort((a, b) =>
        `${a.type}${a.url}${a.content}`.localeCompare(`${b.type}${b.url}${b.content}`),
      );
    expect(shape(indexed)).toEqual(shape(memory));
  });

  it('puts child pages under their parent page title in both searches, only when it is readable', async () => {
    await insertDoc('airport', 'AI 机场', '父页面正文');
    await insertDoc('game', '机场小游戏', '跑道调度玩法', { path: 'airport/game.mdx', parentId: 'airport' });
    await insertDoc('free', '独立页面', '跑道调度说明');
    const trails = async () =>
      Object.fromEntries(
        (await searchReadableSpaces(member, '跑道调度'))
          .filter((hit) => hit.type === 'page')
          .map((hit) => [hit.url, hit.breadcrumbs]),
      );
    const expected = { '/docs/main/airport/game': [expect.any(String), 'AI 机场'], '/docs/main/free': [expect.any(String)] };
    expect(await trails()).toEqual(expected);

    vi.stubEnv('NEXTSTIAN_SEARCH_ENGINE', 'memory');
    expect(await trails()).toEqual(expected);
    vi.unstubAllEnvs();

    const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, 'airport'));
    await updatePageAccess(db, owner, space, 'owner', row, { accessMode: 'restricted', grants: [] });
    for (const engine of ['index', 'memory']) {
      if (engine === 'memory') vi.stubEnv('NEXTSTIAN_SEARCH_ENGINE', 'memory');
      const hits = await searchReadableSpaces(member, '跑道调度');
      expect(pagesOf(hits)).toEqual(['/docs/main/free']);
      expect(JSON.stringify(hits)).not.toContain('AI 机场');
    }
  });

  it('respects the limit and pages the results in rank order', async () => {
    for (let index = 0; index < 5; index += 1) await insertDoc(`page${index}`, `分页 ${index}`, '分页内容');
    expect(await searchReadableSpaces(ANONYMOUS_PRINCIPAL, '分页', undefined, { limit: 3 })).toHaveLength(3);
  });

  it('does not let query words reach the content type markers', async () => {
    await insertDoc('plain', '普通页面', '正文');
    await insertDoc('word', 'Kind words', 'A kind reminder.');
    expect(await urls('kind')).toEqual(['/docs/main/word']);
  });

  it('needs every part of an identifier, but any of several CJK words', async () => {
    await insertDoc('exact', '甲', 'PRIVATE_LAUNCH_TOKEN');
    await insertDoc('partial', '乙', 'PUBLIC_TOKEN 归档');
    expect(await urls('PRIVATE_LAUNCH_TOKEN')).toEqual(['/docs/main/exact']);
    expect((await urls('PRIVATE_LAUNCH_TOKEN 归档')).sort()).toEqual(['/docs/main/exact', '/docs/main/partial']);
  });

  it('rejects dates PostgreSQL cannot hold', () => {
    for (const value of ['0000-01-01', '9999-12-31T23:00:00-05:00', 'yesterday']) {
      expect(() => parseSearchFilters(new URLSearchParams({ updatedAfter: value }))).toThrow('ISO 8601');
    }
    expect(parseSearchFilters(new URLSearchParams({ updatedAfter: '2026-01-01' })).updatedAfter).toBeInstanceOf(Date);
  });

  it('keeps serving indexed rows while a forced rebuild is unfinished', async () => {
    await insertDoc('forced', '重建中', '仍可检索的内容');
    await rebuildSearchIndex(db);
    await rebuildSearchIndex(db, { force: true, maxDocuments: 0 });
    expect((await getSearchIndexHealth(db)).indexed).toBe(0);
    expect(await urls('仍可检索')).toEqual(['/docs/main/forced']);
  });

  it('adds vector candidates only behind the flag, and falls back when the provider fails', async () => {
    await insertDoc('native', '原生', '语义测试关键词');
    await insertDoc('near', '近义', '完全不同的表述');
    await insertDoc('hidden', '隐藏', '也很接近', { accessMode: 'restricted' });
    const search = vi.fn(async () => ['hidden', 'near', 'unknown']);
    registerVectorProvider({ name: 'fake', search });

    expect(await urls('语义测试关键词')).toEqual(['/docs/main/native']);
    expect(search).not.toHaveBeenCalled();
    expect(getRetrievalStatus()).toMatchObject({ mode: 'native', vector: { fallback: 'disabled' } });

    vi.stubEnv('NEXTSTIAN_SEARCH_VECTOR', 'pgvector');
    expect((await urls('语义测试关键词')).sort()).toEqual(['/docs/main/native', '/docs/main/near']);
    expect(getRetrievalStatus().mode).toBe('hybrid');

    search.mockRejectedValue(new Error('provider down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await urls('语义测试关键词')).toEqual(['/docs/main/native']);
    expect(getRetrievalStatus()).toMatchObject({ mode: 'native', vector: { fallback: 'provider_error' } });
    registerVectorProvider(undefined);
  });

  it('follows edits and deletions without a rebuild', async () => {
    await insertDoc('live', '草稿', '旧的暗号');
    expect(await urls('旧的暗号')).toEqual(['/docs/main/live']);

    await db
      .update(schema.documents)
      .set({ content: '新的口令', contentHash: 'live-2', updatedAt: new Date() })
      .where(eq(schema.documents.id, 'live'));
    expect(await urls('旧的暗号')).toEqual([]);
    expect(await urls('新的口令')).toEqual(['/docs/main/live']);

    await db.update(schema.documents).set({ deletedAt: new Date() }).where(eq(schema.documents.id, 'live'));
    expect(await urls('新的口令')).toEqual([]);
  });

  it('answers from memory while a large backlog is indexed in the background', async () => {
    for (let index = 0; index <= INLINE_SYNC_LIMIT; index += 1) await insertDoc(`bulk${index}`, `批量 ${index}`, '批量导入内容');
    expect(await urls('批量导入')).toHaveLength(INLINE_SYNC_LIMIT + 1);
    await waitForSearchRebuild();
    expect(await getSearchIndexHealth(db)).toMatchObject({ status: 'ready', total: INLINE_SYNC_LIMIT + 1 });
  });

  it('resumes an interrupted rebuild, including a forced one', async () => {
    for (let index = 0; index < 30; index += 1) await insertDoc(`r${index}`, `重建 ${index}`, '内容');
    expect(await rebuildSearchIndex(db, { maxDocuments: 12 })).toEqual({ indexed: 12, failed: 0 });
    expect(await getSearchIndexHealth(db)).toMatchObject({ status: 'incomplete', indexed: 12, total: 30 });
    expect(await rebuildSearchIndex(db)).toEqual({ indexed: 18, failed: 0 });

    expect(await rebuildSearchIndex(db, { force: true, maxDocuments: 25 })).toEqual({ indexed: 25, failed: 0 });
    expect((await getSearchIndexHealth(db)).spaces[0]).toMatchObject({ outdated: 5, missing: 0 });
    expect(await rebuildSearchIndex(db)).toEqual({ indexed: 5, failed: 0 });
  });
});

describe('indexed search permissions', () => {
  beforeEach(async () => {
    await insertDoc('open', '公开页', '共同关键词');
    await insertDoc('locked', '受限页', '共同关键词', { accessMode: 'restricted' });
    await insertDoc('child', '子页', '共同关键词', { parentId: 'locked', path: 'locked/child.mdx' });
    await db.insert(schema.spaces).values({ id: 'space_vault', slug: 'vault', name: 'Vault', visibility: 'private', seededAt: new Date() });
    await insertDoc('vault', '保险库', '共同关键词', { spaceId: 'space_vault' });
  });

  it('hides restricted pages, their children and private spaces, even once indexed', async () => {
    expect((await urls('共同关键词', owner)).sort()).toEqual(
      ['/docs/main/locked', '/docs/main/locked/child', '/docs/main/open', '/docs/vault/vault'],
    );
    expect(await indexRows()).toHaveLength(4);
    expect(await urls('共同关键词')).toEqual(['/docs/main/open']);
    expect(await urls('共同关键词', member)).toEqual(['/docs/main/open']);
    await expect(searchReadableSpaces(member, '共同关键词', 'vault')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('does not lose visible pages when hidden ones outrank them under a limit', async () => {
    await insertDoc('loud', '共同关键词', '共同关键词', { accessMode: 'restricted' });
    const hits = await searchReadableSpaces(ANONYMOUS_PRINCIPAL, '共同关键词', undefined, { limit: 1 });
    expect(pagesOf(hits)).toEqual(['/docs/main/open']);
  });

  it('applies API key path prefixes, in the web and MCP search', async () => {
    await insertDoc('scoped', '范围内', '共同关键词', { path: 'team/scoped.mdx' });
    const key = createApiKeyPrincipal({
      keyId: 'key_search',
      keyName: 'bot',
      userId: owner.userId,
      userRole: 'owner',
      scopes: ['read'],
      spaceIds: [DEFAULT_SPACE_ID],
      pathPrefixes: [`space:${DEFAULT_SPACE_ID}:team`],
      writeMode: 'direct',
    });
    expect(await urls('共同关键词', key)).toEqual(['/docs/main/team/scoped']);

    const server = createDocsMcpServer(key);
    const client = new Client({ name: 'search-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({ name: 'search_docs', arguments: { query: '关键词' } });
    await client.close();
    await server.close();
    const [{ text }] = result.content as Array<{ text: string }>;
    const { hits } = JSON.parse(text) as { hits: Array<{ path: string; space: string }> };
    expect([...new Set(hits.map((hit) => `${hit.space}/${hit.path}`))]).toEqual(['main/team/scoped.mdx']);
  });
});

describe('search index status route', () => {
  const request = (method: string) =>
    new Request('http://127.0.0.1:3000/api/search/status', {
      method,
      headers: { origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000' },
    });

  it('requires an administrator', async () => {
    expect((await statusGet(request('GET'))).status).toBe(401);
    expect((await statusPost(request('POST'))).status).toBe(401);
  });

  it('shows the settings panel to site administrators only', () => {
    const render = (siteRole: 'owner' | 'admin' | 'member') =>
      renderToStaticMarkup(createElement(SearchIndexPanel, { siteRole }));
    expect(render('member')).toBe('');
    expect(render('admin')).toContain('重建索引');
    expect(render('owner')).toContain('搜索索引');
  });

  it('reports health and starts a rebuild', async () => {
    await insertDoc('one', '状态', '内容');
    vi.spyOn(principalMod, 'requireAdmin').mockResolvedValue(owner);
    expect(await (await statusGet(request('GET'))).json()).toMatchObject({ status: 'incomplete', indexed: 0, total: 1 });
    expect((await statusPost(request('POST'))).status).toBe(202);
    await waitForSearchRebuild();
    expect(await (await statusGet(request('GET'))).json()).toMatchObject({ status: 'ready', indexed: 1 });
  });
});

describe('search permission filtering after a page ACL change', () => {
  it.each([
    ['SecretQuartz', 'index'],
    ['绝密配方', 'index'],
    ['绝密配方', 'memory'],
  ])('drops a newly restricted page from "%s" results (%s engine)', async (query, engine) => {
    vi.stubEnv('NEXTSTIAN_SEARCH_ENGINE', engine);
    await insertDoc('secret', '内部资料', 'SecretQuartz 绝密配方');
    expect(await urls(query)).toEqual(['/docs/main/secret']);

    const [space] = await db.select().from(schema.spaces).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
    await updatePageAccess(
      db,
      owner,
      space,
      'owner',
      { id: 'secret', spaceId: space.id, accessMode: 'inherit', path: 'secret.mdx' },
      { accessMode: 'restricted', grants: [] },
    );

    expect(await urls(query)).toEqual([]);
  });
});
