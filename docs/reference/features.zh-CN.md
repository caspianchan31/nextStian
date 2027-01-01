# 功能、架构与常见问题

[English](features.md) · 回到 [README](../../README.zh-CN.md)

2027-01-01 从 README 挪到这里，逐项写清每个功能。

## 为什么做 NextStian？

市面上不少宣称「支持 MCP」的开源文档/知识库系统，实际要么**只开放只读 RAG 检索**、要么**把完整 MCP 锁在付费企业版**、要么**绑定 60 分钟过期的浏览器 OAuth 会话**，导致无头 AI Agent 很难长期、稳定地参与文档沉淀。

NextStian 从第一天起就把 **AI Agent 当成一等共创者**，以单一事务型 PostgreSQL 后端保证并发一致性，同时保留 Markdown/MDX 导入导出能力与极佳的人类阅读体验：

| 对比维度 | NextStian | 传统只读文档站 / RAG 方案 | 浏览器 OAuth 协作型 Wiki |
| :--- | :--- | :--- | :--- |
| **存储与可迁移性** | **PostgreSQL + Drizzle ORM** 单一后端（本地内置零配置 **PGlite**），支持 CLI 与 Web ZIP 导入及 Markdown/MDX + `meta.json` 单向导出 | 静态构建产物（改文需重构建） | 数据库富文本黑盒 JSON，难以迁出 |
| **MCP 开放度** | **20 个完整读/写/批写/提案/媒体/目录/删除/回滚工具 + Resources & Prompts**（Streamable HTTP） | 仅只读检索或付费扩展 | 工具粒度粗或仅限读操作 |
| **账号与 Agent 鉴权** | **Better Auth**（邮箱密码 + 邀请制）+ **归属到人的静态 Scoped API Key**（`sk_doc_...`）与路径前缀白名单 | 多为公开免密只读 | 浏览器 OAuth 频繁过期 |
| **并发防覆盖机制** | **PostgreSQL 事务写入** + 章节级/目录级乐观锁（`expectedVersion`）+ 原子版本快照 | 不涉及 | 后写直接覆盖前写 |
| **AI 消费与检索** | 实时 `/llms.txt`、`/llms-full.txt`、`*.md`、`Accept: text/markdown`，以及零大模型纯本地多语言检索（PostgreSQL 全文索引） | 仅构建期静态生成 | 往往需要额外抓取转换 |
| **写入生效速度** | **下次请求实时生效**（页面、检索、`/llms.txt`、MCP 同步刷新） | 需要整站重新构建部署 | 实时 |
| **MDX 安全边界** | **白名单 AST 渲染器**，写进来的内容绝不执行任意 JS/JSX 代码 | 构建期可能执行任意 MDX 代码 | 富文本过滤 |
| **协议与自托管** | **AGPL-3.0**，无商业阉割、零大模型绑定，生产一条 `docker compose up -d` 启动 | 各异 | 常见 BSL / 企业版阉割 |

## 核心特性

