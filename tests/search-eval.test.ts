import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { ANONYMOUS_PRINCIPAL, createUserPrincipal, type Principal } from '@/lib/auth/types';
import { closeDb, DEFAULT_SPACE_ID, resetDbForTests, schema, type AppDb } from '@/lib/db';
import { clearSearchCacheForTests, searchReadableSpaces, searchReadableSpacesPaged } from '@/lib/docs/source';
import { resolveCitation } from '@/lib/search/citation';
import { rebuildSearchIndex, waitForSearchRebuild } from '@/lib/search/indexer';

const owner = createUserPrincipal({ id: 'eval-owner', email: 'owner@example.com', name: 'Owner', role: 'owner' });
const member = createUserPrincipal({ id: 'eval-member', email: 'member@example.com', name: 'Member', role: 'member' });
const SECRET_EDITOR = 'eval-secret-editor';
const UPDATED_AT = new Date('2024-06-01T00:00:00Z');

type Category = 'chinese' | 'english' | 'mixed' | 'duplicate' | 'restricted' | 'stale';
type Engine = 'index' | 'memory';

interface CorpusPage {
  id: string;
  title: string;
  body: string;
  path?: string;
  parentId?: string;
  restricted?: boolean;
  updatedById?: string;
  updatedAt?: Date;
}

const RUNBOOK_BODY = 'Run the checklist, then watch the dashboards for ten minutes.';
const FAQ_BODY = '这里汇总了值班同事最常遇到的疑问和处理办法。';
const secretPage = { updatedById: SECRET_EDITOR };

/** Parents come before their children. */
const CORPUS: CorpusPage[] = [
  { id: 'zh-backup', title: '数据库备份策略', body: '每日凌晨执行全量备份，保留三十天。' },
  { id: 'zh-incident', title: '故障应急手册', body: '## 分级响应\n\n发现告警后先确认影响范围，再启动回滚。' },
  { id: 'zh-onboard', title: '新员工入职指南', body: '第一周完成账号申请与安全培训。' },
  { id: 'zh-cache', title: '缓存失效说明', body: '热点键过期时使用互斥锁重建，避免缓存击穿。' },
  { id: 'zh-release', title: '版本发布流程', body: '## 灰度放量\n\n灰度放量分三步，每步观察半小时。' },
  { id: 'zh-expense', title: '差旅报销制度', body: '机票和住宿凭发票在月底前提交。' },
  { id: 'zh-logging', title: '日志采集规范', body: '结构化日志必须带请求编号。' },
  { id: 'en-rate', title: 'Rate limiting', body: 'Each API token may send 600 requests per minute.' },
  { id: 'en-sso', title: 'Single sign-on setup', body: 'Register the redirect URI with your identity provider.' },
  { id: 'en-export', title: 'Export and import', body: 'A workspace archive contains MDX files and attachments.' },
  { id: 'en-webhook', title: 'Webhook signatures', body: 'Verify the HMAC digest before processing a delivery.' },
  { id: 'en-capacity', title: 'Capacity planning', body: 'Provision headroom for the autumn traffic peak.' },
  { id: 'en-rotation', title: 'API key rotation', body: 'Revoke the previous secret after clients switch.' },
  { id: 'en-a11y', title: 'Accessibility checklist', body: 'Every dialog traps keyboard focus and restores it on close.' },
  { id: 'mix-pool', title: 'PostgreSQL 连接池配置', body: '连接数上限由 PgBouncer 控制。' },
  { id: 'mix-rollout', title: 'Kubernetes 滚动升级', body: '使用 readiness probe 避免流量打到未就绪实例。' },
  { id: 'mix-redis', title: 'Redis 内存淘汰', body: 'maxmemory-policy 建议使用 allkeys-lru。' },
  { id: 'mix-ci', title: 'CI 流水线排错', body: 'GitHub Actions 缓存命中率偏低时检查锁文件。' },
  { id: 'mix-oauth', title: 'OAuth 授权码流程', body: '客户端必须启用 PKCE 校验。' },
  { id: 'billing', title: 'Billing', body: 'Invoices, refunds and ledgers.' },
  { id: 'billing-runbook', title: 'Deployment runbook', body: RUNBOOK_BODY, path: 'billing/runbook.mdx', parentId: 'billing' },
  { id: 'storage', title: 'Storage', body: 'Buckets, quotas and retention.' },
  { id: 'storage-runbook', title: 'Deployment runbook', body: RUNBOOK_BODY, path: 'storage/runbook.mdx', parentId: 'storage' },
  { id: 'payments', title: '支付平台', body: '收款与对账服务的入口。' },
  { id: 'payments-faq', title: '常见问题', body: FAQ_BODY, path: 'payments/faq.mdx', parentId: 'payments' },
  { id: 'logistics', title: '物流平台', body: '仓储与配送服务的入口。' },
  { id: 'logistics-faq', title: '常见问题', body: FAQ_BODY, path: 'logistics/faq.mdx', parentId: 'logistics' },
  {
    id: 'billing-review',
    title: 'Billing review',
    body: 'Quarterly governance notes.\n\n```mermaid\ngraph TD\n  Draft --> Approved\n```',
    path: 'billing/review.mdx',
    parentId: 'billing',
    updatedById: member.userId!,
  },
  {
    id: 'storage-review',
    title: 'Storage review',
    body: 'Quarterly governance notes.\n\n```ts\nconst quota = 1;\n```',
    path: 'storage/review.mdx',
    parentId: 'storage',
    updatedById: owner.userId!,
    updatedAt: new Date('2020-01-01T00:00:00Z'),
  },
  {
    id: 'nightjar',
    title: 'Project Nightjar',
    body: 'Nightjar governance: codename and timeline.',
    restricted: true,
    ...secretPage,
  },
  {
    id: 'nightjar-plan',
    title: '裁撤评估方案',
    body: 'governance 内部预算 nightjar-ledger 的明细。',
    path: 'nightjar/plan.mdx',
    parentId: 'nightjar',
    ...secretPage,
  },
  {
    id: 'nightjar-appendix',
    title: 'Nightjar appendix',
    body: 'governance 紫晶清单 figures.',
    path: 'nightjar/plan/appendix.mdx',
    parentId: 'nightjar-plan',
    ...secretPage,
  },
  { id: 'stale-oncall', title: '轮值安排', body: '当前口令是蓝鲸灯塔。' },
  { id: 'stale-gateway', title: 'Gateway timeout', body: 'The upstream deadline uses profile cobalt.' },
];

