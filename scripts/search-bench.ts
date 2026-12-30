/**
 * Search latency, memory and recall on a generated Chinese corpus.
 *
 * Calls only APIs that the previous release also has (it ignores the facet option), so CI can
 * run the same file against it and the head commit. Set DATABASE_URL to measure PostgreSQL,
 * leave it empty for in-memory PGlite. Run with `tsx --expose-gc`.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { eq, sql } from 'drizzle-orm';
import { ANONYMOUS_PRINCIPAL } from '../lib/auth/types';
import { closeDb, ensureDbReady, getDbDriver, schema } from '../lib/db';
import { buildSource, searchReadableSpaces, searchReadableSpacesPaged } from '../lib/docs/source';

const SIZE = Number(process.env.SIZE ?? 300);
const LABEL = process.env.LABEL ?? 'local';
const SPACES = ['bench-a', 'bench-b', 'bench-c'];

let seed = 20261230;
const random = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)];

const WORDS = (
  '我们 可以 系统 用户 页面 文档 内容 设置 管理 支持 需要 通过 进行 使用 功能 数据 配置 版本 团队 空间 ' +
  '项目 服务 接口 部署 测试 发布 记录 查看 编辑 删除 创建 更新 导入 导出 备份 恢复 安全 审计 通知 评论 ' +
  '模板 目录 链接 附件 图片 公式 流程 审批 提案 冲突 合并 回滚 监控 指标 日志 缓存 队列 任务 重试 超时'
).split(' ');
const COMMON_HAN = [...'的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面方后多定行学法所民得经'];

const sentence = () => {
  let text = '';
  const length = 6 + Math.floor(random() * 10);
  for (let index = 0; index < length; index += 1) {
    text += random() < 0.65 ? pick(WORDS) : pick(COMMON_HAN) + String.fromCodePoint(0x4e00 + Math.floor(random() * 3000));
  }
  return `${text}。`;
};
const paragraph = () => Array.from({ length: 3 + Math.floor(random() * 4) }, sentence).join('');

interface Planted {
  query: string;
  kind: string;
  every: number;
  place: 'body' | 'title' | 'heading' | 'code';
  text: string;
}

const PLANTED: Planted[] = [
  { query: '量子纠缠', kind: '4 字短语', every: 50, place: 'body', text: '量子纠缠' },
  { query: '鲲鹏', kind: '2 字词', every: 37, place: 'body', text: '鲲鹏' },
  { query: '饕', kind: '单字', every: 41, place: 'body', text: '老饕聚会' },
  { query: '子纠', kind: '跨分词子串', every: 50, place: 'body', text: '' },
  { query: '星图归档策略', kind: '标题短语', every: 97, place: 'title', text: '星图归档策略' },
  { query: '灰度放量', kind: '小节标题', every: 61, place: 'heading', text: '灰度放量' },
  { query: '幂等键校验', kind: '代码块内中文', every: 71, place: 'code', text: '幂等键校验' },
  { query: '向量召回 PostgreSQL', kind: '中英混合', every: 43, place: 'body', text: '向量召回使用 PostgreSQL 完成' },
  { query: 'idempot', kind: '英文前缀', every: 53, place: 'body', text: ' idempotency ' },
  { query: '唯一页面暗号', kind: '单页命中', every: 100000, place: 'body', text: '唯一页面暗号' },
];

interface Generated {
  title: string;
  content: string;
}

function generate(index: number): Generated {
  const planted = PLANTED.filter((item) => item.text && index % item.every === 7 % item.every);
  const title = [`${pick(WORDS)}${pick(WORDS)}${index}`, ...planted.filter((p) => p.place === 'title').map((p) => p.text)].join(' ');
  const parts: string[] = [];
  for (let section = 0; section < 4; section += 1) {
    parts.push(`## ${pick(WORDS)}${pick(WORDS)}`, paragraph(), paragraph());
  }
  for (const item of planted) {
    if (item.place === 'body') parts.push(`${sentence()}${item.text}${sentence()}`);
    if (item.place === 'heading') parts.push(`## ${item.text}`, sentence());
    if (item.place === 'code') parts.push('```ts', `// ${item.text}`, 'export const retry = 3;', '```');
  }
  return { title, content: `---\ntitle: ${title}\n---\n\n${parts.join('\n\n')}\n` };
}

async function seedCorpus() {
  const db = await ensureDbReady();
  const corpus: Array<Generated & { space: string; path: string }> = [];
  for (const slug of SPACES) {
    await db.insert(schema.spaces).values({ id: `space_${slug}`, slug, name: slug, visibility: 'public', seededAt: new Date() });
  }
  for (let start = 0; start < SIZE; start += 100) {
    const rows = [];
    for (let index = start; index < Math.min(SIZE, start + 100); index += 1) {
      const space = SPACES[index % SPACES.length];
      const page = { ...generate(index), space, path: `p${index}.mdx` };
      corpus.push(page);
      rows.push({
        id: randomUUID(),
        spaceId: `space_${space}`,
        path: page.path,
        title: page.title,
        content: page.content,
        frontmatter: { title: page.title },
        contentHash: createHash('sha256').update(page.content).digest('hex'),
        accessMode: index % 29 === 3 ? ('restricted' as const) : ('inherit' as const),
      });
    }
    await db.insert(schema.documents).values(rows);
  }
  return corpus.filter((_, index) => index % 29 !== 3);
}

const pageUrls = (hits: Array<{ type: string; url: string }>) =>
  hits.filter((hit) => hit.type === 'page' && /^\/docs\/bench-/.test(hit.url)).map((hit) => hit.url);

const percentile = (values: number[], ratio: number) =>
  [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * ratio))];

async function timed<T>(task: () => Promise<T>): Promise<[T, number]> {
  const started = performance.now();
  const result = await task();
  return [result, Math.round(performance.now() - started)];
}

function memory() {
  globalThis.gc?.();
  const usage = process.memoryUsage();
  return {
    heapMb: Math.round(usage.heapUsed / 1048576),
    rssMb: Math.round(usage.rss / 1048576),
    peakRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
  };
}

async function main() {
  const corpus = await seedCorpus();
  const db = await ensureDbReady();
  const seeded = memory();

  const report: Record<string, unknown> = { label: LABEL, driver: getDbDriver(), pages: SIZE, seeded };

  const indexerPath = path.join(process.cwd(), 'lib', 'search', 'indexer.ts');
  if (existsSync(indexerPath)) {
    const indexer = await import(pathToFileURL(indexerPath).href);
    const [, rebuildMs] = await timed(() => indexer.rebuildSearchIndex(db));
    const size = await db.execute(sql`SELECT pg_total_relation_size('document_search_index') AS bytes`);
    report.rebuildMs = rebuildMs;
    report.indexMb = Math.round((Number((size as unknown as { rows: Array<{ bytes: string }> }).rows[0].bytes) / 1048576) * 10) / 10;
  }

  const search = (query: string, limit: number) =>
    searchReadableSpaces(ANONYMOUS_PRINCIPAL, query, undefined, { limit });

  const [, coldMs] = await timed(() => search('量子纠缠', 21));
  report.coldMs = coldMs;

  const warm: number[] = [];
  const byQuery: Record<string, number[]> = {};
  for (let round = 0; round < 3; round += 1) {
    for (const item of PLANTED) {
      const [, elapsed] = await timed(() => search(item.query, 21));
      warm.push(elapsed);
      (byQuery[item.query] ??= []).push(elapsed);
    }
  }
  report.warmP50Ms = percentile(warm, 0.5);
  report.warmP95Ms = percentile(warm, 0.95);
  report.warmByQueryMs = Object.fromEntries(
    Object.entries(byQuery).map(([query, values]) => [query, percentile(values, 0.5)]),
  );

  const english: number[] = [];
  const faceted: number[] = [];
  const facetOptions = { facets: true } as Parameters<typeof searchReadableSpacesPaged>[3];
  for (let round = 0; round < 5; round += 1) {
    english.push((await timed(() => search('export const retry', 21)))[1]);
    faceted.push(
      (await timed(() => searchReadableSpacesPaged(ANONYMOUS_PRINCIPAL, '量子纠缠', undefined, facetOptions)))[1],
    );
  }
  report.englishWarmP50Ms = percentile(english, 0.5);
  report.pagedWithFacetsP50Ms = percentile(faceted, 0.5);

  const [, sourceMs] = await timed(async () => {
    for (const slug of SPACES) await buildSource(ANONYMOUS_PRINCIPAL, slug);
  });
  report.buildSourceWithContentMs = sourceMs;
  if (existsSync(indexerPath)) {
    const indexer = await import(pathToFileURL(indexerPath).href);
    const [, staleMs] = await timed(() => indexer.ensureSearchIndex(db, SPACES.map((slug) => `space_${slug}`)));
    report.staleCheckMs = staleMs;
  }

  const [broad, broadMs] = await timed(() => search('我们可以管理页面', 21));
  report.broadQueryMs = broadMs;
  report.broadQueryHits = broad.length;

  const broadWarm: number[] = [];
  const broadFaceted: number[] = [];
  for (let round = 0; round < 5; round += 1) {
    broadWarm.push((await timed(() => search('我们可以管理页面', 21)))[1]);
    broadFaceted.push(
      (await timed(() => searchReadableSpacesPaged(ANONYMOUS_PRINCIPAL, '我们可以管理页面', undefined, facetOptions)))[1],
    );
  }
  report.broadWarmP50Ms = percentile(broadWarm, 0.5);
  report.broadWithFacetsP50Ms = percentile(broadFaceted, 0.5);

  await db
    .update(schema.documents)
    .set({ content: `${corpus[0].content}\n写入后立即搜索的标记。\n`, contentHash: 'after-write', version: 2 })
    .where(eq(schema.documents.path, corpus[0].path));
  await db
    .update(schema.spaces)
    .set({ version: sql`${schema.spaces.version} + 1` })
    .where(eq(schema.spaces.slug, corpus[0].space));
  const [, afterWriteMs] = await timed(() => search('写入后立即搜索', 21));
  report.afterWriteMs = afterWriteMs;
  report.afterSearch = memory();

  const recall = [];
  for (const item of PLANTED) {
    const terms = item.query.toLowerCase().split(/\s+/);
    const truth = new Set(
      corpus
        .filter((page) => terms.every((term) => `${page.title}\n${page.content}`.toLowerCase().includes(term)))
        .map((page) => `/docs/${page.space}/${page.path.replace(/\.mdx$/, '')}`),
    );
    const found = pageUrls(await search(item.query, 5000));
    const top = found.slice(0, 10);
    recall.push({
      kind: item.kind,
      query: item.query,
      expected: truth.size,
      recall: truth.size ? Number((found.filter((url) => truth.has(url)).length / truth.size).toFixed(3)) : null,
      precisionAt10: top.length ? Number((top.filter((url) => truth.has(url)).length / top.length).toFixed(3)) : null,
      returnedPages: found.length,
      leakedRestricted: found.filter((url) => {
        const index = Number(url.split('/p').pop());
        return index % 29 === 3;
      }).length,
    });
  }
  report.recall = recall;
  report.final = memory();

  console.log(`SEARCH_BENCH ${JSON.stringify(report)}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `\n\`\`\`json\n${JSON.stringify(report, null, 2)}\n\`\`\`\n`);
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