- **PostgreSQL + Drizzle ORM 单一后端，开发零配置内置 PGlite**：文档正文、目录树（`folder_meta`）、版本历史、空间、用户、邀请与 API Key 统一由同一套 Drizzle Schema 与 SQL 迁移驱动。不配 `DATABASE_URL` 时，本地开发和试用自动启用内置 **PGlite**（`@electric-sql/pglite@0.6.4`，PostgreSQL 19.0），无需安装外部数据库；生产环境通过 **Docker Compose** 一键部署 PostgreSQL 19。
- **Markdown/MDX + `meta.json` 导入与单向导出**：空库首次启动自动从 `content/docs/` 导入初始文档（可通过 `NEXTSTIAN_SKIP_STARTER_SEED=1` 关闭），并支持通过 CLI（`npm run docs:import`、`npm run docs:export`）与 Web ZIP（`/api/admin/import`、`/api/admin/export`）批量导入或单向导出标准 Markdown/MDX + `meta.json` 目录结构。
- **多空间可见性与统一 404 隔离**：支持 `public` / `internal` / `private` 多空间管理（新建默认 `private`）、空间成员角色（`owner` / `admin` / `editor` / `viewer`）与单空间 `allow_mcp_write` 开关，未授权私有空间在页面、搜索、`/llms.txt`、统计、附件与 MCP 全链路统一返回 `404`。
- **AI 提案分级写入审批流（`write_mode`）**：签发 API Key 时可选择 `propose`（提案模式，新 Key 的默认值）或 `direct`（直写，需要显式选择）。`write_mode = 'propose'` 的 Key 仅允许经 `/api/mcp` 提交内容提案（`create_doc`、`patch_section`、`replace_doc`、`update_frontmatter` 与 `batch_write` 会落入 `/proposals` 审批队列并保留线上正文不变），破坏性操作（`move_doc` / `reorder_tree` / `delete_doc` / `restore_revision`）以及 REST 写接口（`/api/admin/doc`）与附件删除/恢复均返回 `403`，上传的图片在引用它的提案批准前只有上传者和审核人看得到；人类编辑可在 `/proposals` 进行并排/统一 Diff 审批、驳回或清理过期（`stale`）提案，若基准版本已过期则先将提案状态持久化为 `stale` 再返回 `409 version_conflict`。
- **Outbound Webhooks 签名推送与 SSRF 防护**：在 `/spaces/[slug]` 空间设置页按需订阅 7 类文档与提案事件（`doc.created`、`doc.updated`、`doc.deleted`、`doc.restored`、`proposal.created`、`proposal.approved`、`proposal.rejected`），每次请求附带 `X-NextStian-Signature-256`（`HMAC-SHA256(secret, "${timestamp}.${rawBody}")`）签名。默认强制仅限公网 `https://` 端点，DNS 解析后封禁全部私网 IPv4/IPv6、回环、CGNAT 与云元数据网段，防 DNS Rebinding 并禁止 30x 重定向（`redirect: 'manual'`），提供一键测试 Ping 与投递日志审计。*（可选环境变量 `NEXTSTIAN_WEBHOOK_ALLOW_HTTP=1` 仅用于非生产公网 HTTP 调试，私网 IP SSRF 拦截依然强制生效。）*
- **本地卷 / S3-R2 附件媒体库与 MCP 短链上传**：严格按文件魔数校验 `PNG / JPEG / WebP / GIF / AVIF ≤ 10MB`（禁止 SVG）和 `MP4 / WebM / MOV` 视频（默认 ≤ 500 MiB，`NEXTSTIAN_ASSET_MAX_VIDEO_MB` 可调；流式写入存储，S3 超过 8 MiB 走分片上传，下载支持 `Range`，`.mdx` 页面用 `<Video src title />` 播放），支持编辑器抽屉直传与 MCP `create_asset_upload` 签发一次性短链（`PUT /api/assets/upload/[token]`）。默认复用本地持久化卷（`NEXTSTIAN_ASSETS_DIR`，不捆绑 MinIO），配置 `NEXTSTIAN_S3_*` 后自动切换 Node 原生 SigV4 + `fetch` 直连 S3 / Cloudflare R2；下载响应强制带 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`，非公开或鉴权响应恒带 `Cache-Control: private, no-store`。
- **安全技术排版（Mermaid、KaTeX 与内联 OpenAPI）**：服务端通过 Pandoc 严格模式 `remark-math` + KaTeX（`trust: false`）渲染行内与块级数学公式；客户端以 `securityLevel: 'strict'`、`htmlLabels: false` 安全渲染 Mermaid 架构图（支持双模主题联动与缩放灯箱）；支持使用 ```` ```openapi ```` 围栏代码块内联渲染原生交互式 OpenAPI 3.0/3.1 接口参考卡（零远程 `$ref` 拉取防 SSRF、防 YAML 别名炸弹、一键复制 `curl`）。
- **高开放度 Streamable HTTP MCP 服务（`/api/mcp`）**：基于 `@modelcontextprotocol/server`，一次性开放 **20 个读写工具**（含单事务原子批写 `batch_write`）、**`nextstian://<space>/<path>` MCP Resources**、**3 个内置协作 Prompts**（`review_document`、`draft_section_patch`、`summarize_space_overview`）与加固版 Path Guard。
- **数据库事务 + 章节级/目录级乐观锁**：每次写入在同一 PostgreSQL 事务内原子更新正文、修订历史与空间计数。`patch_section`、`replace_doc` 与 `reorder_tree` 支持 `expectedVersion` 乐观锁校验，多人或多 Agent 并发修改时返回 `version_conflict` 而不静默覆盖。
- **OAuth 2.1 Agent 接入 + 归属到人的 Scoped API Key**：支持 Protected Resource Metadata、动态注册公共 localhost 客户端、Authorization Code + PKCE、refresh token 轮换和 MCP 自动浏览器授权。OAuth token 与 `sk_doc_...` 共用 scope、空间、页面 ACL、路径前缀、角色和 `allow_mcp_write` 交集，空间成员或角色变化会在下一次请求实时收窄权限。服务端只保存授权码、access token 和 refresh token 的 SHA-256 哈希，动态注册客户端不发 client secret。
- **零大模型依赖与纯本地多语言检索**：完整提供 `/llms.txt`、`/llms-full.txt`、`/docs/main/<slug>.md` 以及同 URL `Accept: text/markdown` 内容协商；Ask AI、`/api/search` 与 MCP `search_docs` 走本地 PostgreSQL 索引（PGlite 同样可用），无需外部大模型 API Key，也不强依赖 `pgvector`。结果可按空间、页面子树、作者、更新时间和内容类型筛选，每条都带 `/cite/<pageId>/<version>` 引用链接。详见 [docs/guides/search.md](../guides/search.md)。
- **搜索索引运维**：改过的页面在下次搜索时更新索引。升级或批量导入后索引在后台构建，建完之前用 zbsearch 回答。`npm run search:reindex`（加 `-- --force` 全量重做）分批构建，中断后重跑即可续建；PGlite 模式需先停服务。管理员用 `GET /api/search/status` 查看索引健康状态，`POST` 触发重建。`NEXTSTIAN_SEARCH_ENGINE=memory` 可关闭索引。
- **Fumadocs 极简骨架 × Apple Liquid Glass 质感**：暖浅灰/黑曜石无框侧栏 + 纯净单页阅读画布 + 顶部液态玻璃悬浮导航岛（`motion` 弹簧滑块，“提案”旁显示待审数）、`cmdk` 命令面板与 `sonner` 通知。
- **块编辑**：所有空间默认开启的类 Notion 块编辑，源码模式随时可用，空间管理员可关闭。页面仍以 MDX 保存，没改过的内容按原样保留，表达不了的组件只读显示，打不开的页面自动用源码打开，`npm run editor:rollback` 可回退。

