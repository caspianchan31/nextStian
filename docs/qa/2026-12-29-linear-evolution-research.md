# Linear 功能演进调研

调研日期：2026-12-29  
范围：研究 Linear 的 projects、issues、cycles、views、workflows、initiatives，并评估其在 NextStian 中的渐进式落地方式。  
资料优先级：Linear 官方文档。本文是本地独立调研报告，不代表已经实现或已经上线的功能。

## 1. 结论摘要

NextStian 可以借鉴 Linear 的工作模型，但不应把现有文档改造成任务卡。当前系统已经有 `spaces`、可嵌套的 `documents`、页面级 `document_permissions` 和面向 MCP 写入的 `proposals`。这些能力适合作为知识库和变更审批层。Linear 风格的项目管理能力应增加独立的工作项模型，再通过稳定 ID 与文档、提案、审计记录和部署结果建立关联。

推荐的最小演进顺序如下。

1. 先建立工作项注册表，支持需求、缺陷、开发任务三种类型，提供状态、负责人、优先级、链接文档和审计记录。
2. 再加入项目和保存视图，让用户可以用列表、看板、表格查看同一批工作项。
3. 加入周期，支持按时间盒安排工作和回顾完成率。
4. 把状态机和团队级流程做成可配置工作流。
5. 最后加入跨项目的 initiatives，用于产品目标和路线图汇总。

## 2. Linear 官方模型

### 2.1 Issues

Linear 将 issue 作为团队需要跟踪的基本工作单元，可以表示缺陷、功能、后续任务或内部请求。每个 issue 属于单个 team，必须有标题和状态，并可关联负责人、项目、cycle、标签、优先级和讨论。创建阶段支持快捷键和模板，适合把“捕获需求”做成低摩擦入口。

