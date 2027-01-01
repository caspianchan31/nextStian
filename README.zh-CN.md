<div align="center">

<h1>NextStian</h1>

<p><strong>自己部署的文档知识库，团队成员和 AI 一起写。</strong></p>

<p><a href="./README.md">English</a> · <strong>简体中文</strong></p>

<p>
  <a href="https://github.com/caspianchan31/nextStian/releases"><img src="https://img.shields.io/github/v/tag/caspianchan31/nextStian?sort=semver&style=flat-square&label=version" alt="最新版本" /></a>
  <a href="https://github.com/caspianchan31/nextStian/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/caspianchan31/nextStian/ci.yml?branch=main&style=flat-square&label=CI" alt="CI 状态" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/caspianchan31/nextStian?style=flat-square" alt="开源协议 AGPL-3.0" /></a>
  <img src="https://img.shields.io/badge/MCP-20%20tools-16a34a?style=flat-square" alt="MCP 服务，20 个工具" />
  <img src="https://img.shields.io/badge/node-%3E%3D22.3-339933?style=flat-square" alt="Node.js 22.3 或更高" />
</p>

<p>
  <a href="#界面截图">截图</a> ·
  <a href="#功能">功能</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#接入-ai">接入 AI</a> ·
  <a href="#文档">文档</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/docs-dark.png" />
  <img src="./docs/assets/docs-light.png" alt="NextStian 阅读页：左侧目录，正文里有流程图和表格" width="100%" />
</picture>

</div>

## 这是什么

NextStian 是一个可以自己部署的知识库。人用类似 Notion 的块编辑器写文档；Claude Code、Cursor、Codex 这类 AI 通过内置的 MCP 服务读写同一批页面。AI 的改动可以先进审批队列，有人批准后才生效。页面以 Markdown/MDX 存在 PostgreSQL 里，随时可以导出。

适合这些人：

- **研发团队**：文档、值班手册、规划放在一处，AI 工具也能直接用。
- **开源项目**：要一个自己托管、带搜索、历史版本和 `/llms.txt` 的文档站。
- **让 AI 改文档的人**：想看清 AI 改了什么，并且自己决定要不要。

## 界面截图

截图里的数据都是虚构的演示数据，由 CI 运行 [`e2e-screenshots/readme.spec.ts`](e2e-screenshots/readme.spec.ts) 生成。

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/block-editor.png" alt="块编辑器，斜杠菜单已展开" />
      <br /><strong>块编辑</strong>：输入 <code>/</code> 插入标题、列表、表格、图片等，随时切回源码。
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/realtime.png" alt="两个人同时编辑一页，能看到对方光标" />
      <br /><strong>实时协作</strong>：多人同时编辑一页，看得到彼此的光标。默认关闭。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/database-board.png" alt="路线图数据库的看板视图，按状态分列" />
      <br /><strong>数据库视图</strong>：把页面转为数据库，子页面可以用表格、看板、日历查看。
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/proposals.png" alt="AI 提案的差异对比，带批准和驳回按钮" />
      <br /><strong>提案审批</strong>：提案模式下 AI 改不了正式页面。你看完差异再批准或驳回。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/device-pairing.png" alt="配对码授权页，选择空间、权限和有效期" />
      <br /><strong>配对码授权</strong>：云端的 AI 给你一个短码。你核对短码，选好空间和权限，点允许。
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/connect-ai.png" alt="接入 AI 客户端面板，有接入提示词和安装命令" />
      <br /><strong>一步接入 AI</strong>：复制接入提示词，或用 Cursor、VS Code 的安装链接和 Claude Code、Codex 的命令。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/database-table.png" alt="同一个路线图数据库的表格视图" />
      <br /><strong>表格视图</strong>：带类型的属性，可以筛选和排序。
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/sky-theme.png" alt="晴空主题下的页面" />
      <br /><strong>主题</strong>：浅色、深色，以及可选的蓝色晴空主题。
    </td>
  </tr>
</table>

## 功能

**写作**

- 块编辑，每个空间默认开启。页面仍存成 MDX，编辑器表达不了的内容只读显示，随时能切到源码。
- 自动保存、在阅读页原地编辑、完整的历史版本和一键回滚。
- Mermaid 流程图、KaTeX 公式、OpenAPI 接口卡片。
- 图片和视频存到本地磁盘或兼容 S3 的存储。视频支持 MP4、WebM、MOV，单个默认上限 500 MiB，在页面里直接播放。提案模式的 AI 也能上传。
- 实时协作（Yjs + Hocuspocus）。用 `NEXTSTIAN_REALTIME=1` 和实时启动入口打开，见 [docs/guides/realtime.md](docs/guides/realtime.md)。

**组织与审阅**

- 空间分公开、内部、私有，角色有 owner、admin、editor、viewer，单页可以单独设权限。
- 数据库页面，有表格、看板、日历三种视图。
- 侧栏可拖动排序、可设页面图标；有反向链接、失效链接报告，删掉的页面能从回收站找回。
- 评论可以 @人，可以请人评审，有通知收件箱。
- `⌘K` 搜索走本地 PostgreSQL 索引，不需要大模型 Key，也不连外部服务。

**和 AI 一起用**

