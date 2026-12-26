<div align="center">

<h1>NextStian</h1>

<p><strong>面向 AI Agent 的高开放度开源文档与知识库平台（全量读写 MCP）</strong></p>

<p>
  基于 <strong>Fumadocs</strong> 与 <strong>Next.js</strong> 原生技术栈 · 16 个分权读写 <strong>MCP</strong> 工具 · 实时 <code>/llms.txt</code> 与内容协商 · 章节级乐观锁与版本回滚 · Apple Liquid Glass 极简界面
</p>

<p>
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="https://github.com/caspianchan31/nextStian/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-18181b?style=flat-square" alt="AGPL-3.0 开源协议" /></a>
  <img src="https://img.shields.io/badge/MCP-Streamable%20HTTP%20%C2%B7%2016%20Tools-16a34a?style=flat-square" alt="16 个 Streamable HTTP MCP 工具" />
  <img src="https://img.shields.io/badge/Fumadocs-17-2563eb?style=flat-square" alt="Fumadocs 17" />
  <img src="https://img.shields.io/badge/Next.js-16%20App%20Router-000000?style=flat-square" alt="Next.js 16 App Router" />
  <img src="https://img.shields.io/badge/AI%20Ready-llms.txt%20%2B%20text%2Fmarkdown-6d28d9?style=flat-square" alt="支持 llms.txt 与 Markdown 内容协商" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=flat-square" alt="需要 Node.js 22 及以上" />
</p>

<p>
  <a href="#为什么做-nextstian">为什么做 NextStian</a> ·
  <a href="#界面实拍">界面实拍</a> ·
  <a href="#16-个-mcp-工具清单">16 个 MCP 工具</a> ·
  <a href="#快速启动">快速启动</a> ·
  <a href="#接入-claude-code-与-cursor">接入 Claude Code / Cursor</a> ·
  <a href="#架构与安全边界">安全模型</a> ·
  <a href="#常见问题-faq">常见问题</a> ·
  <a href="./ROADMAP.md">路线图</a> ·
  <a href="./CONTRIBUTING.md">参与贡献</a>
</p>

</div>

> **NextStian 是什么？**
> **NextStian** 是一个可私有化自托管的开源（**AGPL-3.0**）AI 文档平台与 Markdown/MDX 知识库，基于原生 **Fumadocs** 与 **Next.js App Router** 构建。不同于只开放只读检索的文档站点或强绑定浏览器 OAuth 的传统 Wiki，NextStian 让**人类**（通过融合 Fumadocs 极简骨架与 Apple Liquid Glass 质感的网页工作台）和 **AI Agent**（**Claude Code**、**Cursor**、**Windsurf**、**Codex**）共同读写**同一套磁盘 `content/docs/*.mdx` 文件**——通过 **Streamable HTTP MCP**（`/api/mcp`）开放 16 个细粒度读写/目录/回滚工具，并内置静态 Scoped API Key、路径前缀鉴权、章节级乐观锁与 MDX 安全沙箱。

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/docs-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/docs-light.png" />
    <img src="./docs/assets/docs-light.png" alt="NextStian 开源 AI 文档平台阅读界面实拍，融合 Fumadocs 极简双区骨架与 Apple Liquid Glass 悬浮导航岛，支持浅色与黑曜石深色模式" width="100%" />
  </picture>
  <sub><em>自动跟随你的 GitHub 外观主题切换：浅色陶瓷阅读模式 / 黑曜石深色 Liquid Glass 模式。</em></sub>
</div>

---

## 为什么做 NextStian？

市面上不少宣称「支持 MCP」的开源文档/知识库系统，实际要么**只开放只读 RAG 检索**、要么**把完整 MCP 锁在付费企业版**、要么**绑定 60 分钟过期的浏览器 OAuth 会话**，导致无头 AI Agent 很难长期、稳定地参与文档沉淀。

NextStian 从第一天起就把 **AI Agent 当成一等共创者**，同时保留纯文本 Git 掌控力与极佳的人类阅读体验：