来源：[Issues – Linear Docs](https://linear.app/docs/creating-issues)、[Concepts – Linear Docs](https://linear.app/docs/conceptual-model)

对 NextStian 的启示：需求不应要求用户先理解文件路径。快速创建时只需要标题、类型和状态，项目、周期、页面链接等字段可以稍后补充。

### 2.2 Projects

Project 用来围绕一个结果或计划完成时间聚合 issues，可以跨多个 team。官方项目页面强调 lead、状态、概览、进度和目标时间。项目允许没有完成日期，但官方建议尽量有清晰的开始和结束范围，时间精度可以从年、半年、季度、月到具体日期逐步收敛。

来源：[Projects – Linear Docs](https://linear.app/docs/projects)

对 NextStian 的启示：项目是“结果容器”，文档是项目上下文。项目应该持有目标、负责人、状态和日期，关联多个工作项及文档，不要把一个 MDX 文件同时当作项目、需求和任务。

### 2.3 Cycles

Cycle 是团队完成预定义工作集合的时间盒，类似 sprint，但不绑定发布版本。启用后系统会自动创建后续 cycle，周期按重复计划生成，长度可配置为 1 到 8 周。Cycle 的价值在于计划节奏和复盘，不是替代项目或发布管理。

来源：[Cycles – Linear Docs](https://linear.app/docs/use-cycles)

对 NextStian 的启示：第一阶段只需支持一个空间的周期、开始时间、结束时间和工作项归属。不要在没有工作项和状态数据时先做复杂燃尽图。

### 2.4 Views

Custom View 是对 issue、project 或 initiative 的持久化过滤视图。用户可以从筛选后的列表或看板保存视图，也可以分享、收藏和复用。视图本身不复制工作项，而是保存过滤条件、分组、排序和显示方式。项目内也可以挂载只展示该项目 issue 子集的视图。

来源：[Custom Views – Linear Docs](https://linear.app/docs/custom-views)、[Projects – Linear Docs](https://linear.app/docs/projects)

对 NextStian 的启示：视图必须是同一数据集的查询结果，避免“需求列表、开发列表、发布列表”各自维护一份内容。保存视图时需要明确作用域和权限，跨空间视图应受页面和空间 ACL 共同限制。

### 2.5 Workflows

Linear 的 workflow 是按 team 定义的有序 issue 状态集合。状态会出现在列表分组和看板列中，默认提供一套流程，团队可以在设置中定制。官方概念模型还将 triage 描述为对新工作进行澄清、分派、设优先级和决定下一状态的过程。

来源：[Concepts – Linear Docs](https://linear.app/docs/conceptual-model)

对 NextStian 的启示：状态值、状态顺序和状态类别应配置化。产品不应把 `todo / doing / done` 写死在界面里，也不应让每个页面自行定义一套互不兼容的状态。

### 2.6 Initiatives

Initiative 在 workspace 层聚合围绕同一公司目标的多个项目，用状态、优先级和标签跟踪路线图进展。它提供高层目标视图，帮助领导或产品负责人查看目标及项目进度，不替代项目视图。官方特别区分了 initiative 的“有意选择的一组项目”和基于过滤条件自动收集的 project view。

来源：[Initiatives – Linear Docs](https://linear.app/docs/initiatives)

对 NextStian 的启示：initiative 应晚于项目和视图。没有稳定的项目状态和进度时，先做 initiative 只会增加一层空壳导航。

## 3. NextStian 当前基础与差距

| 当前能力 | 可复用点 | 需要补充的部分 |
| --- | --- | --- |
| `spaces` | 可作为权限和协作边界 | 需要决定工作项是 space 级还是跨 space 级 |
| `documents` | 有稳定 ID、`parentId`、路径、标题、内容、版本和更新时间 | 不能同时承担 issue、project 和 initiative 的结构化字段 |
| `document_permissions` | 已支持页面级授权，可继续作为文档上下文访问控制 | 工作项列表和汇总结果也要逐条过滤可见文档 |
| `proposals` | 已有 MCP 写入、审批、合并版本和审计入口 | 需要增加工作项链接，形成“需求到实现”的可追踪链路 |
| 审计与 revisions | 能记录内容修改和版本 | 需要补充工作项状态变更、负责人变更和同步冲突事件 |

当前缺少独立的 `issues`、`projects`、`cycles`、`views`、`workflow_states` 和 `initiatives` 实体。建议新增表，而不是把这些字段塞进 `documents.frontmatter`。frontmatter 可以用于轻量展示或外部导入，但不能作为权限、筛选、排序和并发更新的唯一数据源。

## 4. 推荐数据模型映射

### 4.1 工作项（Issue）

建议表名 `work_items`，字段至少包括：

- `id`：稳定 ID，支持短号或可读 key。
- `space_id`：默认归属空间。
- `type`：`requirement`、`bug`、`task`、`change` 等。
- `title`、`description`、`status_id`、`priority`、`assignee_id`。
- `project_id`、`cycle_id`、`parent_id`、`labels`。
- `source_document_id`：需求或方案的主文档。
- `linked_document_ids`：设计、决策、验收等相关页面。
- `proposal_id`、`deployment_id`：可选的实现和部署关联。
- `created_at`、`updated_at`、`completed_at`、`archived_at`。

文档与工作项是多对多关系。一个文档可以说明多个工作项，一个工作项也可以链接多个设计和验收页面。

### 4.2 项目（Project）

建议字段包括 `id`、`space_id`、`name`、`summary`、`status_id`、`lead_id`、`start_date`、`target_date`、`initiative_id`、`source_document_id` 和进度计算字段。进度应从关联工作项实时计算，并保留人工备注，不直接复制为不可追踪的数字。

### 4.3 周期（Cycle）

建议字段包括 `id`、`space_id`、`name`、`start_at`、`end_at`、`sequence`、`status`、`capacity`。MVP 可不做自动排期，仅支持创建、结束和工作项归属。后续再增加重复计划和 cooldown。

### 4.4 视图（View）

建议存储 `scope_type`、`scope_id`、`entity_type`、`filters`、`group_by`、`sort_by`、`display_mode`、`visibility` 和 `owner_id`。`filters` 需要版本化并做 schema 校验，避免前端自由拼接 SQL。读取视图时先取工作项，再执行空间、页面和成员 ACL 过滤。

### 4.5 工作流（Workflow）

建议拆成 `workflows` 与 `workflow_states`。状态至少有 `category`（backlog、started、completed、canceled）、名称、颜色、顺序和是否允许进入。状态迁移需要记录操作者和时间，后续再增加按角色限制的 transition policy。

### 4.6 目标（Initiative）

建议字段包括 `id`、`space_id` 或 workspace 作用域、`name`、`objective`、`status_id`、`priority`、`owner_id`、`start_date`、`target_date`。项目到 initiative 是多对一或多对多时要先定规则。MVP 采用一个项目最多归属一个 initiative，避免初期进度口径不一致。

## 5. 与文档和开发双向同步

目标是让“需求文档、开发工作项、验收结果”共享一个稳定 ID，而不是同步标题文本。

### 推荐同步字段

| 方向 | 可同步字段 | 处理方式 |
| --- | --- | --- |
 | 文档 → 工作项 | 标题、背景、验收标准、优先级、目标日期、关联项目 | 用户点击“创建工作项”或明确标记后同步 |
 | 工作项 → 文档 | 状态、负责人、进度、阻塞原因、部署链接、完成时间 | 在文档中显示只读摘要，可点击回工作项 |
 | 提案 → 工作项 | 提案状态、审阅意见、合并版本 | 关联 proposal ID，不能只靠标题匹配 |
 | 部署 → 工作项 | 环境、版本、验证结果、回滚状态 | 作为事件或部署记录追加，不覆盖需求原文 |

### 冲突与权限

- 每个字段设置来源。需求正文由文档负责，状态和负责人由工作项负责，部署结果由部署记录负责。
- 标题改名可以按用户明确操作同步，避免编辑文档标题时悄悄重命名文件路径。
- 发生双方同时编辑时保留变更事件，给出差异和人工解决入口，不静默覆盖。
- 读取文档摘要时同时检查 space role 和 page-level `document_permissions`。无权访问正文时，只显示工作项本身允许展示的最小字段。
- MCP 写入遵循当前 `proposals` 审批策略，Agent 默认提案，拥有 write 权限且用户选择直写时才落盘。

## 6. 渐进式路线图

### V1.1 工作项基础

- 增加 `work_items`、状态、负责人、优先级和文档链接。
- 提供快速创建、批量状态更新、详情侧栏和活动记录。
- 将 issue #5、文档需求、开发任务统一映射到稳定工作项 ID。
- 验收：能从文档创建工作项，工作项状态能回显到文档，ACL 不泄露不可见页面。

### V1.2 Projects + Views

- 增加项目、项目详情、项目内工作项列表。
- 支持列表、看板、表格三种显示模式。
- 保存过滤、排序、分组和显示模式，视图不复制工作项。
- 验收：同一工作项在多个视图中状态一致，跨空间视图按权限过滤。

### V1.3 Cycles

- 支持创建周期、设置起止日期、将工作项加入周期和周期复盘。
- 先做完成率、未完成项和 scope 变化，暂不承诺预测日期。
- 验收：周期结束时未完成项有明确去向，不自动丢失或隐式改状态。

### V1.4 Workflows

- 支持空间或团队级状态集合、顺序、类别和简单迁移限制。
- 为新空间提供默认工作流，可从模板复制。
- 将 triage、提案审批和部署验证接入状态事件。
- 验收：状态变更可审计，非法迁移有清晰错误提示。

### V1.5 / V2.0 Initiatives

- 在已有项目进度稳定后增加目标、负责人、优先级和路线图视图。
- 允许项目汇总到 initiative，显示项目状态分布和风险。
- 验收：initiative 的进度可以追溯到项目和工作项，不出现手工数字与实际状态冲突。

## 7. 开源复用建议

实现时优先复用成熟开源组件并保留许可证记录，不复制 Linear 的专有界面或代码。

- **拖拽看板**：`dnd-kit`，用于工作项跨状态移动。
- **富文本与文档编辑**：现有 MDX 编辑器继续使用。需要结构化块编辑时评估 `Tiptap`/`ProseMirror`。
- **协同编辑**：仅在确认多人同时编辑是硬需求后评估 `Yjs`，避免提前引入同步复杂度。
- **表格和虚拟列表**：`TanStack Table`、`TanStack Virtual`，用于大列表、筛选和列配置。
- **查询与缓存**：沿用当前 Next.js/数据库访问层，先实现服务端过滤和分页，再考虑客户端缓存。
- **异步同步**：已有 webhook/outbox 能力可用于同步事件。只有在需要重试编排、定时任务或长事务时，再评估 `BullMQ`、`Trigger.dev` 或 `Temporal`。

所有组件使用前应检查许可证、维护状态、包体积和与当前 Next.js 版本的兼容性，并把选型写入决策记录。

## 8. 用户体验和验收重点

1. 创建入口默认只问“要做什么”，标题、类型和状态足够完成第一次保存。
2. 项目名称、文档标题和文件路径分开处理。文档标题改名不应强制用户理解路径规则，用户明确选择同步文件名时才改路径。
3. 工作项详情采用侧栏，保留上下文，支持快捷键创建和键盘切换状态。
4. 所有列表支持空状态引导、保存视图和最近使用视图，避免用户重复设置同一筛选器。
5. 权限提示要说明是空间权限还是页面权限导致不可见，不能只显示“无权访问”。
6. Agent 接入提供 MCP 工具说明、最小权限 Key、示例请求和 dry-run 结果。写入动作默认走 proposal，直写要显示目标空间、页面和权限范围。
7. 进度指标必须可追溯到工作项和事件。任何手工调整都应留下原因和操作者。

## 9. 不应在第一阶段做的事情

- 不把 `documents.frontmatter` 当作完整任务数据库。
- 不先做复杂预测、资源容量和跨组织财务字段。
- 不先做 initiative 层级和多层 portfolio。
- 不复制 Linear UI 的视觉实现或私有代码。
- 不用标题、路径或模糊匹配作为跨系统同步主键。

