> 历史参考，不是规则。记录于 2026-12-28，模型：未知。

# 后续版本规划决策

## 背景

NextStian 已发布 v0.5.0。当前版本覆盖 MCP 全量读写、提案审批、附件、技术排版、OpenAPI、Outbound Webhooks 和官方手册。工作区里还有一组未提交的人用界面改动，目标是把页面创建和编辑体验向 Notion 的页面组织方式推进。

仓库现有路线图只写了 OIDC、CJK `tsvector` 和可选 `pgvector`，没有写清版本顺序、非目标和验收条件。此次补充把已经确认的人用界面方向放在下一版，并为之后的运维、身份和检索能力划定边界。

用户进一步确认，知识库层级和权限都要向 Notion 靠拢。v0.6 因此先补齐“Space → Page → 子页面”的页面树，以及页面级访问控制，再继续做收藏、最近打开和目录状态。

## 已确认的版本顺序

1. **v0.6 Human Workspace**
   先完成页面父子层级、子页面创建、面包屑、页面级 ACL，再完成快速新建、标题与描述分层编辑、重命名、子树移动、删除、恢复、最近页面、收藏和目录状态持久化。继续使用 MDX 存储、现有 Space 权限、乐观锁和修订历史。
2. **v0.7 Production Operations**
   补齐健康检查、备份恢复、结构化审计和持久化 Webhook 投递。目标是提升自托管实例的可恢复性，不引入托管平台依赖。
3. **v0.8 Identity and Team Interop**
   采用管理员配置的 OIDC Authorization Code + PKCE，加入组到空间角色的映射、账号停用和会话撤销。保留邀请制本地登录作为回退路径，SCIM 暂不承诺。
4. **v0.9 Search and Retrieval**
   先做 PostgreSQL CJK bigram `tsvector` 和可重复的搜索基准，再评估带开关的 `pgvector`。默认不上传正文，也不要求外部模型服务。
5. **v1.0 Stable Platform and Extension Surface**
   在前面版本稳定后，冻结兼容性契约，补齐升级和灾备文档，再决定是否进入 block editor、slash commands、SDK 和扩展点。

## 取舍

- 人用页面组织排在身份和语义检索之前，因为当前已确认的需求和未提交代码都集中在页面创建与编辑。
- Webhook 目前使用进程内 fire-and-forget 投递。持久化 outbox、重试、退避和死信属于运维能力，应在身份互操作之前补齐。
- `pgvector` 不作为默认依赖。先用数据库原生全文检索解决中文和混合语言的基本需求，再由真实语料和性能基准决定是否启用向量检索。
- block editor 和 slash commands 暂不进入 v0.6，避免在 MDX、权限和修订模型尚未验证前重写编辑器数据层。
- 当前文件夹和 `folder_meta` 继续作为 URL、导入导出和 MCP 路径前缀的兼容投影，页面 ID 与父子关系成为网页导航的主模型。
- 页面访问采用 `inherit` 与 `restricted` 两种模式，页面角色先提供 `viewer`、`editor`、`manager`。页面有效权限始终与 Space 角色、API Key scope 和 path prefix 求交集。

## 共同验收要求

- 新增页面、读写、导出、搜索和身份接口都要通过空间、路径前缀和角色隔离测试。
- PGlite、PostgreSQL 19、Docker Compose 和现有 `npm run verify` 继续作为验证目标。
- 保持现有 MCP 工具、Resources、Prompts、REST 接口以及 Markdown/MDX 导入导出的兼容性。破坏性变更必须升级接口版本并提供迁移说明。
- 页面 ACL 必须在页面、树、搜索、统计、`llms.txt`、内容协商、导出、附件、提案、MCP Tools、Resources 和 Prompts 全链路生效，隐藏页面统一返回 404。
- 当前未提交的 v0.6 页面改动在合并和部署前仍需完成完整测试与真实环境回归。现有沙箱运行 `npm test` 时，3 个需要监听 `127.0.0.1` 的 Webhook 集成测试因环境 `EPERM` 无法启动监听，不能把这次结果当作完整通过。

## 开源复用原则

后续每项基础设施先做一次开源复用评估，记录候选仓库、许可证、维护活跃度、安全风险、运行时兼容性和迁移成本。能通过适配层接入现有权限与存储契约时，优先采用成熟项目。

- OIDC 先评估 [Better Auth](https://github.com/better-auth/better-auth) 的扩展能力，再考虑 [panva/openid-client](https://github.com/panva/openid-client)。
- Webhook 持久化投递先评估 [graphile/worker](https://github.com/graphile/worker)，避免先写一套自定义 worker。
- 指标和链路追踪先评估 [OpenTelemetry JS](https://github.com/open-telemetry/opentelemetry-js)。
- Block editor 先评估 [Tiptap](https://github.com/ueberdosis/tiptap) 及其 Markdown 方案。
- CJK 搜索先对比 [PGroonga](https://github.com/pgroonga/pgroonga)、[pg_bigm](https://github.com/pgbigm/pg_bigm) 和 PostgreSQL 原生方案。扩展许可证不清晰或无法在 PGlite 使用时，不直接作为默认依赖。
- SDK 先评估 [openapi-typescript](https://github.com/openapi-ts/openapi-typescript) 与现有 MCP client 包。

候选项目只代表评估入口，不代表已经决定引入。正式采用前要完成许可证核对、依赖扫描、安全测试和 PGlite/PostgreSQL 19 双引擎验证。