| 对比维度 | NextStian | 传统只读文档站 / RAG 方案 | 浏览器 OAuth 协作型 Wiki |
| :--- | :--- | :--- | :--- |
| **唯一事实来源** | 磁盘纯文件 `content/docs/*.mdx` + `meta.json`（天然适配 Git） | 静态构建产物（改文需重构建） | 数据库富文本黑盒 JSON |
| **MCP 开放度** | **16 个完整读/写/目录/删除/回滚工具**（Streamable HTTP） | 仅只读检索或付费扩展 | 工具粒度粗或仅限读操作 |
| **Agent 鉴权方式** | **静态 Scoped API Key**（`sk_doc_...`）+ 目录前缀白名单 | 多为公开免密只读 | 浏览器 OAuth 频繁过期 |
| **并发防覆盖机制** | **章节级乐观锁（`expectedVersion`）** + 每次写入自动快照 | 不涉及 | 后写直接覆盖前写 |
| **AI 原生入口** | 实时 `/llms.txt`、`/llms-full.txt`、`*.md` 与 `Accept: text/markdown` | 仅构建期静态生成 | 往往需要额外抓取转换 |
| **写入生效速度** | **下次请求实时生效**（页面、检索、`/llms.txt`、MCP 同步刷新） | 需要整站重新构建部署 | 实时 |
| **MDX 安全边界** | **白名单 AST 渲染器**，写进来的内容绝不执行任意 JS/JSX 代码 | 构建期可能执行任意 MDX 代码 | 富文本过滤 |
| **协议与自托管** | **AGPL-3.0**，默认仅监听 `127.0.0.1`，零外部数据库 | 各异 | 常见 BSL / 企业版阉割 |

---

## 界面实拍

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/editor-revisions.png" alt="NextStian 在线三栏 Markdown 和 MDX 编辑器，包含源码、实时预览、乐观锁同步状态与区分人类和 AI Agent 的修订时间轴" />
      <br />
      <strong>在线 MDX 编辑 &amp; 版本回滚</strong> —— 支持源码 / 分栏 / 预览切换、<code>expectedVersion</code> 乐观锁防冲突，以及清晰区分人类与 AI Agent 来源的修订时间轴与一键回滚。
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/mcp-playground.png" alt="NextStian 内置 MCP 实时演练台，可在浏览器直接调用 16 个 Streamable HTTP 工具并查看 HTTP 状态与毫秒耗时" />
      <br />
      <strong>16 工具 MCP 实时演练台</strong> —— 直接在网页向本地 <code>/api/mcp</code> 发起真实 JSON-RPC 调用，实时检查权限、参数校验、HTTP 状态与响应耗时。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/api-keys.png" alt="NextStian Scoped API Key 权限与路径前缀管理后台，带原生 iOS 绿色权限开关与 Claude Code 和 Cursor 接入命令" />
      <br />
      <strong>Scoped API Key 与路径权限治理</strong> —— 按 <code>read</code> / <code>write</code> / <code>tree</code> / <code>delete</code> / <code>admin</code> 与目录前缀签发最小权限密钥，一键生成 Claude Code / Cursor 接入配置。
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/ask-ai.png" alt="NextStian Apple Liquid Glass 风格 Ask AI 悬浮玻璃抽屉，支持本地实时全文检索、章节引用直达与一键复制 Prompt" />
      <br />
      <strong>Liquid Glass Ask AI &amp; ⌘K 面板</strong> —— 不外传任何数据的本地实时全文检索，命中片段支持章节引用直达与一键复制完整 Prompt。
    </td>
  </tr>
</table>

---

## 核心特性

- **遵守 Fumadocs 原生技术栈，写入零构建即时生效**：基于 `fumadocs-core` 与 `fumadocs-ui` 实时读取磁盘 `content/docs/*.mdx` 与 `meta.json`，网页编辑或 MCP 写入后，页面、全文检索、`/llms.txt` 与 `/llms-full.txt` 立刻更新。
- **高开放度 Streamable HTTP MCP 服务（`/api/mcp`）**：基于 `@modelcontextprotocol/server`，一次性开放目录树、大纲、单章读写、全文检索、建文、章节 Patch、Frontmatter 修改、移动排序、软删除与历史回滚共 16 个工具。
- **章节级乐观锁防并发覆盖**：`patch_section` 与 `replace_doc` 强制校验 `expectedVersion`，多人或多 Agent 同时修改时自动返回 `version_conflict` 与最新大纲，避免静默覆盖。
- **人类与 Agent 共存的版本快照体系**：每次网页保存或 MCP 写入都会在 `.nextstian/revisions/` 生成带操作者标识的历史快照，随时预览或回滚任意版本（包括恢复软删文档）。
- **静态 Scoped API Key，告别浏览器 OAuth 断连**：服务端仅持久化 SHA-256 哈希，支持按权限域与路径前缀（如 `content/docs/mcp/*`）精细授权，吊销后即时失效。
- **AI 原生消费协议**：完整提供 `/llms.txt`、`/llms-full.txt`、`/docs/<slug>.md` 以及同 URL `Accept: text/markdown` 内容协商。
- **Fumadocs 极简骨架 × Apple Liquid Glass 质感**：暖浅灰/黑曜石无框侧栏 + 纯净单页阅读画布 + 顶部液态玻璃悬浮导航岛（`motion` 弹簧滑块）、`@number-flow/react` 实时遥测卡、`cmdk` 命令面板与 `sonner` 通知。

