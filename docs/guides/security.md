# 安全边界、路径守卫与版本回滚

## MDX 白名单 AST 沙箱

无论文档来自网页编辑器、ZIP 批量导入还是 AI Agent 的 MCP 写入，落库与渲染前都必须通过 `lib/docs/validate.ts` 的 AST 静态审计：

- **组件白名单**：仅放行 `Callout`、`Cards`、`Card`、`Steps`、`Step`、`Tabs`、`Tab`、`Accordions`、`Accordion` 与 `<OpenAPI />`（与 `openapi` 围栏代码块保持一致），且属性一律限制为带引号的字符串字面量。
- **彻底禁绝代码执行**：`import`、`export`、`{JS 表达式}`、`{注释}`、原始 HTML 标签与危险链接协议（`javascript:`、`data:`、`//`）均直接拒绝。
- **体积与嵌套上限**：单篇文档上限 `256 KiB`、AST 最大嵌套深度 `40` 层、数学公式单篇上限 `250` 个，防御异常输入引发的解析 DoS。

## Path Guard 路径规范化与防穿越

所有文档路径、目录路径与空间 Slug 均经过 `lib/docs/paths.ts` 的集中守卫：

- 拒绝 `..` 与 `.` 目录段、Windows 盘符前缀（如 `C:\...`）与反斜杠 `\`；
- 拒绝 NUL 字节、Unicode 控制字符与双向文本欺骗符（Bidi Override）；
- 拒绝未解码的原始百分号穿越序列与跨空间隐式猜测目录创建；
- 数据库层通过部分唯一索引 `(space_id, lower(path)) WHERE deleted_at IS NULL` 在忽略大小写维度防止同名冲突。

## 历史快照与无损回滚

每一次成功的文档创建、编辑、移动、Proposal 合并与恢复操作，都会在**同一个 PostgreSQL 事务**内追加一条不可变修订记录（`revisions` 表），记录版本号、内容哈希、操作类型、摘要与操作者身份（人类用户或 AI Agent Key）。回滚本身也会生成新的递增版本，绝不改写既有历史。

**步骤 1**

在网页端进入在线编辑页（`/edit/<space>`）并选择目标文档。

**步骤 2**

查看右侧的修订时间轴，对比人类成员与各 AI Agent Key 的历次变更摘要与时间戳。

**步骤 3**

在历史版本上点击 **回滚**，再点 **确认回滚**（或由具备 `admin` 权限的 Key 调用 MCP `restore_revision`），即可原子恢复为最新版本。

## 软删除保护

调用 `delete_doc` 或在编辑器删除文档时，系统仅在数据库写入 `deleted_at` 时间戳并将其移出阅读树与检索索引，**完整保留全部历史修订快照**。管理员随时可通过 `restore_revision` 或编辑页将误删文档完整找回。