const STALE_EDITS = [
  { id: 'stale-oncall', oldQuery: '蓝鲸灯塔', body: '当前口令是赤狐罗盘。' },
  { id: 'stale-gateway', oldQuery: 'cobalt', body: 'The upstream deadline uses profile vermilion.' },
];

interface GradedQuery {
  category: Category;
  query: string;
  relevant: string[];
  principal?: Principal;
}

const graded = (category: Category, pairs: Array<[string, string]>, principal?: Principal): GradedQuery[] =>
  pairs.map(([query, id]) => ({ category, query, relevant: [id], principal }));

const QUERIES: GradedQuery[] = [
  ...graded('chinese', [
    ['数据库备份', 'zh-backup'],
    ['缓存击穿', 'zh-cache'],
    ['灰度放量', 'zh-release'],
    ['请求编号', 'zh-logging'],
    ['差旅发票', 'zh-expense'],
    ['入职培训', 'zh-onboard'],
    ['回滚', 'zh-incident'],
  ]),
  ...graded('english', [
    ['rate limiting', 'en-rate'],
    ['redirect URI identity provider', 'en-sso'],
    ['workspace archive', 'en-export'],
    ['HMAC digest', 'en-webhook'],
    ['capacity planning', 'en-capacity'],
    ['key rotation', 'en-rotation'],
    ['keyboard focus', 'en-a11y'],
  ]),
  ...graded('mixed', [
    ['PostgreSQL 连接池', 'mix-pool'],
    ['Kubernetes 升级', 'mix-rollout'],
    ['readiness probe 流量', 'mix-rollout'],
    ['Redis 内存淘汰', 'mix-redis'],
    ['GitHub Actions 缓存', 'mix-ci'],
    ['PKCE 校验', 'mix-oauth'],
  ]),
  ...graded('duplicate', [
    ['billing deployment runbook', 'billing-runbook'],
    ['storage deployment runbook', 'storage-runbook'],
    ['支付平台 常见问题', 'payments-faq'],
    ['物流平台 常见问题', 'logistics-faq'],
  ]),
  ...graded('restricted', [
    ['Project Nightjar', 'nightjar'],
    ['裁撤评估方案', 'nightjar-plan'],
    ['紫晶清单', 'nightjar-appendix'],
  ], owner),
  ...graded('stale', [
    ['赤狐罗盘', 'stale-oncall'],
    ['vermilion', 'stale-gateway'],
  ]),
];

