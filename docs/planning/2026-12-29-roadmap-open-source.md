> 独立规划稿，供主会话串行合并。记录于 2026-12-29，模型：未知。

# 1.0 之后版本路线与开源复用审查

## 结论摘要

NextStian 的下一阶段应先把“人能顺畅管理知识库”做完整，再扩大协作和扩展面。OAuth/MCP 解决的是连接成本，不能代替文档创建、层级、权限和搜索的体验收口。版本顺序建议如下：

1. **v1.1 人类工作区体验**。统一创建、命名、标题、层级、页面权限、导航和冲突提示。
2. **v1.2 协作与检索**。评论、评审、通知、可解释搜索和稳定引用。
3. **v1.3 稳定集成面**。类型化 REST/MCP 客户端、版本化 webhook、受控扩展接口和可观测性。
4. **v1.4 身份与治理**。OIDC 组织映射、访问评审、临时授权、审计导出。
5. **v2.0 结构化编辑器**。在 MDX 兼容和可回滚转换验证充分后，再评估块编辑和实时协作。

每个版本都应先写用户任务和验收场景，再决定是否引入依赖。候选开源项目只提供实现能力，不能改变 NextStian 现有的页面 ID、修订历史、空间边界、页面 ACL、路径前缀和 principal 交集模型。

## 现状与主要缺口

### 已有基础

- PostgreSQL + Drizzle 是生产真源，PGlite 用于本地和测试。
- Markdown/MDX、`meta.json`、页面树、修订历史、导入导出和 MCP 共享同一数据模型。
- MCP 已具备资源、提示词、批量写入和路径隔离，OAuth 2.1 Authorization Code + PKCE 已作为接入层补充。
- 空间角色、API Key scope、页面 ACL 和路径前缀已经形成权限交集。

### 影响用户的缺口

- 创建页面时同时要求“文件名”和“标题”，用户难以理解两者关系，容易得到 URL、侧边栏和页面标题不一致的结果。
- 页面树和 Notion 式父子页面的心智模型还没有完全统一，移动、重命名、复制和继承权限的反馈不够明确。
- 页面权限存在后，用户仍需要知道页面为何可见、为何不可编辑，以及祖先页面如何影响子页面。
- 409 冲突、提案、刷新令牌、MCP 授权失败等技术错误还需要转译成下一步可执行的用户动作。
- 搜索和引用需要稳定的页面 ID、路径和版本语义，避免重命名后链接失效。

## 推荐版本规划

### v1.1 人类工作区体验

**目标**：用户可以像管理 Notion 页面一样创建和整理知识库，不需要理解存储层细节。

**必须完成**

- 将创建动作统一为“新建页面”。默认从用户输入的页面标题生成 slug/path，允许在“高级设置”中单独调整 URL slug。
- 页面标题是默认的唯一必填字段。内部文件名由系统生成并隐藏，Markdown/MDX 导入时才显示“源文件名”兼容字段。
- 标题修改默认不改 URL。单独的“更改链接”动作需要显示影响范围并生成旧链接跳转或明确的迁移提示。
- 在编辑器中固定显示面包屑、页面标题、描述和正文，避免把标题误当作正文第一行。
- 空间、页面、子页面和资源的导航统一，提供最近访问、收藏、展开状态持久化和空状态引导。
- 页面 ACL 用“继承 / 仅指定成员 / 公开只读”表达，显示有效权限来源和冲突来源。
- 页面移动、删除、恢复、重命名和复制都显示父页面、子树数量、权限影响和可撤销时间窗口。
- 409 冲突页显示“你的版本、服务器版本、继续编辑、放弃本地修改”四个明确动作。

**不做**

- 不在此版本切换到块数据库存储。
- 不移除 Markdown/MDX 导入导出。
- 不引入实时光标同步和复杂离线合并。

**验收**

- 新用户只填写一次标题即可创建页面，刷新、切换空间后仍能找到页面。
- 页面标题、侧边栏名称、搜索结果和页面头部使用同一显示值。
- slug 修改不会意外改变标题，标题修改不会静默改变 URL。
- 继承权限和页面限制在树、搜索、导出、附件、提案、MCP 中一致。
- 移动和重命名后的稳定页面 ID 引用仍可解析，旧 URL 的行为有测试覆盖。

### v1.2 协作与检索

**目标**：让多人可以围绕页面完成评审，并快速找到有权限的内容。

**必须完成**

- 页面级评论、提及、评审人、评审线程，所有对象绑定稳定 page ID 和 revision。
- 个人通知收件箱，通知事件具备幂等键、撤回和已读状态。
- 搜索筛选空间、祖先页面、作者、更新时间和文档类型，结果先做 ACL 过滤再排序。
- 提供稳定引用链接，包含 page ID、路径和可选 revision，重命名后不失效。
- 增加中文、英文、混合语言、重复标题、受限祖先和历史版本的评测夹具。

**开源复用候选**

- 先保持 PostgreSQL 原生全文检索，评估 `pg_bigm`、PGroonga 和 `pgvector` 的可选适配器。
- 评论和通知优先复用已有 PostgreSQL 事务与 outbox 边界，不引入第二套文档权限系统。

### v1.3 稳定集成面与可观测性