## 架构与安全边界

```text
  人类用户（浏览器）                    AI Agent（Claude Code / Cursor / Codex）
        │                                          │
        │ Better Auth 会话 Cookie                  │ Bearer sk_doc_...（归属到人 + 分权）
        ▼                                          ▼
  ┌────────────────────────────────────────────────────────────────────────────┐
  │  NextStian（Next.js 16 App Router + Fumadocs 17 · 强制 Principal 鉴权）    │
  │  ├── /docs/main/..., /edit, /keys, /proposals, /spaces（Liquid Glass 工作台）│
  │  ├── /api/auth/*, /setup, /login, /invite/*     （Better Auth + 邀请制）   │
  │  ├── /api/mcp                                   （20 工具 · Res · Prompts）│
  │  ├── /api/admin/spaces/*/webhooks               （HMAC-SHA256 + SSRF 防护）│
  │  ├── /llms.txt, /llms-full.txt, *.md            （实时 AI 索引与内容协商） │
  │  ├── /api/search                                （本地 zbsearch · 零大模型）│
  │  └── MDX 白名单 + Mermaid + KaTeX + OpenAPI     （禁止执行任意 JS/JSX）    │
  └───────────────────┬────────────────────────────────────┬───────────────────┘
                      ▼                                    ▼
       PostgreSQL 19 + Drizzle ORM               Markdown/MDX + meta.json
       （生产 Docker Compose /                   批量导入与单向导出
        本地开发内置 PGlite）                    （CLI & Web ZIP · fflate）
```

