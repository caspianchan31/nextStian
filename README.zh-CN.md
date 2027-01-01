<div align="center">

<h1>NextStian</h1>

<p><strong>面向 AI Agent 的高开放度开源文档与知识库平台（全量读写 MCP）</strong></p>

<p>
  基于 <strong>Fumadocs</strong> 与 <strong>Next.js</strong> · <strong>PostgreSQL + Drizzle ORM</strong>（本地内置零配置 <strong>PGlite</strong>）· <strong>Better Auth</strong> · 多空间隔离 · 20 个分权读写 <strong>MCP</strong> 工具 + Resources &amp; Prompts · AI 提案审批 · Outbound Webhooks · 附件媒体库 · Mermaid / KaTeX / OpenAPI
</p>

<p>
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="https://github.com/caspianchan31/nextStian/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-18181b?style=flat-square" alt="AGPL-3.0 开源协议" /></a>
  <img src="https://img.shields.io/badge/MCP-Streamable%20HTTP%20%C2%B7%2020%20Tools-16a34a?style=flat-square" alt="20 个 Streamable HTTP MCP 工具与 Resources 及 Prompts" />
  <img src="https://img.shields.io/badge/PostgreSQL%2019-Drizzle%20ORM%20%2B%20PGlite-336791?style=flat-square" alt="PostgreSQL 19 与 Drizzle ORM 及内置 PGlite" />
  <img src="https://img.shields.io/badge/Fumadocs-17-2563eb?style=flat-square" alt="Fumadocs 17" />
  <img src="https://img.shields.io/badge/Next.js-16%20App%20Router-000000?style=flat-square" alt="Next.js 16 App Router" />
  <img src="https://img.shields.io/badge/AI%20Ready-llms.txt%20%2B%20text%2Fmarkdown-6d28d9?style=flat-square" alt="支持 llms.txt 与 Markdown 内容协商" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=flat-square" alt="需要 Node.js 22 及以上" />
</p>

<p>
  <a href="#为什么做-nextstian">为什么做 NextStian</a> ·
  <a href="#界面实拍导览">界面实拍导览</a> ·
  <a href="#20-个-mcp-工具清单含-resources-与-prompts">20 个 MCP 工具</a> ·
  <a href="#快速启动">快速启动</a> ·
  <a href="#docker-compose-生产部署与运维">Docker Compose 部署</a> ·
  <a href="#接入-claude-code-与-cursor">接入 Claude Code / Cursor</a> ·
  <a href="#架构与安全边界">安全模型</a> ·
  <a href="#常见问题-faq">常见问题</a> ·
  <a href="./ROADMAP.md">路线图</a> ·
  <a href="./CONTRIBUTING.md">参与贡献</a>
</p>

</div>

> **NextStian 是什么？**
> **NextStian** 是一个可私有化自托管的开源（**AGPL-3.0**）AI 文档平台与 Markdown/MDX 知识库，基于 **Fumadocs**、**Next.js App Router**、**PostgreSQL + Drizzle ORM** 与 **Better Auth** 构建。不同于只开放只读检索的文档站点或强绑定浏览器 OAuth 的传统 Wiki，NextStian 让**人类**（通过融合 Fumadocs 极简骨架与 Apple Liquid Glass 质感的网页工作台）和 **AI Agent**（**Claude Code**、**Cursor**、**Windsurf**、**Codex**）共同读写**同一套事务级 PostgreSQL 文档库**——开发和试用自动内置零配置 **PGlite**，生产通过 **Docker Compose** 部署 PostgreSQL 19，并开放 20 个 Streamable HTTP MCP 读写工具（含原子 `batch_write`、Resources 与内置 Prompts）、AI Proposal 审批、Outbound Webhooks、内联 OpenAPI 卡片、归属到人的分权 API Key、章节级乐观锁与 Markdown/MDX + `meta.json` 导入导出。

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/docs-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/docs-light.png" />
    <img src="./docs/assets/docs-light.png" alt="NextStian 开源 AI 文档平台阅读界面实拍，融合 Fumadocs 极简双区骨架与 Apple Liquid Glass 悬浮导航岛，支持浅色与黑曜石深色模式" width="100%" />
  </picture>
  <sub><em>自动跟随你的 GitHub 外观主题切换：浅色陶瓷阅读模式 / 黑曜石深色 Liquid Glass 模式。</em></sub>
</div>

---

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

---

