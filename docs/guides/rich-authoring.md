# 技术写作增强（MDX、Mermaid、KaTeX 与 OpenAPI）

## 白名单 MDX 交互组件

NextStian 在服务端使用自定义白名单 AST 校验器（`lib/docs/validate.ts`），**禁止**任何 `import`、`export`、原始 HTML 或 `{JS 表达式}`，仅开放以下经过安全审计的 Fumadocs 组件，且所有属性必须为**纯字符串字面量**：

| 组件 | 允许的字符串属性 | 说明 |
| --- | --- | --- |
| `Callout` | `title`、`type` | 单色克制提示框（`info` / `warn` / `error`） |
| `Cards` / `Card` | `title`、`href`、`description` | 双列能力跳转 Bento 卡片 |
| `Steps` / `Step` | 无属性 | 编号分步操作流 |
| `Tabs` / `Tab` | `items`、`defaultValue`、`groupId` / `value` | 多语言或双模式切换标签（`items` 用逗号分隔） |
| `Accordions` / `Accordion` | `type` / `title`、`id`、`value` | 可折叠 FAQ 与深度说明 |
| `OpenAPI` | `title`、`defaultExpanded`、`spec` | 原生交互式 OpenAPI 3.0 / 3.1 接口卡片（与 `openapi` 围栏代码块等价） |

> **书写避坑提示**
>
> 在正文中提到 `<space>`、`{id}` 或 `$NEXTSTIAN_API_KEY` 等符号时，请用反引号包裹为行内代码，避免被 MDX 解析器识别为未声明 JSX 标签、JS 表达式或数学公式边界。

## 双模 Mermaid 架构图（严格沙箱）

使用标准 `mermaid` 围栏代码块即可绘制流程图、时序图与状态机。客户端渲染器强制启用 `securityLevel: 'strict'` 与 `htmlLabels: false` 防止脚本注入，并自动同步浅色陶瓷与黑曜石深色主题，同时提供复制源码与全屏缩放灯箱：

```mermaid
sequenceDiagram
  participant Author as 人类 / AI Agent
  participant Guard as MDX AST 校验器
  participant DB as PostgreSQL 19
  participant UI as Fumadocs 渲染器

  Author->>Guard: 提交 Markdown / MDX 内容
  Guard-->>Author: 拒绝 import / raw HTML / 表达式
  Guard->>DB: 事务写入正文 + 修订快照
  DB->>UI: 读取最新版本并渲染 Mermaid / KaTeX / OpenAPI
```

## 服务端 KaTeX 数学公式（Pandoc 严格模式）

NextStian 通过共享的 `remarkStrictMath` 插件在校验期与服务端渲染期一致解析数学公式，渲染时强制 `trust: false`（杜绝 LaTeX 宏触发 HTML/JS 注入），单篇文档上限为 250 个公式表达式以防 DoS。

- **行内公式**：遵循 Pandoc `tex_math_dollars` 规则，起止 `$` 与内容紧贴（如二分检索复杂度 $O(\log n)$、边界条件 $i < n$、版本递增 $v_{k+1} = v_k + 1$），从而不误伤正常货币金额 `$100` 与环境变量。
- **块级公式**：使用独立成行的 `$$` 包裹，长公式在移动端自动支持横向平滑滚动而不撑破版心：

$$
\mathrm{EffectiveScopes}(k, s) =
\begin{cases}
\varnothing & \text{if } s \notin \mathrm{Spaces}(k) \\
\big(\mathrm{Scopes}(k) \cap \mathrm{RoleScopes}(\mathrm{Creator}(k), s)\big) \cap \{\mathrm{read}\} & \text{if } \neg \mathrm{allowMcpWrite}(s) \\
\mathrm{Scopes}(k) \cap \mathrm{RoleScopes}(\mathrm{Creator}(k), s) & \text{otherwise}
\end{cases}
$$

## 内联 OpenAPI 交互接口卡片

使用 `openapi` 围栏代码块（或白名单组件 `<OpenAPI />`）即可在文档中嵌入原生 **OpenAPI 3.0 / 3.1**（支持 YAML 或 JSON）接口参考卡片，无需引入臃肿的第三方 Swagger UI 包，支持一键复制 `curl`、参数细线表与 JSON 响应示例：

- **零远程拉取（零 SSRF）**：仅解析内联定义与本地 `#/components/...` 指针，绝不请求远程 `$ref` URL；
- **防 YAML 炸弹与配额保护**：解析限制别名展开上限、schema 遍历总节点预算（`32,768`）、单块规范化输出总字节预算（`1 MiB`，涵盖 curl、类型、枚举、描述、URL 和路径）与整篇文档 HTML 放大后预算（`16 MiB`，超限立即拒绝）、每个操作最多 `50` 个响应、最多 `20` 个服务器、单块最大 `64 KiB`、单篇最多 `10` 个块、最多 `100` 个操作节点；
- **纯 React 安全渲染**：绝不使用 `dangerouslySetInnerHTML`。
- **大规范分批渲染**：整篇的服务端 HTML 超过约 `4 MiB` 时，其余端点由浏览器继续渲染（需启用 JavaScript）。Markdown 原文与 `/llms-full.txt` 始终包含完整规范。

```yaml
openapi: 3.1.0
info:
  title: NextStian MCP Batch Endpoint
  version: 0.5.0
paths:
  /api/mcp:
    post:
      summary: 调用 Streamable HTTP MCP 工具（示例：batch_write）
      description: 携带 Bearer Scoped API Key 向 NextStian MCP 服务端发送 JSON-RPC 2.0 工具调用请求。
      parameters:
        - name: Authorization
          in: header
          required: true
          description: 格式为 Bearer sk_doc_... 的用户绑定 API Key
          schema:
            type: string
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [jsonrpc, id, method, params]
              properties:
                jsonrpc:
                  type: string
                id:
                  type: integer
                method:
                  type: string
                params:
                  type: object
      responses:
        '200':
          description: JSON-RPC 2.0 响应结果
          content:
            application/json:
              example:
                ok: true
                mode: direct
                count: 2
                results:
                  - index: 0
                    action: create
                    space: main
                    path: guides/release-notes.mdx
                    version: 1
                  - index: 1
                    action: patch_section
                    space: main
                    path: index.mdx
                    version: 4
        '409':
          description: 乐观锁版本冲突（expectedVersion 与当前版本不匹配，原子批写已整体回滚）
```
