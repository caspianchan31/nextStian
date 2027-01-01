<div align="center">

<h1>NextStian</h1>

<p><strong>A self-hosted docs and knowledge base that your team and AI agents edit together.</strong></p>

<p><strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a></p>

<p>
  <a href="https://github.com/caspianchan31/nextStian/releases"><img src="https://img.shields.io/github/v/tag/caspianchan31/nextStian?sort=semver&style=flat-square&label=version" alt="Latest version" /></a>
  <a href="https://github.com/caspianchan31/nextStian/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/caspianchan31/nextStian/ci.yml?branch=main&style=flat-square&label=CI" alt="CI status" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/github/license/caspianchan31/nextStian?style=flat-square" alt="License: AGPL-3.0" /></a>
  <img src="https://img.shields.io/badge/MCP-20%20tools-16a34a?style=flat-square" alt="MCP server with 20 tools" />
  <img src="https://img.shields.io/badge/node-%3E%3D22.3-339933?style=flat-square" alt="Node.js 22.3 or newer" />
</p>

<p>
  <a href="#screenshots">Screenshots</a> ·
  <a href="#features">Features</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#connect-an-ai-client">Connect an AI</a> ·
  <a href="#documentation">Docs</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/docs-dark.png" />
  <img src="./docs/assets/docs-light.png" alt="A NextStian page with the sidebar, a Mermaid diagram and a table" width="100%" />
</picture>

</div>

## What is NextStian?

NextStian is a wiki you run yourself. People write in a block editor like Notion's. AI coding agents such as Claude Code, Cursor and Codex read and write the same pages through a built-in MCP server. Changes from an AI can wait in a review queue until a person approves them. Pages are stored as Markdown/MDX in PostgreSQL, and you can export them at any time.

It is built for:

- **Engineering teams** who want their docs, runbooks and plans in one place that their AI tools can also use.
- **Open-source projects** that want a self-hosted docs site with search, history and `/llms.txt`.
- **Anyone who lets an AI edit documents** and wants to see and approve what it changes.

The web interface is in Simplified Chinese for now. The code, API and MCP tools are in English.

## Screenshots

All screenshots use made-up demo data. They are taken in CI by [`e2e-screenshots/readme.spec.ts`](e2e-screenshots/readme.spec.ts).

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/block-editor.png" alt="Block editor with the slash menu open" />
      <br /><strong>Block editor.</strong> Type <code>/</code> to insert headings, lists, tables, images and more. Source mode is one click away.
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/realtime.png" alt="Two people editing one page, each seeing the other's cursor" />
      <br /><strong>Real-time collaboration.</strong> Several people edit one page and see each other's cursors. Off by default.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/database-board.png" alt="A roadmap database shown as a board with status columns" />
      <br /><strong>Database views.</strong> Turn a page into a database and view its child pages as a table, board or calendar.
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/proposals.png" alt="An AI proposal shown as a diff with approve and reject buttons" />
      <br /><strong>Proposal review.</strong> An AI in proposal mode cannot change live pages. You read the diff, then approve or reject.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/device-pairing.png" alt="Pairing-code consent page where you choose spaces, permissions and validity" />
      <br /><strong>Pairing-code sign-in.</strong> An AI running in the cloud shows you a short code. You check it, pick spaces and permissions, and approve.
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/connect-ai.png" alt="Connect AI clients panel with a setup prompt and install commands" />
      <br /><strong>Connect an AI in one step.</strong> Copy a setup prompt, or use the install links and commands for Cursor, VS Code, Claude Code and Codex.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/database-table.png" alt="The same roadmap database as a table with a status column" />
      <br /><strong>Table view</strong> with typed properties, filters and sorting.
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/sky-theme.png" alt="A page in the optional Sky theme" />
      <br /><strong>Themes.</strong> Light, dark, and an optional blue Sky theme.
    </td>
  </tr>
</table>

## Features

**Writing**

- Block editor, on by default in every space. Pages are still saved as MDX, content the editor cannot show stays read-only, and you can switch to source at any time.
- Autosave, edit-in-place from the reading page, and full revision history with one-click rollback.
- Mermaid diagrams, KaTeX math and OpenAPI endpoint cards.
- Images and videos stored on local disk or S3-compatible storage. Videos can be MP4, WebM or MOV, up to 500 MiB each by default, and play inside the page. An AI in proposal mode can upload them too.
- Real-time collaboration with Yjs and Hocuspocus. Turn it on with `NEXTSTIAN_REALTIME=1` and the realtime start entry; see [docs/guides/realtime.md](docs/guides/realtime.md).

**Organizing and reviewing**

- Spaces that are public, internal or private, with owner, admin, editor and viewer roles and per-page permissions.
- Database pages with table, board and calendar views.
- Drag-and-drop sidebar with page icons, backlinks, a broken-link report, and a trash to restore deleted pages.
- Comments with @mentions, review requests and a notification inbox.
- Search with `⌘K`, run on a local PostgreSQL index. No LLM key or external service needed.