## 界面实拍导览

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/editor-revisions.png" alt="NextStian 在线分栏 Markdown 和 MDX 编辑器，包含源码、实时预览、乐观锁同步状态与人类和 AI Agent 修订时间轴" />
      <br />
      <strong>在线分栏编辑与版本快照回滚</strong> —— 支持源码 / 分栏 / 预览切换、<code>expectedVersion</code> 乐观锁防冲突，以及写入 PostgreSQL 事务的“人类 + AI Agent”修订时间轴与一键回滚。
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/proposals-diff.png" alt="NextStian AI Proposal 并排 Diff 审批工作台，包含待审队列、版本基线标签与底部批准合并操作栏" />
      <br />
      <strong>AI Proposal 并排 Diff 审批工作台</strong> —— 审阅 <code>propose</code> 模式下 AI Agent 提交的文档草稿，支持并排 / 统一 Diff、乐观锁基线核验与一键原子批准合并或驳回清理。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/dark-mermaid-katex-assets.png" alt="NextStian 黑曜石深色模式下的 Mermaid 严格沙箱图表、服务端 KaTeX 数学公式与非模态液态玻璃附件库抽屉" />
      <br />
      <strong>黑曜石深色 Mermaid / KaTeX 与非模态液态玻璃附件库</strong> —— 严格沙箱双模 Mermaid 图表、Pandoc 严格模式服务端 KaTeX 数学公式，以及支持本地卷 / S3 / R2 的非模态液态玻璃附件库。
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/openapi-card.png" alt="NextStian 零 SSRF 原生 OpenAPI 3.1 交互接口卡片，支持参数细线表、JSON 响应示例与一键复制 curl" />
      <br />
      <strong>零 SSRF 原生 OpenAPI 3.1 交互接口卡片</strong> —— 直接通过 <code>openapi</code> 围栏代码块或 <code>&lt;OpenAPI /&gt;</code> 渲染原生接口参考卡，零远程 <code>$ref</code> 拉取、防 YAML 炸弹并支持一键复制 <code>curl</code>。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/spaces-webhooks-section.png" alt="NextStian 多空间 RBAC 成员权限矩阵与 Outbound Webhooks 投递治理面板，含 HMAC-SHA256 签名与投递日志" />
      <br />
      <strong>多空间 RBAC 矩阵与 Outbound Webhooks 投递治理</strong> —— 统一治理 <code>public</code> / <code>internal</code> / <code>private</code> 多空间角色矩阵与 HMAC-SHA256 签名 Outbound Webhooks（防 SSRF / DNS Rebinding、一键 Ping 与投递日志审计）。
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/mcp-playground.png" alt="NextStian 内置 20 工具交互式 MCP 协议演练台，可在浏览器直接调用 Streamable HTTP 工具并查看 HTTP 状态与毫秒耗时" />
      <br />
      <strong>20 工具交互式 MCP 协议演练台</strong> —— 直接在网页向本地 <code>/api/mcp</code> 发起真实 JSON-RPC 调用（含原子批写 <code>batch_write</code>），实时检查权限、参数校验、HTTP 状态与响应耗时。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/api-keys.png" alt="NextStian Scoped API Key 细粒度权限、团队邀请与 ZIP 备份管理后台" />
      <br />
      <strong>Scoped API Key 细粒度权限、团队邀请与 ZIP 备份</strong> —— 按能力域（<code>read</code> / <code>write</code> / <code>tree</code> / <code>delete</code> / <code>admin</code>）与路径前缀签发绑定创建人的最小权限密钥，集成邀请制成员管理与 Web ZIP 导入导出。
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/ask-ai.png" alt="NextStian Apple Liquid Glass 风格 Ask AI 悬浮抽屉，展示本地全文检索、章节引用直达与 /llms.txt 生态" />
      <br />
      <strong>内置 Ask AI 知识问答与 <code>/llms.txt</code> 生态</strong> —— 零大模型依赖、不外传数据的本地多语言全文检索（PostgreSQL 全文索引），命中片段支持章节引用直达、一键复制 Prompt 与实时 <code>/llms.txt</code> 协同。
    </td>
  </tr>
</table>

---

## 核心特性

