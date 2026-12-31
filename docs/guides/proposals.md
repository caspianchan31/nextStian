# 分级写入与 AI Proposal 审批流

## `direct` 与 `propose` 分级写入模型

在 `/keys` 签发 Scoped API Key 时，你可以为每枚密钥独立指定写入模式（`write_mode`）：

| 模式 | 适用场景 | 允许的写操作 | 线上影响 |
| --- | --- | --- | --- |
| **`direct`（直写）** | 个人知识库、受信任内部 CI 机器人 | 全部已授权的 MCP 与 REST 写入工具 | 校验通过后立即原子写入并生成新版本 |
| **`propose`（仅提议草稿）** | 日常 Coding Agent、外部自动化助手 | 仅限经 `/api/mcp` 调用 `create_doc`、`patch_section`、`replace_doc`、`update_frontmatter`、`batch_write` | 自动创建 `pending` Proposal 进入 `/proposals` 队列，**不修改线上正文** |

> **propose 模式的严格收口**
>
> 处于 `write_mode = 'propose'` 的 API Key 调用任何破坏性或绕过审批的操作——包括 `move_doc`、`reorder_tree`、`delete_doc`、`restore_revision`、`create_asset_upload` 以及 REST 写接口 `/api/admin/doc`——均会被服务端强制返回 `403`。

## Proposal 状态机与乐观锁基线检测

每条 Proposal 在提交时都会锁定目标文档当前的 `baseVersion`（新建文档为 `null`）。人类编辑（空间 `editor` / `admin` / `owner`）在 `/proposals` 并排 Diff 工作台审阅时，系统遵循以下状态机：

```mermaid
stateDiagram-v2
  [*] --> pending: AI Agent 提交变更 (记录 baseVersion)
  pending --> approved: 人类批准且线上版本仍等于 baseVersion
  pending --> stale: 批准时检测到线上版本已递增或目标已删除 (409)
  pending --> rejected: 人类驳回并附审批意见
  stale --> rejected: 人类点击「驳回 / 关闭清理」归档清理
  approved --> [*]
  rejected --> [*]
```

- **防静默覆盖（`409 version_conflict`）**：批准事务内按固定锁顺序（`spaces` → `proposals` → `documents`）复核线上版本；一旦发现文档已被他人修改或删除，先将提案状态持久化为 `stale` 再返回 `409`，绝不覆盖最新线上内容。
- **过期提案清理**：处于 `stale` 状态的提案会持续禁用「批准并合并」按钮，但开放「驳回 / 关闭清理」与审批备注框，便于管理员随时将其归档为 `rejected`，保持审阅队列清爽。
- **双操作者审计追踪**：合并成功后，文档修订历史同时记录审批人（人类用户）与原始提议者（AI Agent Key 名称），完整保留审批意见与基线版本。

### 全部批准

有审批权限的登录用户可在 `/proposals` 点击“全部批准（N）”，一次处理当前空间的全部待审提案（不含已过期和已驳回）。确认框会列出每条提案的目标页面、提交者和摘要。提案按提交时间从新到旧，逐条调用单条审批接口，因此同一页面有多条时合并最新的一条，其余按上面的状态机变为 `stale`。单条失败不影响其他页面，结束后显示批准、过期和失败的条数。如果某个页面最新的提案批准失败，该页面较早的提案保持 `pending` 并计入失败，避免旧稿顶替新稿。批准过程中请停留在本页，离开后尚未处理的提案保持 `pending`。此操作不提供给 API Key 和 MCP。

## Proposal 审批接口参考（OpenAPI）

```yaml
openapi: 3.1.0
info:
  title: NextStian Proposals Review API
  version: 0.5.0
paths:
  /api/admin/proposals/{id}/approve:
    post:
      summary: 批准并合并待审 AI Proposal
      description: 校验乐观锁基线版本，通过后原子写入文档新版本并生成双操作者修订记录；若基准过期则标记为 stale 并返回 409。
      parameters:
        - name: id
          in: path
          required: true
          description: Proposal ID（prop_...）
          schema:
            type: string
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                reviewNote:
                  type: string
      responses:
        '200':
          description: 合并成功，返回已更新提案与新文档版本号
          content:
            application/json:
              example:
                proposal:
                  id: prop_4a7b2c1d8e9f
                  status: approved
                  mergedVersion: 5
                document:
                  spaceSlug: main
                  path: mcp/overview.mdx
                  version: 5
        '409':
          description: 基准版本已过期，提案已自动转为 stale
  /api/admin/proposals/{id}/reject:
    post:
      summary: 驳回待审或过期（stale）提案
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                reviewNote:
                  type: string
      responses:
        '200':
          description: 提案已归档为 rejected
```