- `/api/mcp` 提供 20 个 MCP 工具、页面资源和 3 个提示词，见[工具清单](docs/reference/mcp-tools.zh-CN.md)。
- MCP 客户端用 OAuth 2.1 登录；没有浏览器的 AI 用配对码（RFC 8628）；也支持限定范围的 API Key。
- 提案模式：AI 的写入进 `/proposals`，人批准后生效。直写模式立即生效。
- 每次写入都记一个版本；基于旧版本的写入返回 `version_conflict`，不会覆盖别人的修改。
- 实时的 `/llms.txt`、`/llms-full.txt`，任意页面都能取 Markdown（加 `.md` 后缀或 `Accept: text/markdown`）。
- 仓库自带 Claude Code 和 Codex 插件。

**部署与运维**

- 试用时用内置 PGlite，不用装数据库；生产用 Docker Compose 跑 PostgreSQL 19。
- 默认只能邀请加入，可选 OIDC 单点登录，审计日志记录登录和退出。
- 带签名的 Webhook、REST API 和 TypeScript 客户端、Prometheus 指标，可选 OpenTelemetry 导出。
- 一条命令备份和还原，Markdown/MDX ZIP 导入导出。

每个功能的详细说明、架构和常见问题见 [docs/reference/features.zh-CN.md](docs/reference/features.zh-CN.md)。

## 快速开始

**本机试用**：需要 Node.js 22.3 或更高，不用装数据库。

```bash
git clone https://github.com/caspianchan31/nextStian.git
cd nextStian
npm install
npm run setup   # 在 .env.local 写入密钥，并创建管理员账号
npm run dev     # http://127.0.0.1:3000
```

Windows PowerShell 拦截 `npm.ps1` 时，改用 `npm.cmd install`、`npm.cmd run setup`、`npm.cmd run dev`。

**用 Docker Compose 部署**（PostgreSQL 19）：

```bash
cp .env.example .env   # 设置 POSTGRES_PASSWORD、BETTER_AUTH_SECRET 和 NEXTSTIAN_SETUP_TOKEN
docker compose up -d --build
```

然后打开 `http://127.0.0.1:3000/setup`，填入初始化令牌创建管理员账号。对公网提供服务时要放在 HTTPS 反向代理后面。代理配置、备份、升级和附件存储见 [docs/reference/self-hosting.zh-CN.md](docs/reference/self-hosting.zh-CN.md)。

## 接入 AI

登录后打开 `/keys`，“接入 AI 客户端”面板里有给 AI 的接入提示词、安装链接和命令。默认走 OAuth，不用到处复制密钥。

```bash
# Claude Code：插件自带 MCP 配置和两个技能，装好后在会话里输入 /mcp 登录
claude plugin marketplace add caspianchan31/nextStian
claude plugin install nextstian@nextstian --config instance_url=https://docs.example.com

# Codex
codex mcp add nextstian --url https://docs.example.com/api/mcp
```

支持 Streamable HTTP 的 MCP 客户端直接填地址即可：

```json
{ "mcpServers": { "nextstian": { "type": "http", "url": "https://docs.example.com/api/mcp" } } }
```

AI 跑在云端、SSH 或沙箱里时，用配对码代替浏览器跳转。API Key、Cursor 等其他接法见 [docs/reference/connect-ai.zh-CN.md](docs/reference/connect-ai.zh-CN.md) 和 [docs/guides/oauth-mcp.md](docs/guides/oauth-mcp.md)。

## 文档

| 主题 | 位置 |
| :--- | :--- |
| 功能、架构、安全边界、常见问题 | [docs/reference/features.zh-CN.md](docs/reference/features.zh-CN.md) |
| 安装、Docker、备份、附件存储、升级 | [docs/reference/self-hosting.zh-CN.md](docs/reference/self-hosting.zh-CN.md) |
| MCP 工具、资源、提示词、路径规则 | [docs/reference/mcp-tools.zh-CN.md](docs/reference/mcp-tools.zh-CN.md) |
| 接入 Claude Code、Cursor、Codex，`/llms.txt` | [docs/reference/connect-ai.zh-CN.md](docs/reference/connect-ai.zh-CN.md) |
| OAuth 与配对码 | [docs/guides/oauth-mcp.md](docs/guides/oauth-mcp.md) |
| 实时协作 | [docs/guides/realtime.md](docs/guides/realtime.md) |
| 搜索 | [docs/guides/search.md](docs/guides/search.md) |
| OIDC 单点登录 | [docs/guides/oidc.md](docs/guides/oidc.md) |
| 管理员手册 | [docs/guides/governance.md](docs/guides/governance.md) |
| TypeScript 客户端 | [docs/guides/sdk.md](docs/guides/sdk.md) |
| 发版说明 | [docs/releases/](docs/releases/) |
| 路线图 | [ROADMAP.md](ROADMAP.md) |

**技术栈**：Next.js 16、React 19、Fumadocs 17、Tiptap、Yjs + Hocuspocus、PostgreSQL 19 / PGlite、Drizzle ORM、Better Auth、MCP TypeScript SDK。

## 参与贡献

欢迎提 issue 和 PR，见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 开源协议

[GNU AGPL-3.0](LICENSE)。