- **PostgreSQL + Drizzle ORM 单一后端，开发零配置内置 PGlite**：文档正文、目录树（`folder_meta`）、版本历史、空间、用户、邀请与 API Key 统一由同一套 Drizzle Schema 与 SQL 迁移驱动。不配 `DATABASE_URL` 时，本地开发和试用自动启用内置 **PGlite**（`@electric-sql/pglite@0.6.4`，PostgreSQL 19.0），无需安装外部数据库；生产环境通过 **Docker Compose** 一键部署 PostgreSQL 19。
- **Markdown/MDX + `meta.json` 导入与单向导出**：空库首次启动自动从 `content/docs/` 导入初始文档（可通过 `NEXTSTIAN_SKIP_STARTER_SEED=1` 关闭），并支持通过 CLI（`npm run docs:import`、`npm run docs:export`）与 Web ZIP（`/api/admin/import`、`/api/admin/export`）批量导入或单向导出标准 Markdown/MDX + `meta.json` 目录结构。
- **多空间可见性与统一 404 隔离**：支持 `public` / `internal` / `private` 多空间管理（新建默认 `private`）、空间成员角色（`owner` / `admin` / `editor` / `viewer`）与单空间 `allow_mcp_write` 开关，未授权私有空间在页面、搜索、`/llms.txt`、统计、附件与 MCP 全链路统一返回 `404`。
- **AI 提案分级写入审批流（`write_mode`）**：签发 API Key 时可选择 `direct`（直写）或 `propose`（提案模式）。`write_mode = 'propose'` 的 Key 仅允许经 `/api/mcp` 提交内容提案（`create_doc`、`patch_section`、`replace_doc`、`update_frontmatter` 与 `batch_write` 会落入 `/proposals` 审批队列并保留线上正文不变），破坏性操作（`move_doc` / `reorder_tree` / `delete_doc` / `restore_revision`）以及 REST 写接口（`/api/admin/doc`）与附件删除/恢复均返回 `403`，上传的图片在引用它的提案批准前只有上传者和审核人看得到；人类编辑可在 `/proposals` 进行并排/统一 Diff 审批、驳回或清理过期（`stale`）提案，若基准版本已过期则先将提案状态持久化为 `stale` 再返回 `409 version_conflict`。
- **Outbound Webhooks 签名推送与 SSRF 防护**：在 `/spaces/[slug]` 空间设置页按需订阅 7 类文档与提案事件（`doc.created`、`doc.updated`、`doc.deleted`、`doc.restored`、`proposal.created`、`proposal.approved`、`proposal.rejected`），每次请求附带 `X-NextStian-Signature-256`（`HMAC-SHA256(secret, "${timestamp}.${rawBody}")`）签名。默认强制仅限公网 `https://` 端点，DNS 解析后封禁全部私网 IPv4/IPv6、回环、CGNAT 与云元数据网段，防 DNS Rebinding 并禁止 30x 重定向（`redirect: 'manual'`），提供一键测试 Ping 与投递日志审计。*（可选环境变量 `NEXTSTIAN_WEBHOOK_ALLOW_HTTP=1` 仅用于非生产公网 HTTP 调试，私网 IP SSRF 拦截依然强制生效。）*
- **本地卷 / S3-R2 附件媒体库与 MCP 短链上传**：严格按文件魔数校验 `PNG / JPEG / WebP / GIF / AVIF ≤ 10MB`（禁止 SVG）和 `MP4 / WebM / MOV` 视频（默认 ≤ 500 MiB，`NEXTSTIAN_ASSET_MAX_VIDEO_MB` 可调；流式写入存储，S3 超过 8 MiB 走分片上传，下载支持 `Range`，`.mdx` 页面用 `<Video src title />` 播放），支持编辑器抽屉直传与 MCP `create_asset_upload` 签发一次性短链（`PUT /api/assets/upload/[token]`）。默认复用本地持久化卷（`NEXTSTIAN_ASSETS_DIR`，不捆绑 MinIO），配置 `NEXTSTIAN_S3_*` 后自动切换 Node 原生 SigV4 + `fetch` 直连 S3 / Cloudflare R2；下载响应强制带 `X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; sandbox`，非公开或鉴权响应恒带 `Cache-Control: private, no-store`。
- **安全技术排版（Mermaid、KaTeX 与内联 OpenAPI）**：服务端通过 Pandoc 严格模式 `remark-math` + KaTeX（`trust: false`）渲染行内与块级数学公式；客户端以 `securityLevel: 'strict'`、`htmlLabels: false` 安全渲染 Mermaid 架构图（支持双模主题联动与缩放灯箱）；支持使用 ```` ```openapi ```` 围栏代码块内联渲染原生交互式 OpenAPI 3.0/3.1 接口参考卡（零远程 `$ref` 拉取防 SSRF、防 YAML 别名炸弹、一键复制 `curl`）。
- **高开放度 Streamable HTTP MCP 服务（`/api/mcp`）**：基于 `@modelcontextprotocol/server`，一次性开放 **20 个读写工具**（含单事务原子批写 `batch_write`）、**`nextstian://<space>/<path>` MCP Resources**、**3 个内置协作 Prompts**（`review_document`、`draft_section_patch`、`summarize_space_overview`）与加固版 Path Guard。
- **数据库事务 + 章节级/目录级乐观锁**：每次写入在同一 PostgreSQL 事务内原子更新正文、修订历史与空间计数。`patch_section`、`replace_doc` 与 `reorder_tree` 支持 `expectedVersion` 乐观锁校验，多人或多 Agent 并发修改时返回 `version_conflict` 而不静默覆盖。
- **OAuth 2.1 Agent 接入 + 归属到人的 Scoped API Key**：支持 Protected Resource Metadata、动态注册公共 localhost 客户端、Authorization Code + PKCE、refresh token 轮换和 MCP 自动浏览器授权。OAuth token 与 `sk_doc_...` 共用 scope、空间、页面 ACL、路径前缀、角色和 `allow_mcp_write` 交集，空间成员或角色变化会在下一次请求实时收窄权限。服务端只保存授权码、access token 和 refresh token 的 SHA-256 哈希，动态注册客户端不发 client secret。
- **零大模型依赖与纯本地多语言检索**：完整提供 `/llms.txt`、`/llms-full.txt`、`/docs/main/<slug>.md` 以及同 URL `Accept: text/markdown` 内容协商；Ask AI、`/api/search` 与 MCP `search_docs` 走本地 PostgreSQL 索引（PGlite 同样可用），无需外部大模型 API Key，也不强依赖 `pgvector`。结果可按空间、页面子树、作者、更新时间和内容类型筛选，每条都带 `/cite/<pageId>/<version>` 引用链接。详见 [docs/guides/search.md](docs/guides/search.md)。
- **搜索索引运维**：改过的页面在下次搜索时更新索引。升级或批量导入后索引在后台构建，建完之前用 zbsearch 回答。`npm run search:reindex`（加 `-- --force` 全量重做）分批构建，中断后重跑即可续建；PGlite 模式需先停服务。管理员用 `GET /api/search/status` 查看索引健康状态，`POST` 触发重建。`NEXTSTIAN_SEARCH_ENGINE=memory` 可关闭索引。
- **Fumadocs 极简骨架 × Apple Liquid Glass 质感**：暖浅灰/黑曜石无框侧栏 + 纯净单页阅读画布 + 顶部液态玻璃悬浮导航岛（`motion` 弹簧滑块，“提案”旁显示待审数）、`cmdk` 命令面板与 `sonner` 通知。
- **块编辑**：所有空间默认开启的类 Notion 块编辑，源码模式随时可用，空间管理员可关闭。页面仍以 MDX 保存，没改过的内容按原样保留，表达不了的组件只读显示，打不开的页面自动用源码打开，`npm run editor:rollback` 可回退。