---

## 16 个 MCP 工具清单

端点：**`POST /api/mcp`**（Streamable HTTP JSON-RPC）· 鉴权：**`Authorization: Bearer sk_doc_...`**

| 权限域 | 工具名称 | 用途说明 |
| :--- | :--- | :--- |
| `read` | `get_tree` | 获取当前 Key 可访问路径范围内的 `content/docs` 目录树、标题与最新版本号。 |
| `read` | `get_doc_outline` | 获取单篇文档的标题大纲、锚点 ID 与当前版本号。 |
| `read` | `read_doc` | 读取完整 MDX/Markdown 源码（含 Frontmatter）与版本号。 |
| `read` | `read_section` | 按标题 ID 或精确标题名读取单个章节（含子章节）。 |
| `read` | `search_docs` | 在当前 Key 授权范围内执行全文检索，支持按 `pathPrefix` 过滤。 |
| `read` | `list_pages` | `fumadocs-core/mcp` 原生页面列表工具（受当前 Key 路径权限裁剪）。 |
| `read` | `get_page` | `fumadocs-core/mcp` 原生面向 LLM 的页面内容读取工具。 |
| `read` | `list_revisions` | 按时间倒序查看文档的修订历史（版本号、操作者、摘要、时间）。 |
| `write` | `create_doc` | 新建 `.mdx` 或 `.md` 文档（目标已存在时拒绝覆盖）。 |
| `write` | `patch_section` | 对指定章节执行替换 / 追加 / 前置插入，**强制校验 `expectedVersion`**。 |
| `write` | `replace_doc` | 整篇替换文档（含 Frontmatter），**强制校验 `expectedVersion`**。 |
| `write` | `update_frontmatter` | 设置或移除（传 `null`）Frontmatter 字段，支持可选乐观锁校验。 |
| `tree` | `move_doc` | 移动或重命名文档，自动保留其完整修订历史。 |
| `tree` | `reorder_tree` | 更新指定目录的 `meta.json` 导航排序。 |
| `delete` | `delete_doc` | 软删除文档，后续仍可通过 `restore_revision` 找回。 |
| `admin` | `restore_revision` | 将文档（含已软删文档）回滚并恢复到任意历史版本。 |

---

## 快速启动

**环境要求：** Node.js **22+**

```bash
git clone https://github.com/caspianchan31/nextStian.git
cd nextStian
npm install
npm run setup   # 在 .env.local 中生成 NEXTSTIAN_ADMIN_KEY
npm run dev     # 启动于 http://127.0.0.1:3000
```

> **Windows PowerShell 提示：** 若系统策略禁止运行 `npm.ps1`，改用 `npm.cmd install`、`npm.cmd run setup`、`npm.cmd run dev`。

**生产模式：**

```bash
npm run build
npm run start   # 默认仅监听 http://127.0.0.1:3000
```

1. 访问 `http://127.0.0.1:3000/docs` 浏览文档。
2. 访问 `http://127.0.0.1:3000/keys`，使用 `.env.local` 中的 `NEXTSTIAN_ADMIN_KEY` 解锁管理控制台。
3. 签发一枚最小权限 Key（例如对 `content/docs/*` 授予 `read` + `write`），即可在 `/playground` 实测或接入下方 AI 客户端。

---

## 接入 Claude Code 与 Cursor

### Claude Code（命令行）

```bash
claude mcp add --transport http nextstian http://127.0.0.1:3000/api/mcp \
  --header "Authorization: Bearer $NEXTSTIAN_API_KEY"
```

### 项目级 `.mcp.json`（通用 Streamable HTTP MCP）

