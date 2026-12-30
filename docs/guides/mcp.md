# MCP 补充说明

工具清单、权限、路径与多空间规则、客户端配置、插件安装和 `expectedVersion` 兼容说明见 [README](../../README.zh-CN.md#20-个-mcp-工具清单含-resources-与-prompts)。OAuth、API Key 取回与编辑见 [oauth-mcp.md](oauth-mcp.md)。提案模式见 [proposals.md](proposals.md)。

## MCP Resources

- 资源模板是 `nextstian://{space}/{+path}`，MIME 类型为 `text/markdown`，例如 `nextstian://main/index.mdx`。
- `resources/list` 要求 `read` 权限，只列当前主体可读且匹配路径前缀的页面，单次最多 500 条，按空间和路径排序。
- 文档不存在、空间不可见或超出 `pathPrefixes` 时，`resources/read` 和内置 Prompts 统一返回 `ResourceNotFound`（`Document or space not found`）。

## 3 个内置协作 Prompts

具备 `read` 权限的客户端可通过 `prompts/list` 与 `prompts/get` 调起 NextStian 内置的 3 套标准化写作工作流提示词：

| Prompt 名称 | 参数 | 典型用途与联动工具 |
| --- | --- | --- |
| `review_document` | `space?`、`path`、`focus?` | 拉取授权文档元数据、标题大纲与完整源码，引导 LLM 核查技术准确性、结构清晰度、MDX/KaTeX/Mermaid/OpenAPI 语法合规性与站内链接完整性，并建议用 `patch_section`（携带 `expectedVersion`）提交定向修订 |
| `draft_section_patch` | `space?`、`path`、`heading`、`instruction?` | 读取目标章节正文与当前文档版本号，生成严格遵守 `expectedVersion` 乐观锁与 MDX 白名单规范的章节改稿提示词及即用 `patch_section`（或 `batch_write`）载荷模板 |
| `summarize_space_overview` | `space?` | 汇总目标空间内当前主体可见的目录树（按 `pathPrefixes` 严格过滤）与最近更新动态，快速建立知识库上下文并识别文档缺口 |

## `batch_write` 原子批量写入

当 AI Agent 需要一次重构多个关联页面（例如新增功能手册并同步更新首页导航与索引页）时，使用 `batch_write` 可避免半途失败导致文档不一致。

### 核心约束与事务语义

- **操作上限**：单次调用 `operations` 为 `1` 至 `20` 条，支持 `create`、`patch_section`、`replace`、`update_frontmatter` 四种动作。
- **体积上限**：整批合并载荷不超过 `2 MiB`。
- **全前置校验**：提交前对每一条操作预检 NUL 字节、Path Guard、空间写权限、`allow_mcp_write`、`pathPrefixes` 与 MDX 白名单校验。
- **原子回滚（`atomic: true`，默认开启）**：任一条操作触发 `400`、`403`、`404` 或 `409 version_conflict`，整个数据库事务完整回滚——**零部分写入、零半成品提案**。
- **分级写入兼容**：当调用 Key 处于 `write_mode = 'propose'` 时，`batch_write` 同样遵循原子校验并批量创建待审 Proposals，不改动线上正文。

### 调用示例

```json
{
  "space": "main",
  "atomic": true,
  "summary": "同步发布说明与导航索引",
  "operations": [
    {
      "action": "create",
      "path": "guides/release-notes.mdx",
      "title": "发布说明",
      "content": "---\ntitle: 发布说明\n---\n\n## 核心变更\n\n本次更新内容。"
    },
    {
      "action": "patch_section",
      "path": "index.mdx",
      "heading": "手册导航",
      "mode": "append",
      "expectedVersion": 3,
      "content": "\n- 查看 [发布说明](./guides/release-notes)。"
    }
  ]
}
```

## `/llms.txt` 的空间参数与缓存

常用端点和 `curl` 示例见 README。`/llms.txt?space=<slug>` 只返回指定空间的索引，对无权读取的空间返回 `404`。带登录 Cookie 或 `Authorization` 的请求，以及非 `public` 空间的响应，带 `Cache-Control: private, no-store`。