---

## 20 个 MCP 工具清单（含 Resources 与 Prompts）

端点：**`POST /api/mcp`**（Streamable HTTP JSON-RPC）· 鉴权：**`Authorization: Bearer sk_doc_...`**

**多空间 Key 写入与路径规则：**
- 每枚 API Key 均显式绑定 `spaceIds`（默认 `['space_main']`）与绑定空间的 `pathPrefixes`，实际权限实时按 `Key 授权 ∩ 创建人空间角色` 计算。
- 空间开启 `allow_mcp_write = false` 后，API Key 无论通过 MCP 还是 REST 均禁止写入，MCP 只读与人类网页编辑不受影响。
- Key 设为 `write_mode = 'propose'`（`writeMode: 'propose'`）时，仅允许经 `/api/mcp` 提交内容提案（`create_doc`、`patch_section`、`replace_doc`、`update_frontmatter`、`batch_write` 自动转为待审提案进入 `/proposals` 队列而不改动线上正文）；破坏性 MCP 操作（`move_doc`、`reorder_tree`、`delete_doc`、`restore_revision`）、REST 写接口（`/api/admin/doc`）与附件删除/恢复均返回 `403`。可以上传图片，图片等提案审核（单张不超过 5 MiB，每个 Key 同时最多 20 张、共 50 MiB 待审）；引用它的提案批准后随页面发布，被驳回或一直没用上的会移入附件回收站。
- 当**显式传了 `space` 参数**时，`path`（以及 `folder` / `pathPrefix`）一律按该空间内的纯相对路径原样解析，**不要**重复加 `<space>/` 前缀：例如访问空间 `guide` 根目录的 `intro.mdx` 应传 `{ "space": "guide", "path": "intro.mdx" }`；若传 `{ "space": "guide", "path": "guide/intro.mdx" }`，则指向空间 `guide` 内部的 `guide/intro.mdx` 子目录文档（既不会自动剥离也不会重复拼接空间前缀）。
- 当**不带 `space` 参数**调用写操作时，裸嵌套路径不再猜测新建 `main` 的顶层目录（防止误向不可见或不存在空间写入时落入 `main`），请显式传 `space` 或使用 `main/...`。

