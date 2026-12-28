> 历史参考，不是规则。记录于 2026-12-28，模型：未知。

# issue #5 并行开发批次

## issue 来源

- 仓库：`https://github.com/caspianchan31/nextStian.git`
- 开放 issue：[#5 Roadmap v0.6–v1.0 后续版本规划](https://github.com/caspianchan31/nextStian/issues/5)
- Plane 工作区 `yushen` 中没有对应的 nextStian 项目，因此使用 GitHub 开放 issue 数据。
- issue 没有声明 `blocked_by` 或 `depends_on` 关系，依赖计划脚本生成单一 wave 0。

## 本批次拆分

1. `codex/issue-5-human-pages`
   负责 v0.6 的最近页面、收藏、面包屑和目录折叠状态持久化。实现文件独占 `components/app-shell.tsx` 和新的页面偏好模块，不改测试目录。
2. `codex/issue-5-mobile-tests`
   负责 v0.6 页面动作、移动端新建、标题描述保存、路径同步、版本冲突和权限门禁测试。只改 `tests/`。
3. `codex/issue-5-ops-audit`
   负责 v0.7 的第一批生产运维能力，新增独立 liveness 和 readiness 路由。避免修改页面编辑器和目录文件。

## 收口条件

- 每个 agent 使用独立 worktree，完成后回报分支、commit、测试和风险。
- 主代理逐支检查 diff，确认无共享文件冲突后再合并。
- 合并后在 155 服务器重跑类型检查、受影响测试、`npm run verify` 和双域名健康检查。
- issue 本身保持开放，不评论、关闭或推送远端。

## 后续规划补充

- 用户要求优先复用 GitHub 上已有的开源代码，后续计划已加入 Better Auth、panva/openid-client、graphile/worker、OpenTelemetry JS、Tiptap、PGroonga、pg_bigm 和 openapi-typescript 的评估入口。
- 采用任何候选项目之前，需要核对许可证、维护活跃度、安全公告、Node 22/Next 16 兼容性、PGlite/PostgreSQL 19 兼容性和迁移成本。
- 当前本地批次包含 `1d80372` 的 v0.6 页面基础和 `ebe8bd4` 的 v0.7 健康检查。它们尚未推送到远端，后续偏好数据、最近页面、收藏、面包屑和目录状态持久化应在此基线上继续，不重复实现已有页面动作。
- 健康检查和编辑器专项测试共 9 项通过，类型检查通过。全量测试仍有 3 个 Webhook 集成测试受当前沙箱 `listen EPERM` 环境限制，需在 CI 或真实部署环境复跑。

## 当前批次收口

- 已合并页面动作 REST 合同测试，覆盖扩展名保留、旧版本冲突、只读 Key 拒绝和软删除。
- 已合并最近页面、收藏、面包屑和目录折叠状态持久化。偏好保存在浏览器本地，不改变数据库或 MCP 契约。
- 已合并 liveness 和 readiness 路由。readiness 执行数据库初始化与 `SELECT 1`，失败返回 503 安全错误码。
- 收口阶段修正了重命名或移动后的完整路径同步，并移除了 readiness 日志中的底层错误内容。

## v0.6 最终验收补充

- 页面附件采用可选 `documentId` 绑定页面的兼容方案。绑定页面的资产沿页面祖先链执行 `read`、`edit` 和 `manage` ACL，历史空间级资产保持 `NULL` 绑定并继续使用空间 RBAC。
- HTTP 资产接口和 MCP 资产工具已支持页面参数，编辑器现有资产抽屉仍是空间级调用，页面内上传控件后续需要显式传入 `documentId`。
- 155 服务器验证使用镜像 `nextstian:0.5.0-issue5-page-assets-20261228`。类型检查、附件/MCP 46 项、其余 issue #5 定向 106 项和 `npm run verify` 25/25 均通过。测试与正式环境健康端点均为 200，迁移列已在两套数据库存在。
- 这行属于 v0.6 阶段记录。后续实施记录已补充 v0.7 到 v1.0 的完成切片，Import 仍保持 Owner/Admin 的空间治理操作。

## v0.7 到 v1.0 实施记录

- v0.7 选择先落地结构化审计日志，而不是引入外部任务平台。日志按空间隔离，管理员读取时使用游标分页，事件写入失败不会阻断已完成的业务操作。
- v0.8 先落地登录设备管理，保留现有邀请制本地登录和 Better Auth。设备列表只返回时间、IP、User-Agent 摘要和当前标记，撤销通过 session ID 完成，服务端不暴露 token。
- v0.9 复用现有 ACL 过滤后的搜索结果，增加分页对象和 `totalIsExact` 标记，旧搜索客户端继续获得数组响应。没有引入外部搜索服务或向量数据库。
- v1.0 先冻结稳定平台契约，发布 `/api/v1/meta` 和按稳定页面 ID 读写的 `/api/v1/pages` API。页面 API 复用现有版本冲突、空间角色、路径前缀和页面祖先 ACL。
- v0.8 另加入管理员配置的 OIDC discovery、PKCE 和可选自动注册。默认保持邀请制，配置不完整或非 HTTPS discovery 会直接拒绝启动配置。
- v0.7 追加持久化 Webhook outbox，失败投递按退避重试，worker 使用短租约避免重复处理，达到上限后保留 dead-letter 状态。
- v0.8 进一步加入组到空间角色映射，格式为 `group=space-slug:viewer|editor|admin`，并保留手工成员关系。
- v0.9 增加应用层中日韩 Unicode 双字召回，保持 PGlite 兼容，仍未引入 pgvector。
- 155 最终镜像为 `nextstian:0.5.0-issue5-final5-20261228`。类型检查、最新 42 项串行回归、Webhook/outbox 新增 11 项、此前串行定向回归 131 项和 `npm run verify` 25/25 通过，测试和正式环境均健康。v1/meta 的端点地址按代理域名动态生成，OIDC provider 标识固定为 `oidc`。
- 仍未纳入本轮的范围是 SCIM、pgvector、Tiptap/block editor、slash commands 和扩展 SDK。页面附件客户端抽屉仍需后续显式传入 `documentId`。

## 波次 1 进展

- 继续按三个独立 worktree 并行推进移动端适配、页面 ACL 基础切片和 155 服务器移动端审计。
- 移动端修复已合入 `b5f8783`。页面 ACL 基础和已删除页面隔离已合入 `8268448`、`5733f09`，propose-mode API Key 回归修复已合入 `36100dc`。
- 服务器类型检查、31 项定向测试和 `npm run verify` 25/25 已在 155 通过，双环境已部署镜像 `nextstian:0.5.0-issue5-mobile-acl-20261228`。
- 浏览器 390×844 回归确认抽屉、收藏入口、登录门禁和无横向溢出。
- 本波次的页面父子关系、权限分享 UI、搜索/导出/llms/MCP 全链路 ACL 仍未完成，继续作为后续 issue #5 波次。

## 权限 UI 续接

- 页面权限 UI agent 提交 `f1473d9`，已合入 `9e2a934`。页面目录操作菜单增加「分享与权限」，对话框支持访问模式、授权对象和角色。
- ACL 合同测试 agent 提交 `9630867`，已合入 `3fbd78d`。页面权限测试从 5 项扩展到 8 项，服务器定向测试总数达到 34 项。
- UI 合入后已在 155 重跑类型检查、定向测试、`npm run verify` 和 390×844 浏览器回归，双环境镜像更新为 `nextstian:0.5.0-issue5-mobile-acl-ui-20261228`。
- 本阶段浏览器会话没有注入账号凭据，因此权限对话框的登录后交互由 HTTP 合同测试覆盖。后续可在已有登录会话中补一次真实页面分享操作回归。

## 波次 3：页面层级与 MCP ACL

- 页面层级基础已合入 `b83c228`、`3aa2ce0`、`806bff2`，包括 `parent_id` 迁移、创建子页面、子页面列表、面包屑和 404 合同测试。
- MCP `resources/list` restricted 过滤已合入 `ff48939`，补充了 MCP 回归测试。
- 155 服务器验证为类型检查通过、定向测试 41 项通过、`npm run verify` 25/25 通过，双环境已部署 `nextstian:0.5.0-issue5-hierarchy-mcp-20261228`。
- 本波次明确保留的后续工作是父 ACL 继承的统一门禁、嵌套页面树与子树移动，以及搜索、`llms.txt`、导出、附件、提案审批和 MCP 写入的全链路权限过滤。

## 波次 3 续接：祖先 ACL 收口

- `5c4466d` 接入 `canReadPageChain`，让页面摘要、目录、子页面列表以及读写门禁沿祖先链检查页面可见性。
- `dd1b1f5` 让 MCP `resources/list` 使用同一祖先链过滤。
- `16092e8` 修复服务器构建发现的 `Map` 类型错误。
- 155 服务器类型检查、42 项定向测试和 `npm run verify` 25/25 均通过，双环境已部署 `nextstian:0.5.0-issue5-ancestor-acl2-20261228`。
- 当前仍未实现嵌套页面树 UI、整棵子树移动，以及搜索、`llms.txt`、导出、附件、提案审批和 MCP Tools 写入的完整页面 ACL 链路。

## 波次 3 组合收口

- `ac61b00` 增加目录「新建子页面」入口并把 `parentId` 送入编辑器创建接口。
- `d91fda5` 让阅读源、Fumadocs 页面树和 llms 源复用祖先 ACL 过滤。
- `0be76b6` 覆盖提案列表、详情、审批、驳回和 pending 计数的页面 ACL。
- 155 上 77 项定向测试和 `npm run verify` 25/25 通过，双环境部署镜像 `nextstian:0.5.0-issue5-acl-hierarchy-ui-20261228`。
- 组合部署期间发现并处理 155 磁盘 ENOSPC。仅清理 Docker 缓存、未使用镜像和停止容器，数据卷未动。恢复后双环境健康检查和移动端回归通过。

## 波次 3 最终收口：导出与 source 回归

- `90cac01` 接入导出文档和 `folder_meta` 的祖先 ACL 过滤，`f9d4b12` 修正子页面回归测试使用真实 `parentId`。
- `36ad350` 增加 buildSource、search、llms 的受限祖先回归。
- 155 组合定向测试 105 项通过，完整 verify 25/25 通过，最终双环境镜像为 `nextstian:0.5.0-issue5-export-source-acl2-20261228`。
- 附件仍是空间级模型，Import 仍是空间治理入口，这两项没有伪装成页面 ACL 已完成。

## v0.6 页面层级最终收口

- `29b7d19` 完成子树移动，保持稳定 ID/parentId、版本和 move revision。
- `f2d6742` 重定位深层 `folder_meta` 并合并目标目录排序。
- 155 页面层级 4/4、组合定向 106 项和 `npm run verify` 25/25 均通过，最终镜像 `nextstian:0.5.0-issue5-subtree-meta-20261228`。
- v0.6 核心工作区可交付。附件页面 ACL 仍受当前空间级资产模型限制，Import 继续保持 Owner/Admin 整包治理语义。

## 波次 4：页面层级与权限收口

用户确认要按群蜂模式继续开发，并把知识库层级和权限都对齐到 Notion。当前波次从 `main` 的 `a9a42ee` 开始，使用三个独立 worktree。

1. `codex/issue-5-asset-drawer`
   - 负责 `components/asset-drawer.tsx`、`lib/client/assets.ts` 和附件前端专项测试。
   - 将当前编辑页面的 `documentId` 传入附件列表、上传、删除和 Markdown 引用流程。
   - 复用已经存在的页面祖先 ACL 服务，保持未绑定历史资产兼容。
2. `codex/issue-5-acl-write-audit`
   - 负责 `lib/docs/service.ts`、MCP 写工具和页面 ACL 合同测试。
   - 审计 direct/propose API Key、viewer/editor/manager、restricted 祖先和所有文档写入路径。
   - 修复任何未调用 `assertPageAccess` 的写入入口，不改 UI 或附件文件。
3. `codex/issue-5-hierarchy-tree-ui`
   - 负责 `app/(shell)/layout.tsx`、`components/app-shell.tsx` 和页面树专项测试。
   - 把 `parentId` 页面构造成真正的可展开子页面树，兼容旧 folder 节点和既有路径 URL。
   - 保持收藏、最近打开、页面操作和新建子页面行为，不改 schema、文档服务或 MCP。

### 波次 4 收口条件

- 每个代理必须在自己的分支提交 commit，并回报改动文件、测试命令、结果和剩余风险。
- 主代理逐支检查 diff，确认没有越过文件 ownership 后才 cherry-pick。
- 合并后运行类型检查、受影响专项测试、页面 ACL/层级组合测试和 `npm run verify`。
- 在页面树和页面 ACL合并前，不把 v0.6 页面层级与权限标为最终完成。

### 波次 4 实际结果

- `68231b3` 将编辑器附件抽屉、列表和上传流程绑定到当前页面 `documentId`，保留无页面时的空间级入口。
- `00a3b73` 修复页面附件抽屉对历史 `documentId = NULL` 空间级资产的兼容性，页面范围同时显示旧资产和当前页面资产，其他页面资产继续走页面 ACL 过滤。
- `eee5ccf` 增加客户端页面树投影和侧边栏递归展开，按 `parentId` 挂载子页面，保留旧 folder 节点、URL、收藏、最近打开和页面操作。
- `331c761` 审计 `patchSection`、`updateFrontmatter`、`batchWriteDocs`、`reorderTree`、revision 查询和恢复等写入路径，补齐页面 ACL 及祖先链门禁，并新增 `tests/page-acl-write-audit.test.ts`。
- `8665799` 修复页面结构操作的 API Key scope 映射，让 `tree` scope 可以在继承页面上执行移动/排序，并保留 restricted 页面必须具备 manager grant 的约束。
- 组合回归为 8 个测试文件、82 项通过，追加 scope 回归后定向测试为 5 个文件、61 项通过，`npm run types:check` 和 `npx next build --webpack` 通过。
- `npm run verify` 的 25 项端到端 HTTP/MCP 检查全部通过。
- 直接执行 `npm run build` 的 Turbopack 路径仍受当前环境禁止子进程端口绑定影响，报 `Operation not permitted`。Webpack 构建已成功，说明本批次代码可编译。
- 本地 `.worktrees/` 目录保留群蜂代理 worktree，未纳入提交。页面层级、附件兼容和写入 ACL 已合并到 `main`，尚未推送远端或部署到服务器。

### API Key 重复复制补充

- `c8a094f` 让刚签发的 API Key 在当前页面会话内可以反复复制，密钥列表行提供「复制 Key」入口。
- 明文 token 按用户 ID 命名空间保存在浏览器 localStorage，刷新页面后仍可复制。吊销 Key 和「清除本机 Key」会删除对应缓存，数据库和 API 仍只保存、返回 SHA-256 哈希与 hint。
- 相关回归为 `tests/auth.test.ts`、`tests/proposals.test.ts` 共 43 项通过，类型检查、Webpack 构建和 `npm run verify` 25/25 通过。