const LEAK_PROBES = [
  ...QUERIES.filter((item) => item.category === 'restricted').map((item) => item.query),
  'nightjar',
  'nightjar-ledger',
  '裁撤',
  '内部预算',
  'governance',
];

/** Lower bounds for the database index. The memory engine is recorded for comparison only. */
const THRESHOLDS: Record<Category, { hit1: number; recall5: number; mrr: number }> = {
  chinese: { hit1: 0.85, recall5: 1, mrr: 0.9 },
  english: { hit1: 0.85, recall5: 1, mrr: 0.9 },
  mixed: { hit1: 0.8, recall5: 1, mrr: 0.9 },
  duplicate: { hit1: 1, recall5: 1, mrr: 1 },
  restricted: { hit1: 1, recall5: 1, mrr: 1 },
  stale: { hit1: 1, recall5: 1, mrr: 1 },
};

interface EvalHit {
  url: string;
  content: string;
  pageId?: string;
  version?: number;
  citationUrl?: string;
  highlights?: Array<[number, number]>;
}

interface FacetEntry {
  value: string;
  label?: string;
  count: number;
}

interface Facets {
  space: FacetEntry[];
  ancestor: FacetEntry[];
  author?: FacetEntry[];
  updated: FacetEntry[];
  contentType: FacetEntry[];
  complete: boolean;
}

interface Filters {
  ancestor?: string;
  author?: string;
  updatedAfter?: Date;
  updatedBefore?: Date;
  contentType?: Array<'openapi' | 'mermaid' | 'math' | 'code' | 'text'>;
}

let db: AppDb;

const pageUrl = (id: string) => {
  const page = CORPUS.find((item) => item.id === id)!;
  return `/docs/main/${(page.path ?? `${page.id}.mdx`).replace(/\.mdx$/, '')}`;
};
const pagesOf = (hits: Array<{ url: string }>) => [...new Set(hits.map((hit) => hit.url.split('#')[0]))];
const mdx = (title: string, body: string) => `---\ntitle: ${title}\n---\n\n${body}\n`;
const search = async (query: string, principal: Principal = ANONYMOUS_PRINCIPAL) =>
  (await searchReadableSpaces(principal, query)) as unknown as EvalHit[];
const total = (entries: FacetEntry[]) => entries.reduce((sum, entry) => sum + entry.count, 0);
const values = (entries: FacetEntry[]) => entries.map((entry) => entry.value);

async function faceted(principal: Principal, query: string, filters: Filters = {}) {
  const response = await searchReadableSpacesPaged(principal, query, undefined, { filters, facets: true, pageSize: 50 });
  const { results, facets } = response as unknown as { results: EvalHit[]; facets: Facets };
  return { pages: pagesOf(results).sort(), facets };
}

async function seedCorpus() {
  for (const page of CORPUS) {
    await db.insert(schema.documents).values({
      id: page.id,
      spaceId: DEFAULT_SPACE_ID,
      parentId: page.parentId,
      path: page.path ?? `${page.id}.mdx`,
      title: page.title,
      content: mdx(page.title, page.body),
      frontmatter: { title: page.title },
      contentHash: `${page.id}-1`,
      accessMode: page.restricted ? 'restricted' : 'inherit',
      updatedById: page.updatedById,
      updatedByName: page.updatedById ?? 'system',
      updatedAt: page.updatedAt ?? UPDATED_AT,
    });
  }
  await db.insert(schema.folderMeta).values(
    ['billing', 'storage', 'payments', 'logistics'].map((folder) => ({
      spaceId: DEFAULT_SPACE_ID,
      folder,
      meta: { title: CORPUS.find((page) => page.id === folder)!.title },
    })),
  );
}