| 权限域 | 工具名称 | 用途说明 |
| :--- | :--- | :--- |
| `read` | `get_tree` | 获取当前 Key 可访问路径范围内的空间目录树、标题与最新版本号。 |
| `read` | `get_doc_outline` | 获取单篇文档的标题大纲、锚点 ID 与当前版本号。 |
| `read` | `read_doc` | 读取完整 MDX/Markdown 源码（含 Frontmatter）与版本号。 |
| `read` | `read_section` | 按标题 ID 或精确标题名读取单个章节（含子章节）。 |
| `read` | `search_docs` | 在当前 Key 授权范围内执行本地多语言全文检索，支持按 `pathPrefix` 过滤。 |
| `read` | `list_pages` | `fumadocs-core/mcp` 原生页面列表工具（受当前 Key 路径权限裁剪）。 |
| `read` | `get_page` | `fumadocs-core/mcp` 原生面向 LLM 的页面内容读取工具。 |
| `read` | `list_revisions` | 按时间倒序查看文档的修订历史（版本号、操作者、摘要、时间）。 |
| `read` | `list_proposals` | 列出当前 Key 授权空间及路径前缀内的 AI 提案列表与各状态计数。 |
| `read` | `list_assets` | 列出目标空间内已上传的图片附件（`PNG / JPEG / WebP / GIF / AVIF`）。 |
| `write` | `create_doc` | 新建 `.mdx` 或 `.md` 文档（Key 为 `propose` 模式时创建待审提案）。 |
| `write` | `patch_section` | 对指定章节执行替换 / 追加 / 前置插入，**强制校验 `expectedVersion`**（`propose` 模式创建提案）。 |
| `write` | `replace_doc` | 整篇替换文档（含 Frontmatter），**强制校验 `expectedVersion`**（`propose` 模式创建提案）。 |
| `write` | `update_frontmatter` | 设置或移除（传 `null`）Frontmatter 字段，支持可选乐观锁校验（`propose` 模式创建提案）。 |
| `write` | `batch_write` | 单次原子事务批量执行 1–20 项 `create` / `patch_section` / `replace` / `update_frontmatter` 变更（总载荷 ≤ 2 MiB），任一错误整体回滚；`propose` 模式下整批生成待审提案。 |
| `write` | `create_asset_upload` | 为目标空间签发一次性短链上传地址（`PUT /api/assets/upload/[token]`，图片 `PNG/JPEG/WebP/GIF/AVIF ≤ 10MB`，视频 `MP4/WebM/MOV` 默认 ≤ 500 MiB）及 Markdown 引用。 |
| `tree` | `move_doc` | 在同一空间内原子移动或重命名文档并保留完整修订历史。旧的 `{ from, to }` 路径调用继续兼容，也可传可选 `parentId` 选择父页面，传 `null` 表示空间根目录。使用 `parentId` 时目标路径由父页面加被移动页面名称生成，子树同步跟随新目录；移动目录首页 `index` 会搬动整个目录。移动到自身或后代返回 `400`，源页面或父页面不存在/无权时统一返回 `404`，子树里有你无权移动的页面返回 `403`，目标已占用返回 `409`。移动会让更多人或 API Key 读到页面时返回 `409 confirmation_required`，带 `confirmWiderAccess: true` 重试后才执行（MCP 与 `PATCH /api/admin/doc`）。 |
| `tree` | `reorder_tree` | 更新指定目录的导航排序（`folder_meta` / `meta.json` 结构），支持可选 `expectedVersion` 校验。 |
| `delete` | `delete_doc` | 软删除文档，后续仍可通过 `restore_revision` 找回。还有子页面时返回 `409 has_children`。 |
| `admin` | `restore_revision` | 将文档（含已软删文档）原子恢复为新的历史版本。 |

**MCP Resources 与内置 Prompts（需 `read` 权限）：**
- **Resources（`nextstian://<space>/<path>`）**：通过资源模板 `nextstian://{space}/{+path}` 枚举与读取受权限和路径前缀保护的 Markdown/MDX 文档。
- **内置 Prompts**：`review_document`（审校技术准确性、MDX/KaTeX/Mermaid/OpenAPI 合规性与站内链接）、`draft_section_patch`（基于 `expectedVersion` 乐观锁起草单节改稿载荷）、`summarize_space_overview`（汇总授权空间目录树与近期更新动态）。越权或隐藏空间/文档统一返回无侧信道的 `ResourceNotFound`（`Document or space not found`）。

---

## 快速启动

### 方式一：本地零配置开发与试用（内置 PGlite）

**环境要求：** Node.js **22+**（无需安装外部 PostgreSQL）

```bash
git clone https://github.com/caspianchan31/nextStian.git
cd nextStian
npm install
npm run setup   # 在 .env.local 中生成 BETTER_AUTH_SECRET 并引导创建初始 Owner 账号
npm run dev     # 自动初始化内置 PGlite（PG 19），启动于 http://127.0.0.1:3000
```

> **Windows PowerShell 提示：** 若系统策略禁止运行 `npm.ps1`，改用 `npm.cmd install`、`npm.cmd run setup`、`npm.cmd run dev`。

**本地生产模式：**

```bash
npm run db:migrate
npm run build
npm run start   # 默认仅监听 http://127.0.0.1:3000
```

1. 访问 `http://127.0.0.1:3000/docs`（自动跳转至 `/docs/main`）浏览初始文档。
2. 访问 `http://127.0.0.1:3000/login` 使用 Owner 账号登录（或使用 `NEXTSTIAN_SETUP_TOKEN` 访问 `/setup` 完成初始化）。
3. 访问 `http://127.0.0.1:3000/keys` 签发一枚最小权限 Key（例如 `read` + `write`），即可在 `/playground` 实测或接入下方 AI 客户端。

