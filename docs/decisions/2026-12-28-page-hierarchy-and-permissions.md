> 历史参考，不是规则。记录于 2026-12-28，模型：未知。

# 页面层级与页面权限决策

## 现状问题

当前知识库的主要层级是站点、Space、文件夹和文档。权限主要按 Space 角色和 API Key 路径前缀计算。文件夹能表达路径，却不能表达“页面下面还有子页面”，页面也没有独立的分享和访问控制。

这和 Notion 的使用模型有两个明显差异。Notion 的核心对象是可以继续承载子页面的 Page，页面权限也可以单独分享。NextStian 需要把页面作为层级和权限的共同边界。

## 已确认的目标模型

### 页面层级

- Space 继续作为团队空间和权限的第一层边界。
- 每篇文档都视为一个 Page 节点。根页面没有父节点，子页面通过稳定的 `document_id` 指向父页面。
- 页面可以同时拥有正文和子页面。阅读页提供子页面入口、面包屑和新建子页面动作。
- `path` 和 `folder_meta` 继续作为 Markdown/MDX、URL、导入导出和 MCP 路径前缀的兼容投影。网页导航逐步改用页面 ID 和父子关系，不把文件夹继续当作唯一层级模型。
- 现有文件夹先保留为兼容容器。新建页面默认选择根页面或某个父页面，迁移过程不要求一次性重写所有旧路径。
- 页面重命名或移动时保持 `document_id` 不变。包含子页面的移动必须在一个事务内更新整个子树路径、目录排序和修订记录。
- 第一阶段只做嵌套页面和页面树。Block editor、数据库页面和 slash commands 继续放到稳定版本之后。

### 页面权限

- 在 `documents` 旁新增页面访问策略，默认 `inherit`，表示继承 Space 角色。
- 需要隔离时把页面设为 `restricted`，再给用户或后续的组、API Key 授予页面角色。
- 页面角色先保持最小集合 `viewer`、`editor`、`manager`。`manager` 才能修改页面分享、移动或删除页面。
- 子页面默认继承父页面的可见性。祖先不可见时，后代不能通过直链、搜索、`llms.txt`、MCP Resource 或导出绕过祖先。
- 有效权限按交集计算。Space 可见性和成员角色、页面 ACL、API Key scope、API Key path prefix 共同生效。页面 ACL 不能提升创建 API Key 用户原本拥有的权限。
- 站点 Owner 和 Admin 保留现有治理能力，但所有越过页面 ACL 的管理访问都要进入审计事件。

建议的数据表是 `document_permissions`，使用 `space_id + document_id + subject_type + subject_id` 作为唯一键，保存角色、创建者和时间戳。`subject_type` 预留 `user`、`group`、`api_key`，首阶段只开放用户和 API Key，等 OIDC 组同步确定后再启用 group。

## 实施顺序

1. **层级契约**
   给 `documents` 增加父页面关系和迁移约束，补齐树读取、面包屑、子页面创建和子树移动的服务层接口。保留现有路径接口作为兼容层。
2. **页面 ACL 服务**
   集中实现 `canReadPage`、`canEditPage` 和 `canManagePage`，所有文档读取和写入入口只调用这一层，不在 UI 或单个路由里复制判断。
3. **全链路过滤**
   把页面 ACL 接入文档页、树、搜索、统计、`llms.txt`、内容协商、导入导出、附件、提案、MCP Tools、Resources 和 Prompts。隐藏页面统一返回 404，避免侧信道。
4. **人用分享界面**
   在页面操作菜单增加“分享与权限”，支持查看当前继承来源、设置 restricted、添加用户或 API Key、调整 `viewer` / `editor` / `manager`，并显示当前页面的子页面继承状态。
5. **迁移与兼容**
   旧文档全部默认为 `inherit`。旧 MCP 工具继续接受 path，服务端先解析页面 ID 再做 ACL 判断。新页面权限工具可以作为新增 MCP Tools，不能改变现有 20 个工具的必填参数语义。

## 验收矩阵

- 根页面、二级页面和三级页面的树、面包屑、直接链接和子页面创建均正确。
- 页面移动会带着子树一起移动，`document_id`、修订历史、收藏和最近访问记录保持稳定。
- `inherit` 和 `restricted` 两种模式覆盖 Owner、Admin、Editor、Viewer、匿名用户和 API Key。
- 被拒绝的页面在页面、树、搜索、统计、`llms.txt`、导出、附件、提案和 MCP 全部统一 404。
- 页面 `editor` 不能修改 ACL，页面 `manager` 不能越过 Space 和 API Key 的上限。
- 页面 ACL 写入使用乐观锁和审计事件，重复授权幂等，移除授权立即生效。
- PGlite、PostgreSQL 19、Docker smoke、`npm run verify` 和浏览器桌面/移动端场景全部覆盖。

## 开源复用入口

- 目录树拖放先评估 [dnd-kit](https://github.com/clauderic/dnd-kit)，不直接自写拖放传感器和碰撞算法。
- 当前 Fumadocs tree、Markdown/MDX loader 和现有 `folder_meta` 继续复用，页面树只在缺口处增加适配层。
- 页面权限计算优先复用现有 Better Auth principal、Space role 和 API Key 交集逻辑，不引入第二套身份系统。
