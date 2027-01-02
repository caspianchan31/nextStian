# MCP 工具、资源与提示词

[English](mcp-tools.md) · 回到 [README](../../README.zh-CN.md)

2027-01-01 从 README 挪到这里。工具列表与 `lib/mcp/server.ts` 一致。

## 21 个 MCP 工具清单（含 Resources 与 Prompts）

端点：**`POST /api/mcp`**（Streamable HTTP JSON-RPC）· 鉴权：**`Authorization: Bearer sk_doc_...`**

**多空间 Key 写入与路径规则：**
- 每枚 API Key 均显式绑定 `spaceIds`（默认 `['space_main']`）与绑定空间的 `pathPrefixes`，实际权限实时按 `Key 授权 ∩ 创建人空间角色` 计算。
- 空间开启 `allow_mcp_write = false` 后，API Key 无论通过 MCP 还是 REST 均禁止写入，MCP 只读与人类网页编辑不受影响。
- 新签发的 API Key 默认 `write_mode = 'propose'`，需要立即写入的 Key 签发时传 `writeMode: 'direct'`；v2.9 之前签发的 Key 保持原有写入方式。Key 为 `write_mode = 'propose'`（`writeMode: 'propose'`）时，仅允许经 `/api/mcp` 提交内容提案（`create_doc`、`patch_section`、`replace_doc`、`update_frontmatter`、`batch_write` 自动转为待审提案进入 `/proposals` 队列而不改动线上正文）；破坏性 MCP 操作（`move_doc`、`reorder_tree`、`delete_doc`、`restore_revision`）、REST 写接口（`/api/admin/doc`）与附件删除/恢复均返回 `403`。可以上传图片，图片等提案审核（单张不超过 5 MiB，每个 Key 同时最多 20 张、共 50 MiB 待审）；引用它的提案批准后随页面发布，被驳回或一直没用上的会移入附件回收站。
- 直写白名单（v2.11）：`propose` 模式的 API Key、OAuth 授权和配对码授权可以调用 `request_direct_write`，为一个目录（含子目录，不含同名前缀的相邻目录）或一个页面（按页面 ID 跟随）申请直写。凭据负责人批准 1、7 或 30 天后，范围内的 `create_doc`、`patch_section`、`replace_doc`、`update_frontmatter` 经 MCP 直接写入；`batch_write` 只有每一项都在范围内才直写。白名单不扩大凭据原有的空间、路径前缀、权限项和页面权限，结构类工具仍返回 `403`。条目到期或被删、凭据撤销或收窄、Key 转交后立即失效。写入转为提案时，回执的 `note` 说明原因。应用申请时就选了 `write_mode=propose` 的授权不能使用，需要重新授权。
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
| `write` | `request_direct_write` | 请凭据负责人允许 `propose` 模式凭据直接写一个目录或一个页面。传 `space`、`folder` 和 `path` 二选一，以及 `reason`。重复调用返回待处理或已生效的条目；24 小时内被拒绝过的范围返回错误。 |
| `tree` | `move_doc` | 在同一空间内原子移动或重命名文档并保留完整修订历史。旧的 `{ from, to }` 路径调用继续兼容，也可传可选 `parentId` 选择父页面，传 `null` 表示空间根目录。使用 `parentId` 时目标路径由父页面加被移动页面名称生成，子树同步跟随新目录；移动目录首页 `index` 会搬动整个目录。移动到自身或后代返回 `400`，源页面或父页面不存在/无权时统一返回 `404`，子树里有你无权移动的页面返回 `403`，目标已占用返回 `409`。移动会让更多人或 API Key 读到页面时返回 `409 confirmation_required`，带 `confirmWiderAccess: true` 重试后才执行（MCP 与 `PATCH /api/admin/doc`）。 |
| `tree` | `reorder_tree` | 更新指定目录的导航排序（`folder_meta` / `meta.json` 结构），支持可选 `expectedVersion` 校验。 |
| `delete` | `delete_doc` | 软删除文档，后续仍可通过 `restore_revision` 找回。还有子页面时返回 `409 has_children`。 |
| `admin` | `restore_revision` | 将文档（含已软删文档）原子恢复为新的历史版本。 |

**MCP Resources 与内置 Prompts（需 `read` 权限）：**
- **Resources（`nextstian://<space>/<path>`）**：通过资源模板 `nextstian://{space}/{+path}` 枚举与读取受权限和路径前缀保护的 Markdown/MDX 文档。
- **内置 Prompts**：`review_document`（审校技术准确性、MDX/KaTeX/Mermaid/OpenAPI 合规性与站内链接）、`draft_section_patch`（基于 `expectedVersion` 乐观锁起草单节改稿载荷）、`summarize_space_overview`（汇总授权空间目录树与近期更新动态）。越权或隐藏空间/文档统一返回无侧信道的 `ResourceNotFound`（`Document or space not found`）。

## v1.0 API compatibility notice

This user-approved breaking change makes `expectedVersion` required for existing-document `patch_section`, `replace_doc`, and batch `patch_section` / `replace_doc` / `replace` / `update_frontmatter` operations. Missing values are rejected before the transaction begins, so a batch never partially writes. Stale values return `version_conflict` and roll back the entire batch.

Callers must read the document first, copy its integer `version` into each existing-document operation's `expectedVersion`, and re-read before retrying after `version_conflict`. `create_doc` / `create` remain unchanged. The standalone `update_frontmatter` tool remains optional. The Playground templates include the required field.