> **PGlite 并发锁提示：** 本地内置 PGlite 会在数据目录创建排他进程锁文件 `.nextstian/pglite/.nextstian-pglite.lock`（记录持有进程 PID，支持进程异常退出后自动清理陈旧锁，以及容器重启复用相同 PID 时的残留锁自动接管）。若服务运行期间另一个活跃进程（`docs:import`、`docs:export`、`db:migrate` 或第二个服务实例）尝试访问同一 PGlite 目录，会立即以明确的锁冲突错误退出并提示当前持有 PID，防止静默丢数据。执行 CLI 操作前请先停止运行中的服务；在极罕见的宿主机 PID 复用导致误判锁冲突时，请先手动确认当前无活跃 NextStian 进程后再删除 `.nextstian/pglite/.nextstian-pglite.lock`。如需多进程并发访问，请配置 `DATABASE_URL` 切换到下方 Docker Compose + PostgreSQL 19。

---

## Docker Compose 生产部署与运维

生产环境使用官方 **`postgres:19-alpine`**（与 `@electric-sql/pglite@0.6.4` 的 PostgreSQL 19.0 主版本严格对齐，数据卷按 PG 18+/19 官方镜像规范挂载到 `/var/lib/postgresql`）。

### 1. 配置 `.env` 并启动

```bash
cp .env.example .env
```

编辑 `.env`，填写以下关键安全变量：
- `POSTGRES_PASSWORD`：PostgreSQL 数据库强密码
- `BETTER_AUTH_SECRET`：不少于 32 位的随机签名密钥（`openssl rand -base64 32`）
  - API Key 加密副本的密钥也由它派生。更换后，旧 Key 仍可鉴权，但无法再从 `/keys` 页面复制。
- `NEXTSTIAN_SETUP_TOKEN`：一次性首启初始化令牌（`openssl rand -hex 24`）
- `BETTER_AUTH_URL` 与 `NEXTSTIAN_ALLOWED_HOSTS`：反代公网域名时必填（例如 `https://docs.example.com` 与 `docs.example.com`）

构建并后台启动（容器启动时会自动执行幂等 Drizzle SQL 迁移再启动 Next.js）：

```bash
docker compose up -d --build
```

浏览器打开 `http://127.0.0.1:3000/setup`，凭 `NEXTSTIAN_SETUP_TOKEN` 创建首个 Owner 管理员账号；完成后请从 `.env` 中清空 `NEXTSTIAN_SETUP_TOKEN` 并重启 `nextstian`。

> **HTTPS 反向代理与限流说明：** `docker-compose.yml` 默认仅绑定 `127.0.0.1:3000`。公网部署**必须**置于 Nginx、Caddy 或 Traefik 反向代理之后终止 HTTPS，透传 `Host` 与 `X-Forwarded-Proto: https`，并设置 `BETTER_AUTH_URL=https://docs.example.com`、`NEXTSTIAN_ALLOWED_HOSTS=docs.example.com` 与 `NEXTSTIAN_TRUST_PROXY=1`。按反代实际透传的客户端 IP 头选择 `NEXTSTIAN_TRUST_PROXY_HEADER`：反代向 `X-Forwarded-For` 最右侧追加客户端 IP 时设为 `x-forwarded-for`（默认，可配 `NEXTSTIAN_TRUST_PROXY_HOPS` 指定可信反代跳数，默认 `1`）；反代覆写 `X-Real-IP` 时设为 `x-real-ip`（仅读取 `X-Real-IP`，完全忽略客户端伪造的 `X-Forwarded-For`）。本地直连部署时保持 `NEXTSTIAN_TRUST_PROXY` 未设置，系统将忽略所有客户端代理头。

### 2. 常用 CLI 命令（迁移、初始化、导入与导出）

本地可直接运行，Docker 部署时在命令前加 `docker compose exec nextstian`（容器内已通过 `docker-compose.yml` 与 `.env` 自动注入 `DATABASE_URL` 等运行时环境变量；交互式运行 `npm run setup` 时建议加 `-it`，避免把明文密码留在命令行进程列表中）：

```bash
# 执行 Drizzle SQL 迁移并确保默认空间 main 就绪
npm run db:migrate

# 交互式初始化本地密钥与首个 Owner 账号
# 容器内执行：docker compose exec -it nextstian npm run setup
npm run setup

# 将本地 Markdown/MDX + meta.json 目录导入默认空间 main
# （整库替换模式需显式追加 --mode replace --confirm-replace）
npm run docs:import -- ./path/to/docs

# 将默认空间 main 单向导出为干净的 Markdown/MDX + meta.json 目录
npm run docs:export -- ./export-docs
```

网页端也支持通过管理员接口直接上传或导出 ZIP 归档包（`/api/admin/import` 与 `/api/admin/export`）。

### 3. 从 v0.1 升级到 v0.2