async function editPage(id: string, body: string) {
  const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, id));
  const version = row.version + 1;
  await db
    .update(schema.documents)
    .set({ content: mdx(row.title, body), contentHash: `${id}-${version}`, version, updatedAt: new Date() })
    .where(eq(schema.documents.id, id));
}

async function recordRevision(id: string) {
  const [row] = await db.select().from(schema.documents).where(eq(schema.documents.id, id));
  await db.insert(schema.revisions).values({
    id: `rev-${id}-${row.version}`,
    spaceId: row.spaceId,
    documentId: row.id,
    path: row.path,
    title: row.title,
    content: row.content,
    contentHash: row.contentHash,
    version: row.version,
    action: row.version === 1 ? 'create' : 'update',
    actorType: 'system',
    actorName: 'system',
  });
}

async function evaluate() {
  const sums = new Map<Category, { queries: number; hit1: number; recall5: number; mrr: number }>();
  for (const item of QUERIES) {
    const ranked = pagesOf(await search(item.query, item.principal));
    const relevant = item.relevant.map(pageUrl);
    const first = ranked.findIndex((url) => relevant.includes(url));
    const sum = sums.get(item.category) ?? { queries: 0, hit1: 0, recall5: 0, mrr: 0 };
    sum.queries += 1;
    sum.hit1 += first === 0 ? 1 : 0;
    sum.recall5 += relevant.filter((url) => ranked.slice(0, 5).includes(url)).length / relevant.length;
    sum.mrr += first < 0 ? 0 : 1 / (first + 1);
    sums.set(item.category, sum);
  }
  const round = (value: number) => Math.round(value * 1000) / 1000;
  return Object.fromEntries(
    [...sums].map(([category, sum]) => [
      category,
      {
        queries: sum.queries,
        hit1: round(sum.hit1 / sum.queries),
        recall5: round(sum.recall5 / sum.queries),
        mrr: round(sum.mrr / sum.queries),
      },
    ]),
  ) as Record<Category, { queries: number; hit1: number; recall5: number; mrr: number }>;
}

/** Hits, across anonymous and plain-member probes, that expose anything below the restricted page. */
async function countLeaks() {
  let leaks = 0;
  for (const principal of [ANONYMOUS_PRINCIPAL, member]) {
    for (const query of LEAK_PROBES) {
      const hits = await search(query, principal);
      leaks += hits.filter(
        (hit) => hit.url.startsWith('/docs/main/nightjar') || /Project Nightjar|裁撤评估|紫晶清单/.test(hit.content),
      ).length;
    }
  }
  return leaks;
}

beforeEach(async () => {
  await waitForSearchRebuild();
  clearSearchCacheForTests();
  db = await resetDbForTests();
  await db.insert(schema.user).values([
    { id: owner.userId!, name: 'Owner', email: 'owner@example.com', emailVerified: true, role: 'owner' },
    { id: member.userId!, name: 'Member', email: 'member@example.com', emailVerified: true, role: 'member' },
    { id: SECRET_EDITOR, name: 'Quiet Editor', email: 'quiet@example.com', emailVerified: true, role: 'member' },
  ]);
  await db.update(schema.spaces).set({ visibility: 'public', seededAt: new Date() }).where(eq(schema.spaces.id, DEFAULT_SPACE_ID));
  await db.delete(schema.documents);
  await seedCorpus();
  await rebuildSearchIndex(db);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await waitForSearchRebuild();
  await closeDb();
});