- **Better Auth + 邀请制 + 防首启抢注**：默认关闭公开注册，成员只能凭管理员发放的限时邀请链接（`/invite/[token]`）加入；首个 Owner 账号只能通过本地 `npm run setup` 或一次性 `NEXTSTIAN_SETUP_TOKEN` 创建；GitHub / Google OAuth 按需通过环境变量开启。
- **归属到人的 Scoped API Key**：API Key 按 SHA-256 哈希校验，并与创建人绑定。服务端另存一份 AES-256-GCM 加密副本（密钥由 `BETTER_AUTH_SECRET` 派生），只有创建人本人登录后能在任何浏览器的 `/keys` 页面再次复制。实际有效权限始终取 `Key 授权 ∩ 创建人权限`，叠加路径前缀白名单限制。
- **MDX 写入零代码执行沙箱**：无论人类还是 AI 写入的 MDX，渲染时只做 AST 解析并严格限制在白名单组件（`Callout`、`Cards`、`Card`、`Steps`、`Step`、`Tabs`、`Tab`、`Accordions`、`Accordion`、`OpenAPI`）与字符串属性内，绝不执行任意 JS 表达式。
- **本机默认回环与 Host / Origin 校验**：`dev`、`start` 与 `docker-compose.yml` 默认绑定 `127.0.0.1`。不在本机或 `NEXTSTIAN_ALLOWED_HOSTS` 白名单内的 `Host` 返回 `403`，跨源写请求一律拒绝；登录态响应均带 `Cache-Control: private, no-store`。
- **路径规范化与多空间隔离底座**：所有读写路径均执行严格规范化（拒绝 `..`、反斜杠与编码穿越），在 PostgreSQL 内按空间忽略大小写唯一约束，并通过强制 `principal` 贯穿页面、搜索、统计、`/llms.txt`、MCP 与导出。

## 本地全量校验

```bash
npm run db:migrate
npm run types:check
npm test                          # 核心单元测试与数据库集成测试
npm run build && npm run verify   # 生产构建 + 真实 HTTP / MCP 端到端集成校验
```

## 常见问题 FAQ

### NextStian 和直接用 Fumadocs 原版有什么区别？
Fumadocs 原版非常适合做静态只读开发者文档；**NextStian 在保留 Fumadocs 原生渲染体验与 MDX + `meta.json` 内容模型的基础上**，把它升级成了**人与 AI Agent 协同读写的活文档平台**：PostgreSQL + Drizzle ORM 事务型存储（本地自动内置 PGlite）、Better Auth 账号与邀请制、多空间 RBAC 隔离、20 个分权读写 MCP 工具（含 `batch_write`、Resources 与 Prompts）、AI Proposal 审批、Outbound Webhooks 防 SSRF、内联 OpenAPI / Mermaid / KaTeX 渲染、在线 MDX 编辑器与版本回滚、归属到人的 Scoped API Key，以及 Markdown/MDX 导入导出。

### 启动 NextStian 必须先安装 PostgreSQL 或配置大模型 API Key 吗？
**都不需要。** 不设置 `DATABASE_URL` 时，NextStian 会自动使用内置的 **PGlite**（Node.js 内的 PostgreSQL 19.0），开箱即用；生产部署时直接通过 `docker compose up -d` 切换到 PostgreSQL 19。同时，NextStian **零大模型依赖、不依赖 `pgvector`**，Ask AI 与站内检索走本地 PostgreSQL 全文索引，索引建好之前由 Fumadocs zbsearch 回答。

### 迁到 PostgreSQL 后，还能用 Markdown/MDX 和 Git 备份或迁移吗？
可以。NextStian 把 Markdown/MDX + `meta.json` 作为一等**导入与单向导出**格式，支持 CLI（`npm run docs:import`、`npm run docs:export`）与网页 ZIP 打包导出，随时可用于 Git 归档或迁移；同时以 PostgreSQL 作为唯一事实来源，保证并发写锁、修订历史与权限语义一致。

### 多个 Agent 和人同时改同一篇文档会不会互相覆盖？
不会。所有文档写入都在 PostgreSQL 事务中原子落库，`patch_section`、`replace_doc` 与 `reorder_tree` 支持携带 `expectedVersion` 乐观锁校验；一旦期间被别人修改，写入会以 `version_conflict` 被拒绝并返回最新状态，且每次成功写入都会保存可回滚的版本记录。

### AGPL-3.0 协议下可以私有化部署吗？
可以。NextStian 全部能力均在 **[GNU AGPL-3.0](../../LICENSE)** 下完整开源，无企业版功能阉割。生产环境推荐使用 `docker compose up -d` 配合 HTTPS 反向代理私有化部署；若你修改源码并通过网络对外提供服务，请遵循 AGPL-3.0 协议条款。