```json
{
  "mcpServers": {
    "nextstian": {
      "type": "http",
      "url": "http://127.0.0.1:3000/api/mcp",
      "headers": {
        "Authorization": "Bearer ${NEXTSTIAN_API_KEY}"
      }
    }
  }
}
```

### Cursor（`.cursor/mcp.json`）

```json
{
  "mcpServers": {
    "nextstian": {
      "url": "http://127.0.0.1:3000/api/mcp",
      "headers": {
        "Authorization": "Bearer ${env:NEXTSTIAN_API_KEY}"
      }
    }
  }
}
```

### `/llms.txt` 与 HTTP 内容协商

```bash
# 全站 AI 索引
curl http://127.0.0.1:3000/llms.txt

# 全站完整 Markdown 语料
curl http://127.0.0.1:3000/llms-full.txt

# 单页 Markdown（支持 .md 后缀或 Accept 请求头）
curl http://127.0.0.1:3000/docs/mcp/overview.md
curl -H "Accept: text/markdown" http://127.0.0.1:3000/docs/mcp/overview
```

---

## 架构与安全边界

- **默认仅监听本机回环**：`dev` 与 `start` 均绑定 `127.0.0.1`。不在本机或 `NEXTSTIAN_ALLOWED_HOSTS` 白名单内的 `Host` 直接返回 `403`，跨源写请求一律拒绝。
- **MDX 写入零代码执行沙箱**：无论人类还是 AI 写入的 MDX，渲染时只做 AST 解析并严格限制在白名单组件（`Callout`、`Cards`、`Card`、`Steps`、`Step`、`Tabs`、`Tab`、`Accordions`、`Accordion`）与字符串属性内，绝不执行任意 JS 表达式。
- **严格路径规范化与防穿越**：所有读写路径都会校验规范化结果与 Key 的目录前缀白名单，拒绝 `..`、反斜杠、编码穿越、符号链接与大小写伪造。
- **管理员会话与密钥安全**：网页编辑、回滚与 Key 管理需使用 `NEXTSTIAN_ADMIN_KEY` 登录获取 `HttpOnly` + `SameSite=Strict` 签名 Cookie（12 小时有效，重启服务自动失效）；API Key 仅存 SHA-256 哈希，明文只在签发时显示一次。

> **对外暴露说明：** 文档阅读、`/llms.txt` 与站内检索默认免登录。若部署到局域网或公网，请在反向代理层加 HTTPS 与访问控制；写入锁位于服务进程内，同一份 `content/docs` 目录只应运行一个服务实例。

---

## 本地全量校验

```bash
npm run types:check
npm test                          # 32 项核心单元测试
npm run build && npm run verify   # 生产构建 + 21 项真实 HTTP / MCP 端到端集成校验
```

---

## 常见问题（FAQ）

### NextStian 和直接用 Fumadocs 原版有什么区别？
Fumadocs 原版非常适合做静态只读开发者文档；**NextStian 在完整遵守 Fumadocs 原生技术栈和 `content/docs/*.mdx` 格式的基础上**，把它升级成了**人与 AI Agent 协同读写的活文档平台**：请求期实时读取磁盘（零重构建）、开放 16 个分权读写 MCP 工具、内置在线 MDX 编辑器与版本回滚、Scoped API Key 治理后台，以及融合 Apple Liquid Glass 质感的双区界面。

### NextStian 的 MCP 只支持搜索，还是支持真正写文档？
支持**全量读、写、目录管理、软删除与回滚**。不仅能读大纲与单章，还能通过 `patch_section` / `create_doc` / `update_frontmatter` / `reorder_tree` / `restore_revision` 让 AI Agent 安全沉淀和维护知识库。

### 多个 Agent 和人同时改同一篇文档会不会互相覆盖？
不会。`patch_section` 和 `replace_doc` 强制携带读取到的 `expectedVersion`，一旦期间被别人修改，写入会以 `version_conflict` 被拒绝并返回最新版本号与大纲；同时每一次成功写入都会留存可随时回滚的快照。

### AGPL-3.0 协议下可以私有化部署吗？
可以。NextStian 零外部数据库，单机 Node.js 22+ 即可部署；若你修改源码并通过网络对外提供服务，需遵循 **[GNU AGPL-3.0](./LICENSE)** 协议的相关条款。

---

## 开源协议

本项目基于 **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)** 协议开源。