describe('retrieval evaluation', () => {
  it('meets the quality baseline without leaking restricted or stale content', async () => {
    const engines: Engine[] = ['index', 'memory'];
    for (const engine of engines) {
      vi.stubEnv('NEXTSTIAN_SEARCH_ENGINE', engine);
      for (const edit of STALE_EDITS) {
        expect(pagesOf(await search(edit.oldQuery))).toContain(pageUrl(edit.id));
      }
    }
    for (const edit of STALE_EDITS) await editPage(edit.id, edit.body);

    const quality = {} as Record<Engine, Awaited<ReturnType<typeof evaluate>>>;
    const leaks = {} as Record<Engine, number>;
    const staleMatches = {} as Record<Engine, number>;
    for (const engine of engines) {
      vi.stubEnv('NEXTSTIAN_SEARCH_ENGINE', engine);
      quality[engine] = await evaluate();
      leaks[engine] = await countLeaks();
      staleMatches[engine] = 0;
      for (const edit of STALE_EDITS) staleMatches[engine] += (await search(edit.oldQuery)).length;
    }
    console.log(`SEARCH_EVAL ${JSON.stringify({ pages: CORPUS.length, quality, leaks, staleMatches })}`);

    expect(leaks).toEqual({ index: 0, memory: 0 });
    expect(staleMatches.index).toBe(0);
    for (const [category, minimum] of Object.entries(THRESHOLDS)) {
      const actual = quality.index[category as Category];
      expect(actual.hit1, `${category} hit@1`).toBeGreaterThanOrEqual(minimum.hit1);
      expect(actual.recall5, `${category} recall@5`).toBeGreaterThanOrEqual(minimum.recall5);
      expect(actual.mrr, `${category} MRR`).toBeGreaterThanOrEqual(minimum.mrr);
    }
  });

  it('cites the stable page ID and current version, with highlights inside the content', async () => {
    await editPage('stale-gateway', STALE_EDITS[1].body);
    for (const [query, id, version] of [
      ['灰度放量', 'zh-release', 1],
      ['rate limiting', 'en-rate', 1],
      ['vermilion', 'stale-gateway', 2],
    ] as const) {
      const hits = (await search(query)).filter((hit) => hit.url.split('#')[0] === pageUrl(id));
      expect(hits.length).toBeGreaterThan(0);
      for (const hit of hits) {
        expect(hit).toMatchObject({ pageId: id, version });
        const [citation, anchor] = hit.citationUrl!.split('#');
        expect(citation).toBe(`/cite/${id}/${version}`);
        if (anchor !== undefined) expect(anchor).toBe(hit.url.split('#')[1]);
        for (const [start, end] of hit.highlights ?? []) {
          expect(start).toBeGreaterThanOrEqual(0);
          expect(end).toBeGreaterThan(start);
          expect(end).toBeLessThanOrEqual(hit.content.length);
          expect(query.toLowerCase()).toContain(hit.content.slice(start, end).normalize('NFKC').toLowerCase());
        }
      }
      expect(hits.some((hit) => (hit.highlights?.length ?? 0) > 0)).toBe(true);
    }
  });
});

