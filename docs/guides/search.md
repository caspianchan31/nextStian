# 搜索与知识检索

Web 的 `⌘K` 搜索（含“复制给 AI 的提示词”）、`GET /api/search` 和 MCP `search_docs` 用同一套检索。默认走 PostgreSQL 里的中日韩 bigram 索引，PGlite 行为一致。不需要扩展、外部服务或 API Key，页面内容和查询词不离开本机。`⌘K` 默认只搜当前空间，所有空间要在“搜索范围”里自己选。

## 权限

每条返回或计入分面的结果，都和阅读页面走同一套判定：空间角色、API Key 路径前缀、页面及其祖先的限制。权限不跨请求缓存。读取量跟着命中页面和它们的祖先走，不随空间总页数增长。

## 查询参数

`GET /api/search`

| 参数 | 说明 |
|---|---|
| `query` | 查询词 |
| `space` | 只搜一个空间（slug） |
| `ancestor` | 页面 ID，只返回该页及其子页面 |
| `author` | 最后修改者的 ID。匿名请求返回 403 |
| `updatedAfter`、`updatedBefore` | ISO 8601 日期或时间 |
| `contentType` | `openapi`、`mermaid`、`math`、`code`、`text`，逗号分隔表示任一 |
| `limit` | 返回条数，最多 50 |
| `page`、`pageSize` | 分页。带任一个时返回对象而不是数组，`pageSize` 最多 50 |
| `facets=1` | 分页响应里附带分面计数 |
| `tag`、`locale` | 带 `tag` 时改用内存引擎 |

不同参数之间是“且”的关系。`contentType` 按页面 Markdown 判断，`text` 表示其余几类都没有。

分面有 `space`、`ancestor`、`author`、`updated`（7、30、365 天，累计）和 `contentType`。计数单位是页面，在筛选之后统计。匿名请求没有 `author`。命中超过 2000 页时只统计排名前 2000 页，`complete` 为 `false`。

## 匹配和排序

中日韩文本按 bigram 匹配，部分命中也会列出。英文和其他单词按前缀匹配，一个词里的各部分要全部出现（例如 `FOO_TOKEN` 不会匹配只提到 `token` 的页面）。没有拼写容错。

排序先看标题是否包含完整查询、是否命中全部词，再看正文短语和相关度。排名前 200 的页面再按路径调整：标题、路径和上级页面标题合起来覆盖整个查询的优先，用来区分重名页面。

每条结果带 `highlights`，是 `content` 里命中部分的 UTF-16 偏移。从 Web 搜索框打开结果时，链接带 `?highlight=`，页面用 fumadocs 的 `useHighlightQuery`（CSS Custom Highlight API）标出查询词。不支持该 API 的浏览器只是不高亮。

## 引用链接

每条结果带 `pageId`、`version` 和 `citationUrl`（`/cite/<pageId>/<version>`，段落结果带锚点）。页面改名或移动后链接仍然有效。

- 版本是当前版本：跳到页面现在的地址。
- 页面已更新：提示引用过期并给出当前页面链接。能读页面历史的登录用户还能看到当时的内容，匿名访问只看到提示。
- 页面不存在、已删除或无权读取：统一返回未找到。

## 索引维护

改过的页面在下次搜索时更新。升级、首次启动或批量导入后积压超过 20 页时，索引在后台构建，期间由内存引擎（zbsearch）回答。索引行和页面内容对不上时，该行不参与匹配，所以搜不到过期内容。

- `npm run search:reindex`：分批构建，中断后重跑即可续建。加 `-- --force` 全量重做。PGlite 模式需先停服务。
- `GET /api/search/status`：管理员查看索引健康状态和检索模式。`POST` 触发后台重建。
- 站点 `owner` 和 `admin` 在任一空间的设置页能看到“搜索索引”面板：状态、已索引/总数、未索引和过期数量。“重建索引”按钮调用 `POST /api/search/status?force=1`。
- `NEXTSTIAN_SEARCH_ENGINE=memory`：关闭数据库索引。

`docker-compose.yml` 没有透传 `NEXTSTIAN_SEARCH_ENGINE` 和 `NEXTSTIAN_SEARCH_VECTOR`，用它部署时要先加进应用服务的 `environment`。

## 向量检索（可选）

默认只用 PostgreSQL 原生全文检索。仓库不带向量实现，不安装 `pgvector`，不换数据库镜像，也不加迁移。

`lib/search/retrieval.ts` 提供接入点：设置 `NEXTSTIAN_SEARCH_VECTOR=pgvector`，并在服务端启动代码里调用 `registerVectorProvider`。向量表、扩展和嵌入生成都由接入方负责。

```ts
registerVectorProvider({
  name: 'pgvector',
  async search({ query, spaceIds, limit }) {
    return findNearestPageIds(query, spaceIds, limit);
  },
});
```

提供方只返回页面 ID。这些 ID 要经过和原生结果相同的空间、路径、页面权限、筛选和索引新鲜度检查，再用倒数排名融合（RRF）合并。如果嵌入要发到外部服务，必须由部署者明确选择。

以下情况回退到原生检索，`/api/search/status` 的 `retrieval.vector.fallback` 给出原因：

| 值 | 含义 |
|---|---|
| `disabled` | 没有设置开关 |
| `no_provider` | 开了开关但没有注册提供方 |
| `provider_error` | 提供方上次调用抛错 |

## 评测基线

`npx vitest run tests/search-eval.test.ts --maxWorkers=1` 在 34 页固定语料上评测两个引擎，输出一行 `SEARCH_EVAL`。索引引擎低于阈值、出现受限内容或匹配到过期内容时测试失败。

本地 PGlite 结果：

| 类别 | 查询数 | 索引引擎 hit@1 / recall@5 / MRR | 内存引擎 hit@1 / recall@5 / MRR |
|---|---|---|---|
| 中文 | 7 | 1.0 / 1.0 / 1.0 | 1.0 / 1.0 / 1.0 |
| 英文 | 7 | 1.0 / 1.0 / 1.0 | 1.0 / 1.0 / 1.0 |
| 中英混合 | 6 | 1.0 / 1.0 / 1.0 | 1.0 / 1.0 / 1.0 |
| 重名标题 | 4 | 1.0 / 1.0 / 1.0 | 0.25 / 1.0 / 0.583 |
| 受限祖先 | 3 | 1.0 / 1.0 / 1.0 | 1.0 / 1.0 / 1.0 |
| 过期版本 | 2 | 1.0 / 1.0 / 1.0 | 1.0 / 1.0 / 1.0 |

两个引擎的受限内容泄露数都是 0，索引引擎的过期内容匹配数是 0。语料是手写的小样本，只用来发现回归，不代表真实知识库上的质量。

延迟和内存由 `.github/workflows/search-bench.yml` 在 CI 上测（300、1000、3000 页，PGlite 和 PostgreSQL），并和 v1.2.0 对比。