> **重要提示：** 升级前请**先运行 `npm run migrate:v01`，不要先启动 v0.2 服务**（推荐顺序：`db:migrate` -> `setup` -> `migrate:v01` -> 启动 v0.2）。若此前不慎启动过 v0.2 且库中仅有系统自动导入的未修改起步文档，`migrate:v01` 会安全补全 v0.1 历史；但若目标路径已在 v0.2 中被人工或 API Key 修改且与 v0.1 内容不一致，`migrate:v01` 会明确报错并以非零退出码中止，防止静默跳过或覆盖数据。

若你正在从 v0.1（文件系统 `content/docs/` + `.nextstian/revisions/` + `.nextstian/api-keys.json` + `.nextstian/stats.json`）升级到 v0.2，可使用一次性幂等迁移命令平滑导入全部资产：

```bash
# 1. 执行数据库迁移并创建首个 Owner 账号
npm run db:migrate
npm run setup

# 2. 预演迁移（只做校验与统计，不写入数据库）
npm run migrate:v01 -- --from /path/to/v01-nextstian --dry-run

# 3. 正式执行幂等迁移（旧 API Key 自动绑定到 Owner 账号）
npm run migrate:v01 -- --from /path/to/v01-nextstian --owner-email owner@example.com --space main
```

`migrate:v01` 会严格校验所有文档与 `meta.json`，完整迁入历史修订快照（含已软删文档），保留原 API Key 的 SHA-256 哈希、权限前缀与吊销状态（已发放的 `sk_doc_...` 升级后无需重新签发即可继续使用），同步更新 `space_stats`，并写入一次性初始化标记 `spaces.seeded_at`。

### 4. PostgreSQL 备份与恢复

数据库备份要和 `BETTER_AUTH_SECRET` 分开保管：两者同时泄露时，API Key 的加密副本可被解出。

**一条命令备份数据库、附件和清单。** 每次备份生成一个新文件夹，含数据库、通过当前存储（本机或 S3 兼容）读出的全部附件，以及记录版本、迁移号、附件数量和 SHA-256 校验值的 `manifest.json`。还原前先逐项核对，清单被改或文件缺失时拒绝并说明原因，不改任何数据。`BETTER_AUTH_SECRET` 不在备份里，请另外保管。

```bash
# PostgreSQL（Docker Compose），在宿主机 docker-compose.yml 所在目录执行
./scripts/backup.sh backups/nextstian-2027-01-01
./scripts/restore.sh backups/nextstian-2027-01-01 --confirm   # 先停止写入，完成后 docker compose up -d

# 内置 PGlite，先停止服务
npm run backup -- backups/nextstian-2027-01-01
npm run restore -- backups/nextstian-2027-01-01 --confirm
```

下面只备份数据库的命令仍可使用。

```bash
# 压缩格式备份（推荐）
docker compose exec -T postgres \
  pg_dump -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" --format=custom \
  > nextstian-backup.dump

# 恢复到 PostgreSQL 19 数据库
docker compose exec -T postgres \
  pg_restore -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" --clean --if-exists \
  < nextstian-backup.dump

# 纯 SQL 文本备份与恢复
docker compose exec -T postgres pg_dump -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" > nextstian-backup.sql
docker compose exec -T postgres psql -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" < nextstian-backup.sql
```

### 5. 附件存储

- **删除的图片保留 30 天**：删除只做标记，空间管理者可以在空间设置的“已删除的图片”里恢复，30 天后由后台任务删除文件。删除整个空间时，附件文件同样保留 30 天，用数据库备份还原时图片还在。已删除的图片不计入空间的图片总量。
- **S3 读缓存**：使用 S3 时，最近读过的图片缓存在本机磁盘，按最近使用淘汰。上限用 `NEXTSTIAN_ASSET_CACHE_MAX_MB` 设置（默认 `5120`，设为 `0` 关闭），目录用 `NEXTSTIAN_ASSET_CACHE_DIR`（默认 `<数据目录>/asset-cache`），每个实例用自己的目录。读缓存之前先做权限检查。
- **存储不可用时**：上传返回 `503 storage_unavailable`，不会保存任何内容。`/api/health/ready` 的 `storage` 字段报告 `ok`、`unavailable` 或 `timeout`（2 秒超时），是否就绪只看数据库。
- **本机和 S3 之间迁移**：两边都配好后执行复制命令。命令逐个读回副本核对 SHA-256，不删除源文件。全部通过后再改存储配置；可以重复执行。

```bash
npm run assets:migrate -- --to s3 --dry-run
npm run assets:migrate -- --to s3          # 或 --to local；有任何一个没核对通过就以退出码 1 结束
```

---

## 接入 Claude Code 与 Cursor

### 一键接入与插件