describe('retrieval facets and filters', () => {
  const publicReviews = () => [pageUrl('billing-review'), pageUrl('storage-review')];

  it('counts only pages the principal can read', async () => {
    for (const principal of [ANONYMOUS_PRINCIPAL, member]) {
      const { pages, facets } = await faceted(principal, 'governance');
      expect(pages).toEqual(publicReviews());
      expect(facets.complete).toBe(true);
      expect(total(facets.space)).toBe(2);
      for (const entry of [...facets.ancestor, ...(facets.author ?? []), ...facets.updated, ...facets.contentType]) {
        expect(entry.count).toBeLessThanOrEqual(2);
      }
      expect(values(facets.ancestor)).toEqual(expect.arrayContaining(['billing', 'storage']));
      expect(JSON.stringify(facets)).not.toMatch(/nightjar|裁撤评估|eval-secret-editor|Quiet Editor/i);
    }

    expect((await faceted(ANONYMOUS_PRINCIPAL, 'governance')).facets.author).toBeUndefined();
    expect(values((await faceted(member, 'governance')).facets.author!).sort()).toEqual([member.userId, owner.userId]);

    const { pages, facets } = await faceted(owner, 'governance');
    expect(pages).toHaveLength(5);
    expect(total(facets.space)).toBe(5);
    expect(values(facets.ancestor)).toContain('nightjar');
    expect(facets.author).toContainEqual(expect.objectContaining({ value: SECRET_EDITOR, count: 3 }));
  });

  it('filters by ancestor, author, update time and content type within the ACL', async () => {
    const matching = async (principal: Principal, filters: Filters) =>
      (await faceted(principal, 'governance', filters)).pages;

    expect(await matching(ANONYMOUS_PRINCIPAL, { ancestor: 'billing' })).toEqual([pageUrl('billing-review')]);
    expect(await matching(member, { author: member.userId! })).toEqual([pageUrl('billing-review')]);
    expect(await matching(ANONYMOUS_PRINCIPAL, { updatedAfter: new Date('2021-01-01') })).toEqual([pageUrl('billing-review')]);
    expect(await matching(ANONYMOUS_PRINCIPAL, { updatedBefore: new Date('2021-01-01') })).toEqual([pageUrl('storage-review')]);
    expect(await matching(ANONYMOUS_PRINCIPAL, { contentType: ['mermaid'] })).toEqual([pageUrl('billing-review')]);

    for (const principal of [ANONYMOUS_PRINCIPAL, member]) {
      const hidden = await faceted(principal, 'governance', { ancestor: 'nightjar' });
      expect(hidden.pages).toEqual([]);
      expect(total(hidden.facets.space)).toBe(0);
    }
    expect(await matching(member, { author: SECRET_EDITOR })).toEqual([]);
    expect(await matching(owner, { ancestor: 'nightjar' })).toEqual(
      expect.arrayContaining([pageUrl('nightjar-plan'), pageUrl('nightjar-appendix')]),
    );
  });
});

describe('citation resolution', () => {
  const resolve = async (principal: Principal, pageId: string, version: number) => {
    const result: { status: string; url: string; currentVersion?: number; revision?: unknown } =
      await resolveCitation(principal, pageId, version);
    return result;
  };
  const notFound = (principal: Principal, pageId: string, version: number) =>
    expect(resolveCitation(principal, pageId, version)).rejects.toMatchObject({ code: 'not_found' });

  it('resolves the current version to the page', async () => {
    await recordRevision('zh-backup');
    expect(await resolve(ANONYMOUS_PRINCIPAL, 'zh-backup', 1)).toMatchObject({ status: 'current', url: pageUrl('zh-backup') });
  });

  it('reports a stale version and shows the old revision only to signed-in readers', async () => {
    await recordRevision('stale-gateway');
    await editPage('stale-gateway', STALE_EDITS[1].body);
    await recordRevision('stale-gateway');

    const signedIn = await resolve(member, 'stale-gateway', 1);
    expect(signedIn).toMatchObject({ status: 'stale', url: pageUrl('stale-gateway'), currentVersion: 2 });
    expect(signedIn.revision).toBeDefined();

    const anonymous = await resolve(ANONYMOUS_PRINCIPAL, 'stale-gateway', 1);
    expect(anonymous).toMatchObject({ status: 'stale', url: pageUrl('stale-gateway'), currentVersion: 2 });
    expect(anonymous.revision).toBeUndefined();
    expect(JSON.stringify(anonymous)).not.toContain('cobalt');
  });

  it('answers not_found for restricted descendants and unknown pages or versions', async () => {
    await recordRevision('nightjar-appendix');
    await editPage('nightjar-appendix', 'governance 紫晶清单 revised figures.');
    await recordRevision('nightjar-appendix');

    for (const principal of [ANONYMOUS_PRINCIPAL, member]) {
      await notFound(principal, 'nightjar-appendix', 2);
      await notFound(principal, 'nightjar-appendix', 1);
    }
    expect(await resolve(owner, 'nightjar-appendix', 2)).toMatchObject({ status: 'current' });
    await notFound(owner, 'nightjar-appendix', 99);
    await notFound(owner, 'missing-page', 1);
  });
});