**目标**：让外部客户端稳定集成，同时让自托管管理员能够排障。

**必须完成**

- 从 OpenAPI 和 MCP 合同生成 TypeScript 类型和轻量客户端。
- webhook 事件 envelope 版本化，支持安全重放、幂等键和签名轮换。
- 给请求、数据库、搜索、MCP 和 webhook 增加可选 trace/metric，默认排除 token、密码和正文。
- 记录迁移状态、队列状态、数据库延迟和 OAuth 授权失败计数，提供管理员可读的诊断入口。

**开源复用候选**

- `openapi-typescript` 用于生成 REST 类型，MCP 继续使用官方 SDK/协议。
- `OpenTelemetry JS` 用于标准 trace/metric，不自建私有格式。
- PostgreSQL outbox/worker 先评估 `graphile/worker`，只有现有部署约束无法满足时才保留自研 worker。

### v1.4 身份与治理

**目标**：支持团队组织身份，但保留本地登录、邀请和 API Key 作为回退路径。

**必须完成**

- OIDC Authorization Code + PKCE、state、nonce、issuer 和 audience 校验。
- 将域名和 group claim 映射到现有空间角色，不引入第二套角色名。
- 支持停用账号、撤销会话、组移除后的降权报告和人工授权保留策略。
- 临时授权、过期 grant、访问评审和审计导出，继承空间和页面过滤。

**开源复用候选**

- 优先使用 Better Auth 的扩展面。
- Better Auth 无法安全暴露的协议部分再评估 `panva/openid-client`。
- SCIM 只有在 OIDC 组同步和访问评审稳定后才进入候选，不提前承诺。

### v2.0 结构化编辑器

**目标**：在不破坏 MDX 工作流的前提下，提供可选的结构化编辑。

**必须完成**

- 评估 Tiptap/ProseMirror，建立带明确“不支持块”状态的中间表示。
- 每次转换前保存 revision 快照，失败时可回滚，禁止静默丢失 MDX。
- 先做单用户结构化编辑，再评估 Yjs/Hocuspocus 实时协作。
- 实时会话仍执行页面祖先 ACL，不能绕过 PostgreSQL 修订历史。

**开源复用候选**

- `ueberdosis/tiptap`、ProseMirror 用于编辑器表层。
- `yjs`、`hocuspocus` 只在页面评论、评审和权限验证稳定后评估。

## 开源复用决策门槛

每个候选依赖在进入主分支前必须附带以下记录：

1. GitHub 仓库、固定提交或版本、许可证文件和传递依赖扫描。
2. Node 22、Next.js 16、PostgreSQL 19、PGlite 和 Docker Compose 兼容性结果。
3. 与页面 ID、revision、ACL、path prefix、MCP principal 的适配边界。
4. 失败回滚方案和移除依赖后的数据兼容性。
5. 不得把服务端密钥、页面正文或权限判断交给无法审计的远端服务。

候选项目列表

| 能力 | 首选评估项目 | 集成边界 | 默认决策 |
| --- | --- | --- | --- |
| OIDC | [Better Auth](https://github.com/better-auth/better-auth)、[panva/openid-client](https://github.com/panva/openid-client) | 仍由 NextStian principal 和空间/页面授权决定 | 先复用 Better Auth |
| 全文/向量检索 | [pg_bigm](https://github.com/pgbigm/pg_bigm)、[PGroonga](https://github.com/pgroonga/pgroonga)、[pgvector](https://github.com/pgvector/pgvector) | 先 ACL 过滤，原生 PostgreSQL 为回退 | 评估，不设为默认依赖 |
| webhook worker | [graphile/worker](https://github.com/graphile/worker) | 任务只能拿到受限 webhook 上下文 | 优先评估，避免重复造队列 |
| 观测 | [OpenTelemetry JS](https://github.com/open-telemetry/opentelemetry-js) | span 禁止写入令牌和正文 | 优先复用标准协议 |
| REST 类型 | [openapi-typescript](https://github.com/openapi-ts/openapi-typescript) | 只生成版本化合同客户端 | v1.3 评估 |
| 结构化编辑 | [Tiptap](https://github.com/ueberdosis/tiptap)、ProseMirror | 转换必须可回滚并保留 MDX | v2.0 评估 |
| 实时协作 | [Yjs](https://github.com/yjs/yjs)、[Hocuspocus](https://github.com/ueberdosis/hocuspocus) | 不能替代 revision 和 ACL | 页面评审稳定后再评估 |

许可证和维护状态需在实际采用时按具体版本再次核对。此表是评估入口，不是依赖承诺。

## 跨版本质量门槛

- 每个新读写表面都必须通过 principal、空间、页面、路径前缀交集测试。
- 任何重命名、移动、权限修改和格式转换都保留稳定 page ID 和可回滚 revision。
- PGlite、PostgreSQL 19 和 Docker Compose 继续作为验证目标，除非发布说明明确替换。
- OAuth/MCP、REST、导入导出和 webhook 的合同变更必须版本化并提供迁移说明。
- 发布前必须完成类型检查、单元测试、端点验证、浏览器关键流程和部署 smoke。
- 任何开源复用都不能隐藏权限判断、破坏审计，或把核心数据发送到外部服务。