**Working with AI**

- MCP server at `/api/mcp` with 20 tools, page resources and 3 prompts. See the [tool list](docs/reference/mcp-tools.md).
- OAuth 2.1 sign-in for MCP clients, pairing codes (RFC 8628) for agents without a browser, and scoped API keys.
- Proposal mode: AI writes go to `/proposals` for a person to approve. Direct mode writes immediately.
- Every accepted write is a revision, and stale writes fail with `version_conflict` instead of overwriting.
- Live `/llms.txt`, `/llms-full.txt`, and any page as Markdown (`.md` suffix or `Accept: text/markdown`).
- Plugins for Claude Code and Codex in this repository.

**Running it**

- Embedded PGlite for trying it out with no database setup; PostgreSQL 19 with Docker Compose for production.
- Invite-only sign-up, optional OIDC single sign-on, and an audit log that includes sign-ins.
- Signed outbound webhooks, a REST API with a TypeScript client, Prometheus metrics and optional OpenTelemetry export.
- One-command backup and restore, and Markdown/MDX ZIP import and export.

The full feature descriptions, architecture and FAQ are in [docs/reference/features.md](docs/reference/features.md).

## Quick start

**Try it locally.** Needs Node.js 22.3 or newer. No database to install.

```bash
git clone https://github.com/caspianchan31/nextStian.git
cd nextStian
npm install
npm run setup   # writes a secret to .env.local and creates the owner account
npm run dev     # http://127.0.0.1:3000
```

If PowerShell blocks `npm.ps1`, use `npm.cmd install`, `npm.cmd run setup` and `npm.cmd run dev`.

**Run it with Docker Compose** (PostgreSQL 19):

```bash
cp .env.example .env   # set POSTGRES_PASSWORD, BETTER_AUTH_SECRET and NEXTSTIAN_SETUP_TOKEN
docker compose up -d --build
```

Then open `http://127.0.0.1:3000/setup` and enter your setup token to create the owner account. Public servers need an HTTPS reverse proxy. Proxy settings, backups, upgrades and storage are in [docs/reference/self-hosting.md](docs/reference/self-hosting.md).

## Connect an AI client

Sign in and open `/keys`. The "接入 AI 客户端" (Connect AI clients) panel gives you a setup prompt to paste into your AI, plus install links and commands. OAuth is the default, so no key is copied around.

```bash
# Claude Code: the plugin brings the MCP server and two skills. Run /mcp in a session to sign in.
claude plugin marketplace add caspianchan31/nextStian
claude plugin install nextstian@nextstian --config instance_url=https://docs.example.com

# Codex
codex mcp add nextstian --url https://docs.example.com/api/mcp
```

Any MCP client that supports Streamable HTTP can use the URL directly:

```json
{ "mcpServers": { "nextstian": { "type": "http", "url": "https://docs.example.com/api/mcp" } } }
```

An AI running in the cloud, over SSH or in a sandbox uses a pairing code instead of a browser redirect. API keys, Cursor and other setups are in [docs/reference/connect-ai.md](docs/reference/connect-ai.md) and [docs/guides/oauth-mcp.md](docs/guides/oauth-mcp.md).

## Documentation

| Topic | Where |
| :--- | :--- |
| Features, architecture, security model, FAQ | [docs/reference/features.md](docs/reference/features.md) |
| Installation, Docker, backups, storage, upgrades | [docs/reference/self-hosting.md](docs/reference/self-hosting.md) |
| MCP tools, resources, prompts, path rules | [docs/reference/mcp-tools.md](docs/reference/mcp-tools.md) |
| Connecting Claude Code, Cursor, Codex, `/llms.txt` | [docs/reference/connect-ai.md](docs/reference/connect-ai.md) |
| OAuth and pairing codes | [docs/guides/oauth-mcp.md](docs/guides/oauth-mcp.md) |
| Real-time collaboration | [docs/guides/realtime.md](docs/guides/realtime.md) |
| Search | [docs/guides/search.md](docs/guides/search.md) |
| OIDC single sign-on | [docs/guides/oidc.md](docs/guides/oidc.md) |
| Admin and governance | [docs/guides/governance.md](docs/guides/governance.md) |
| TypeScript client | [docs/guides/sdk.md](docs/guides/sdk.md) |
| Release notes | [docs/releases/](docs/releases/) |
| Roadmap | [ROADMAP.md](ROADMAP.md) |

Most guides are written in Chinese.

**Built with** Next.js 16, React 19, Fumadocs 17, Tiptap, Yjs and Hocuspocus, PostgreSQL 19 or PGlite, Drizzle ORM, Better Auth and the MCP TypeScript SDK.

## Contributing

Bug reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[GNU AGPL-3.0](LICENSE).