登录实例后打开 `/keys`，在「接入 AI 客户端」面板复制提示词交给你的 AI，或使用 Cursor、VS Code 一键安装链接。默认走 OAuth，提示词和链接里都没有密钥。AI 运行在云端、SSH、容器或沙箱里时，提示词会让它改用配对码：它给你一个短码和链接，你在本站核对后点允许，它自己取回令牌，见 [`docs/guides/oauth-mcp.md`](docs/guides/oauth-mcp.md#配对码授权远端-agent)。授权页上先核对回调地址或短码，再选择允许的空间、权限、写入方式（默认先提交提案）、页面范围和有效期；之后可以在 `/keys` 修改或撤销。登录失败时改用 API Key。Cursor 与 VS Code 的 OAuth 登录尚未在真机上验证。

```bash
# Claude Code：插件自带 MCP 配置和两个技能，安装后在会话里输入 /mcp 登录
claude plugin marketplace add caspianchan31/nextStian
claude plugin install nextstian@nextstian --config instance_url=https://docs.example.com

# Codex：先添加服务器；插件（只含技能）可选
codex mcp add nextstian --url https://docs.example.com/api/mcp
codex plugin marketplace add caspianchan31/nextStian
codex plugin add nextstian@nextstian
```

用 API Key 时改装 `nextstian-apikey`，再在 Claude Code 里运行 `/plugin configure nextstian-apikey@nextstian`。

### OAuth 模式（推荐给支持 MCP OAuth 的 Agent）

支持 Protected Resource Metadata 和 OAuth 2.1 Authorization Code + PKCE 的 Agent 只需要配置 MCP URL。首次连接会自动发现授权服务器并打开浏览器登录，之后由 refresh token 自动续期，不需要反复退出或粘贴 API Key。

```json
{
  "mcpServers": {
    "nextstian": {
      "type": "http",
      "url": "https://<你的域名>/api/mcp"
    }
  }
}
```

公共动态注册客户端使用 `token_endpoint_auth_method=none`，必须使用 PKCE。授权范围至少包含 `read`，可按需申请 `write`、`tree`、`delete`、`admin` 和 `offline_access`。服务端仍会按当前账号、空间成员关系、页面 ACL、路径前缀和 `allow_mcp_write` 取交集。完整端点、scope 和手工验证步骤见 [`docs/guides/oauth-mcp.md`](docs/guides/oauth-mcp.md)。

### Claude Code（命令行）

```bash
claude mcp add --transport http nextstian http://127.0.0.1:3000/api/mcp \
  --header "Authorization: Bearer $NEXTSTIAN_API_KEY"
```

### 项目级 `.mcp.json`（通用 Streamable HTTP MCP）

```json
{
  "mcpServers": {
    "nextstian": {
      "type": "http",
      "url": "http://127.0.0.1:3000/api/mcp",
      "headers": {
        "Authorization": "Bearer ${NEXTSTIAN_API_KEY}"
      }
    }
  }
}
```

### Cursor（`.cursor/mcp.json`）

```json
{
  "mcpServers": {
    "nextstian": {
      "url": "http://127.0.0.1:3000/api/mcp",
      "headers": {
        "Authorization": "Bearer ${env:NEXTSTIAN_API_KEY}"
      }
    }
  }
}
```

### `/llms.txt` 与 HTTP 内容协商

```bash
# 全站 AI 索引（支持携带 Bearer API Key 按身份过滤）
curl http://127.0.0.1:3000/llms.txt

# 全站完整 Markdown 语料
curl http://127.0.0.1:3000/llms-full.txt

# 单页 Markdown（默认空间 main，支持 .md 后缀或 Accept 请求头）
curl http://127.0.0.1:3000/docs/main/mcp/overview.md
curl -H "Accept: text/markdown" http://127.0.0.1:3000/docs/main/mcp/overview
```

---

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

---

## 本地全量校验

```bash
npm run db:migrate
npm run types:check
npm test                          # 核心单元测试与数据库集成测试
npm run build && npm run verify   # 生产构建 + 真实 HTTP / MCP 端到端集成校验
```

---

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
可以。NextStian 全部能力均在 **[GNU AGPL-3.0](./LICENSE)** 下完整开源，无企业版功能阉割。生产环境推荐使用 `docker compose up -d` 配合 HTTPS 反向代理私有化部署；若你修改源码并通过网络对外提供服务，请遵循 AGPL-3.0 协议条款。

---

## 开源协议

本项目基于 **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)** 协议开源。

## v1.0 API compatibility notice

This user-approved breaking change makes `expectedVersion` required for existing-document `patch_section`, `replace_doc`, and batch `patch_section` / `replace_doc` / `replace` / `update_frontmatter` operations. Missing values are rejected before the transaction begins, so a batch never partially writes. Stale values return `version_conflict` and roll back the entire batch.

Callers must read the document first, copy its integer `version` into each existing-document operation's `expectedVersion`, and re-read before retrying after `version_conflict`. `create_doc` / `create` remain unchanged. The standalone `update_frontmatter` tool remains optional. The Playground templates include the required field.
