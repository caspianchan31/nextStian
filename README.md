<div align="center">

<h1>NextStian</h1>

<p><strong>AI-Native Open-Source Documentation Platform &amp; Knowledge Base with Full Read/Write MCP</strong></p>

<p>
  Built on <strong>Fumadocs</strong> &amp; <strong>Next.js</strong> · <strong>PostgreSQL + Drizzle ORM</strong> (Zero-Config <strong>PGlite</strong> for Local Dev) · <strong>Better Auth</strong> · Multi-Space RBAC · 20 Scoped Read/Write <strong>MCP</strong> Tools + Resources &amp; Prompts · AI Proposal Review · Outbound Webhooks · Asset Media Library · Mermaid, KaTeX &amp; OpenAPI
</p>

<p>
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://github.com/caspianchan31/nextStian/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-18181b?style=flat-square" alt="License: AGPL-3.0" /></a>
  <img src="https://img.shields.io/badge/MCP-Streamable%20HTTP%20%C2%B7%2020%20Tools-16a34a?style=flat-square" alt="Streamable HTTP MCP Server with 20 Tools, Resources, and Prompts" />
  <img src="https://img.shields.io/badge/PostgreSQL%2019-Drizzle%20ORM%20%2B%20PGlite-336791?style=flat-square" alt="PostgreSQL 19 with Drizzle ORM and embedded PGlite" />
  <img src="https://img.shields.io/badge/Fumadocs-17-2563eb?style=flat-square" alt="Fumadocs 17" />
  <img src="https://img.shields.io/badge/Next.js-16%20App%20Router-000000?style=flat-square" alt="Next.js 16 App Router" />
  <img src="https://img.shields.io/badge/AI%20Ready-llms.txt%20%2B%20text%2Fmarkdown-6d28d9?style=flat-square" alt="llms.txt and Markdown Content Negotiation" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=flat-square" alt="Node.js 22 or newer" />
</p>

<p>
  <a href="#why-nextstian">Why NextStian</a> ·
  <a href="#visual-tour">Screenshots</a> ·
  <a href="#mcp-tool-catalog-20-tools-resources--prompts">20 MCP Tools</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#self-hosting-with-docker-compose">Docker Compose</a> ·
  <a href="#connect-claude-code--cursor">Connect Claude Code &amp; Cursor</a> ·
  <a href="#architecture--security-model">Security</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="./ROADMAP.md">Roadmap</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a>
</p>

</div>

> **What is NextStian?**
> **NextStian** is a self-hosted, open-source (**AGPL-3.0**) AI documentation platform and Markdown/MDX knowledge base built on **Fumadocs**, **Next.js App Router**, **PostgreSQL + Drizzle ORM**, and **Better Auth**. Unlike read-only RAG doc sites or browser-OAuth wikis, NextStian lets **humans** (via a Fumadocs × Apple Liquid Glass web workbench) and **AI coding agents** (**Claude Code**, **Cursor**, **Windsurf**, **Codex**) read, search, create, section-patch, reorganize, and roll back the **exact same transactional PostgreSQL documentation corpus** over a **Streamable HTTP MCP server** (`/api/mcp`) — with zero-config embedded **PGlite** for local trials, user-bound scoped API keys, optimistic version locking, and Markdown/MDX + `meta.json` import/export.

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/docs-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/docs-light.png" />
    <img src="./docs/assets/docs-light.png" alt="NextStian AI documentation platform reading interface blending Fumadocs minimalist two-zone layout with Apple Liquid Glass floating navigation in light and obsidian dark modes" width="100%" />
  </picture>
  <sub><em>Auto-adapts to your GitHub theme: Ceramic Light Mode &amp; Obsidian Dark Liquid Glass Mode.</em></sub>
</div>

---

## Why NextStian?

Most open-source documentation tools that advertise "MCP support" either **only expose read-only search**, **lock MCP behind paid enterprise tiers**, or **rely on short-lived browser OAuth tokens** that break headless AI agent workflows.

NextStian treats **AI agents as first-class co-authors** backed by real relational integrity, clean Markdown/MDX portability, and human reading craft:

| Capability | NextStian | Typical Read-Only Docs / RAG Sites | Traditional Browser-OAuth Wikis |
| :--- | :--- | :--- | :--- |
| **Storage & Portability** | **PostgreSQL + Drizzle ORM** (embedded **PGlite** for zero-config local dev) + CLI & Web ZIP Markdown/MDX + `meta.json` import & one-way export | Static build files (requires rebuild to update) | Proprietary rich-text JSON lock-in |
| **MCP Openness** | **20 full read/write/batch/proposal/media/tree/delete/rollback tools + Resources & Prompts** via Streamable HTTP | Read-only search or paid add-on | Coarse endpoints or limited read tools |
| **Auth & Agent Keys** | **Better Auth** + OAuth 2.1 Authorization Code + PKCE for MCP clients + user-bound SHA-256 Scoped API Keys (`sk_doc_...`) with path prefixes | Often unauthenticated public read only | Browser OAuth sessions with frequent expiry |
| **Concurrent Write Safety** | **Transactional PostgreSQL writes** + section-level optimistic locking (`expectedVersion`) + atomic revisions | Not applicable | Last-write-wins overwrites |
| **AI Consumption & Search** | Live `/llms.txt`, `/llms-full.txt`, `*.md`, `Accept: text/markdown`, plus zero-LLM local multilingual search (PostgreSQL full-text index) | Static build-time `llms.txt` (if supported) | Usually requires custom API scraping |
| **Live Reflection** | **Instant** on next request (web pages, search, `/llms.txt`, MCP) | Needs full CI/CD static rebuild | Instant |
| **MDX Execution Safety** | **Whitelist-only AST renderer** — never executes arbitrary JS/JSX from writes | Arbitrary code in MDX during build | Rich-text sanitizer |
| **License & Self-Hosting** | **AGPL-3.0**, zero LLM lock-in, single `docker compose up -d` for production | Varies | Often BSL / Enterprise-gated |

---

## Visual Tour

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/editor-revisions.png" alt="NextStian three-pane online Markdown and MDX editor with live preview, expectedVersion sync badge, and human vs AI agent revision timeline with one-click rollback" />
      <br />
      <strong>Online Split MDX Editor &amp; Revision Rollback</strong> — Source / Split / Preview editing, <code>expectedVersion</code> conflict protection, and a unified Human + AI Agent revision timeline stored atomically in PostgreSQL.
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/proposals-diff.png" alt="NextStian AI Proposal side-by-side Diff review workbench with pending queue, version baseline chips, and atomic approve-and-merge action bar" />
      <br />
      <strong>AI Proposal Side-by-Side Diff Workbench</strong> — Review sandboxed <code>propose</code>-mode AI drafts with split/unified Diffs, optimistic baseline checks, and one-click atomic merge or rejection.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/dark-mermaid-katex-assets.png" alt="NextStian Obsidian Dark technical documentation rendering strict-sandbox Mermaid diagrams, server-side KaTeX math, and the non-modal Liquid Glass Asset Drawer" />
      <br />
      <strong>Obsidian Dark Mermaid / KaTeX &amp; Liquid Glass Asset Drawer</strong> — Strict-sandbox Mermaid diagrams, Pandoc-strict server-side KaTeX math, and a non-modal space media drawer supporting local volume or S3/R2 storage.
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/openapi-card.png" alt="NextStian native inline OpenAPI 3.1 interactive endpoint card rendered from fenced YAML/JSON with parameter tables, JSON examples, and one-click curl copy" />
      <br />
      <strong>Zero-SSRF Native OpenAPI 3.1 Interactive Cards</strong> — Render interactive OpenAPI 3.0/3.1 endpoint cards directly from fenced <code>openapi</code> blocks or <code>&lt;OpenAPI /&gt;</code> with zero remote <code>$ref</code> fetching and one-click <code>curl</code> copy.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/spaces-webhooks-section.png" alt="NextStian multi-space RBAC member matrix and Outbound Webhooks governance panel with HMAC-SHA256 signing, SSRF protection, and delivery logs" />
      <br />
      <strong>Multi-Space RBAC &amp; Outbound Webhooks Governance</strong> — Manage <code>public</code> / <code>internal</code> / <code>private</code> space roles alongside HMAC-SHA256 signed Outbound Webhooks, SSRF/DNS-rebinding guards, and delivery audit logs.
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/mcp-playground.png" alt="NextStian built-in 20-tool MCP live playground testing Streamable HTTP JSON-RPC documentation tools with HTTP status, latency, and scoped permissions" />
      <br />
      <strong>20-Tool Interactive MCP Protocol Playground</strong> — Test any Streamable HTTP JSON-RPC tool (including atomic <code>batch_write</code>) live in the browser with formatted payloads, HTTP status, and latency metrics.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/api-keys.png" alt="NextStian Scoped API Key governance dashboard with permission toggles, path prefixes, team invitations, and ZIP backup import/export" />
      <br />
      <strong>Scoped API Keys, Team Invitations &amp; ZIP Backups</strong> — Issue user-bound least-privilege tokens (<code>read</code>, <code>write</code>, <code>tree</code>, <code>delete</code>, <code>admin</code>) with path prefixes, invite-only onboarding, and one-click ZIP import/export.
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/ask-ai.png" alt="NextStian Liquid Glass Ask AI floating drawer showing local full-text search hits with deep-link section citations and /llms.txt integration" />
      <br />
      <strong>Built-In Ask AI &amp; <code>/llms.txt</code> Ecosystem</strong> — Zero-LLM, zero-telemetry local multilingual search (PostgreSQL full-text index) with deep-link section citation chips, copyable prompts, and live <code>/llms.txt</code> endpoints.
    </td>
  </tr>
</table>

---

## Core Features

- **Single-Backend PostgreSQL + Drizzle ORM (Zero-Config PGlite Locally)**: Documents, `folder_meta` navigation trees, revision history, spaces, users, invitations, and API keys live in one PostgreSQL schema. Leave `DATABASE_URL` unset for local development or trials and NextStian automatically boots embedded **PGlite** (`@electric-sql/pglite@0.6.4`, PostgreSQL 19.0) using the exact same Drizzle migrations; deploy to production with **PostgreSQL 19** via Docker Compose.
- **Markdown/MDX + `meta.json` Import & One-Way Export**: Seed starter docs automatically from `content/docs/` on an empty database, bulk-import existing Markdown/MDX + `meta.json` folders or ZIP archives, and export clean Markdown/MDX + `meta.json` bundles at any time via CLI (`npm run docs:import`, `npm run docs:export`) or Web ZIP.
- **Multi-Spaces & Strict 404 Isolation**: Organize docs into `public`, `internal`, and `private` spaces (defaulting to `private`), with space-level roles (`owner`, `admin`, `editor`, `viewer`), per-space `allow_mcp_write` kill switches, and unified `404` isolation for unauthorized private spaces across every page, search, `/llms.txt`, stats, asset, and MCP endpoint.
- **Tiered AI Proposal Approval Workflow (`write_mode`)**: Issue API keys in `direct` mode (immediate live write) or `propose` mode (sandboxed draft proposals via `/api/mcp` for `create_doc`, `patch_section`, `replace_doc`, `update_frontmatter`, and `batch_write`, while blocking destructive tree/delete/restore operations as well as REST write endpoints `/api/admin/doc` and asset delete/restore with `403`; images they upload stay visible only to the uploader and reviewers until a proposal using them is approved). Human editors inspect side-by-side/unified Diffs in `/proposals`, approve or reject pending proposals, and cleanly dismiss `stale` proposals (`409 version_conflict` never overwrites live edits).
- **Outbound Webhooks with SSRF Defense & HMAC-SHA256 Signing**: Configure per-space webhook subscriptions in `/spaces/[slug]` across 7 lifecycle events (`doc.created`, `doc.updated`, `doc.deleted`, `doc.restored`, `proposal.created`, `proposal.approved`, `proposal.rejected`), signed with `X-NextStian-Signature-256` (`HMAC-SHA256(secret, "${timestamp}.${rawBody}")`). Strictly enforces public `https://` targets by blocking all private IPv4/IPv6, loopback, CGNAT, and cloud-metadata CIDRs after DNS resolution (DNS rebinding mitigation) and disabling 30x redirects (`redirect: 'manual'`), with delivery audit logs and one-click Test Ping. *(For non-production public HTTP debugging only, `NEXTSTIAN_WEBHOOK_ALLOW_HTTP=1` relaxes the scheme requirement while keeping private-IP SSRF blocks intact.)*
- **Page Comments & Review**: Page-scoped comment threads with @mentions, reviewer assignment, review bundles that group page revisions with pending proposals, a personal notification inbox, plain-language version-conflict explanations, and per-space retention and JSON export. Comments stay attached to stable page IDs and follow the existing space roles, ancestor page ACL and API key limits; they are visible to space participants only, never to anonymous readers.
- **Block Editing**: A Notion-style block editor, on by default in every space, with source mode always available and a per-space switch for admins. Pages stay stored as MDX, untouched content keeps its original bytes, components the editor cannot express are shown read-only, pages it cannot open fall back to source, and `npm run editor:rollback` turns it off again.
- **Asset Media Library & MCP Short-Lived Upload URLs**: Upload images (`PNG`, `JPEG`, `WebP`, `GIF`, `AVIF` ≤ 10 MiB; strict magic-byte validation, no SVG) and videos (`MP4`, `WebM`, `MOV`, 500 MiB by default via `NEXTSTIAN_ASSET_MAX_VIDEO_MB`; streamed to storage, S3 multipart above 8 MiB, served with HTTP `Range` and played with `<Video src title />` in `.mdx` pages) via the Editor Asset Drawer or MCP `create_asset_upload` single-use presigned tokens (`PUT /api/assets/upload/[token]`). Stores to a local persistent volume (`NEXTSTIAN_ASSETS_DIR`, zero MinIO) by default with optional S3 / Cloudflare R2 via Node native AWS SigV4 + `fetch`, and serves with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, and `Cache-Control: private, no-store` on non-public/authenticated requests.
- **Safe Technical Rendering (Mermaid, KaTeX & Inline OpenAPI)**: Server-side KaTeX math (`$...$` and `$$...$$`) via Pandoc-strict `remark-math` with `trust: false`, client-side Mermaid architecture diagrams (`securityLevel: 'strict'`, `htmlLabels: false`, Ceramic Light / Obsidian Dark theme sync + zoom lightbox), and native interactive **OpenAPI 3.0/3.1** reference cards rendered from fenced ```` ```openapi ```` YAML/JSON blocks (zero remote `$ref` fetching, YAML alias-bomb protection, parameter tables, JSON examples, and one-click `curl` copy).
- **High-Openness Streamable HTTP MCP Server (`/api/mcp`)**: Built on `@modelcontextprotocol/server`, exposing **20 granular tools** (including atomic multi-document `batch_write`), **`nextstian://<space>/<path>` MCP Resources**, and **3 built-in collaboration Prompts** (`review_document`, `draft_section_patch`, `summarize_space_overview`) with hardened Path Guard validation.
- **Transactional Optimistic Locking (`expectedVersion`) & Atomic Revisions**: Document edits and revision snapshots commit in the same PostgreSQL transaction. `patch_section`, `replace_doc`, and `reorder_tree` support `expectedVersion` checks so concurrent human or AI writes fail cleanly with `version_conflict` instead of overwriting each other.
- **OAuth 2.1 MCP Authorization & User-Bound Scoped Keys**: MCP clients can use Protected Resource Metadata, dynamic public localhost registration, Authorization Code + PKCE, and refresh-token rotation. OAuth tokens and `sk_doc_...` keys share the same live scope, space, page ACL, path-prefix, role, and `allow_mcp_write` intersection. Only SHA-256 hashes of authorization codes and tokens are stored, and dynamically registered clients receive no client secret.
- **Zero-LLM AI Consumption & Local Multilingual Search**: Serves live `/llms.txt`, `/llms-full.txt`, `/docs/main/<slug>.md`, and HTTP `Accept: text/markdown` negotiation, while web Ask AI, `/api/search` and MCP `search_docs` run on a local PostgreSQL index (also on PGlite) — no external LLM keys and no `pgvector` required. Results can be filtered by space, page subtree, author, update time and content type, and each one carries a `/cite/<pageId>/<version>` link. See [docs/guides/search.md](docs/guides/search.md).
- **Search Index Operations**: Edited pages are re-indexed on the next search. After an upgrade or a bulk import the index is built in the background, and searches use zbsearch until it is complete. `npm run search:reindex` (`-- --force` to redo everything) builds it in resumable batches; with PGlite, stop the server first. Administrators read index health from `GET /api/search/status` and start a rebuild with `POST`. `NEXTSTIAN_SEARCH_ENGINE=memory` turns the index off.
- **Fumadocs Minimalism × Apple Liquid Glass UI**: Clean two-zone reading sheet in Ceramic Light and Obsidian Dark modes, topped with a floating Liquid Glass navigation island (`motion` spring indicator) that shows the pending-proposal count, `cmdk` Spotlight palette, and `sonner` notifications.

---

## MCP Tool Catalog (20 Tools, Resources & Prompts)

Endpoint: **`POST /api/mcp`** (Streamable HTTP JSON-RPC) · Auth: **`Authorization: Bearer sk_doc_...`**

**Path & Multi-Space Write Rules:**
- Every API key is bound to explicit `spaceIds` (default `['space_main']`) and space-bound `pathPrefixes`, evaluated in real time as `Key grants ∩ Creator space role`.
- Setting `allow_mcp_write = false` on a space blocks API key writes across both MCP and REST while keeping MCP reads and human Web edits working.
- Setting `write_mode = 'propose'` (`writeMode: 'propose'`) on an API key allows submitting content proposals **only via `/api/mcp`** (`create_doc`, `patch_section`, `replace_doc`, `update_frontmatter`, and `batch_write` are routed into the `/proposals` approval queue without mutating live docs); destructive MCP tools (`move_doc`, `reorder_tree`, `delete_doc`, `restore_revision`), REST write endpoints (`/api/admin/doc`), and asset delete/restore endpoints all return `403`. Image uploads are allowed and wait for review (at most 5 MiB each, 20 images / 50 MiB waiting per key); approving a proposal that uses them publishes them with the page, and rejected or unused ones move to the asset trash.
- When `space` is **explicitly provided**, `path` (as well as `folder` and `pathPrefix`) is always resolved verbatim as a pure space-relative path inside that space — **do not** repeat the `<space>/` prefix. For example, `{ "space": "guide", "path": "intro.mdx" }` targets `intro.mdx` at the root of space `guide`, whereas `{ "space": "guide", "path": "guide/intro.mdx" }` targets a nested `guide/intro.mdx` document inside space `guide` (the space prefix is never stripped or duplicated).
- When `space` is **omitted** on write tools, bare nested paths no longer guess-create new top-level directories in `main` (to avoid accidentally writing into `main` when targeting an invisible or missing space) — pass `space` explicitly or prefix with `main/...`.

| Scope | Tool | Description |
| :--- | :--- | :--- |
| `read` | `get_tree` | Returns the space document hierarchy with titles and current versions, filtered to the key's allowed path prefixes. |
| `read` | `get_doc_outline` | Lists all headings, anchor IDs, and the current version of a document. |
| `read` | `read_doc` | Reads full raw MDX/Markdown source (including YAML frontmatter) and version number. |
| `read` | `read_section` | Reads a single heading section (including nested subsections) by heading ID or exact title. |
| `read` | `search_docs` | Full-text multilingual search across documents readable by the key, optionally filtered by `pathPrefix`. |
| `read` | `list_pages` | Built-in `fumadocs-core/mcp` page listing scoped to the caller's permissions. |
| `read` | `get_page` | Built-in `fumadocs-core/mcp` rendered page retrieval for LLM consumption. |
| `read` | `list_revisions` | Returns newest-first revision history (version, timestamp, operator, summary) for a document. |
| `read` | `list_proposals` | Lists AI change proposals and status counts (`pending`, `stale`, `approved`, `rejected`) within the key's authorized spaces and path prefixes. |
| `read` | `list_assets` | Lists uploaded image assets (`PNG`, `JPEG`, `WebP`, `GIF`, `AVIF`) in the target space. |
| `write` | `create_doc` | Creates a new `.mdx` or `.md` document (or submits a pending proposal when key `writeMode = 'propose'`). |
| `write` | `patch_section` | Replaces, appends to, or prepends under a specific heading. **Enforces `expectedVersion`.** (Creates a proposal when `writeMode = 'propose'`.) |
| `write` | `replace_doc` | Replaces an entire document including frontmatter. **Enforces `expectedVersion`.** (Creates a proposal when `writeMode = 'propose'`.) |
| `write` | `update_frontmatter` | Sets or removes (`null`) YAML frontmatter fields with optional optimistic version check. (Creates a proposal when `writeMode = 'propose'`.) |
| `write` | `batch_write` | Atomically applies 1–20 `create`, `patch_section`, `replace`, or `update_frontmatter` operations (≤ 2 MiB total) in a single transaction; rolls back completely on any error, and creates proposals when `writeMode = 'propose'`. |
| `write` | `create_asset_upload` | Issues a short-lived, single-use upload URL (`PUT /api/assets/upload/[token]`, images ≤ 10 MiB `PNG/JPEG/WebP/GIF/AVIF`, videos `MP4/WebM/MOV` ≤ 500 MiB by default) and Markdown reference for the target space. |
| `tree` | `move_doc` | Moves or renames a document transactionally within the same space while preserving its revision history. The legacy `{ from, to }` path form remains compatible. The optional `parentId` selects a visible parent page, or `null` for the space root. With `parentId`, the destination path is generated from the parent page plus the moved page name and all descendants follow the new directory; a folder `index` page moves its whole directory. The optional `beforeId` or `afterId` (the page ID of a sibling at the destination) sets the position in the same transaction; with `to` equal to `from` it only reorders. Self/descendant targets return `400`, missing or unauthorized source/parent pages return uniform `404`, a subtree containing pages you cannot move returns `403`, and an occupied destination returns `409`. A move that would let more people or API keys read a page returns `409 confirmation_required` until it is retried with `confirmWiderAccess: true` (MCP and `PATCH /api/admin/doc`). |
| `tree` | `reorder_tree` | Updates folder ordering in `folder_meta` (`meta.json` structure) with optional `expectedVersion` check. |
| `delete` | `delete_doc` | Soft-deletes a document so it can be recovered later via `restore_revision`. A page that still has child pages returns `409 has_children`. |
| `admin` | `restore_revision` | Restores any prior revision (or soft-deleted document) atomically as a new version. |

**MCP Resources & Built-In Prompts (`read` scope):**
- **Resources (`nextstian://<space>/<path>`)**: Lists and reads live Markdown/MDX documents via `nextstian://{space}/{+path}`, strictly filtered to authorized spaces and `pathPrefixes`.
- **Prompts**: `review_document` (structured technical, MDX/Math/Mermaid/OpenAPI syntax, and link audit), `draft_section_patch` (optimistic-lock `expectedVersion` section drafting workflow), and `summarize_space_overview` (authorized directory tree and recent updates synthesis). Unauthorized or hidden targets uniformly return side-channel-free `ResourceNotFound` (`Document or space not found`).

---

## Quick Start

### Option A: Zero-Config Local Dev & Trial (Embedded PGlite)

**Requirements:** Node.js **22+** (no external PostgreSQL needed!)

```bash
git clone https://github.com/caspianchan31/nextStian.git
cd nextStian
npm install
npm run setup   # Bootstraps BETTER_AUTH_SECRET in .env.local & initial Owner account
npm run dev     # Auto-initializes embedded PGlite (PG 19) and starts on http://127.0.0.1:3000
```

> **Windows PowerShell note:** If execution policy blocks `npm.ps1`, use `npm.cmd install`, `npm.cmd run setup`, and `npm.cmd run dev`.

**Local production build:**

```bash
npm run db:migrate
npm run build
npm run start   # Serves on http://127.0.0.1:3000
```

1. Open `http://127.0.0.1:3000/docs` (redirects to `/docs/main`) to browse the starter documentation.
2. Sign in at `http://127.0.0.1:3000/login` with your Owner account (or complete `/setup` if using `NEXTSTIAN_SETUP_TOKEN`).
3. Open `http://127.0.0.1:3000/keys` to issue a user-bound scoped API key (e.g. `read` + `write`) and test it immediately in `/playground` or connect Claude Code / Cursor below.

> **PGlite concurrency note:** Embedded PGlite acquires an exclusive process lockfile (`.nextstian/pglite/.nextstian-pglite.lock` with PID tracking, stale-lock recovery, and automatic takeover when a container restarts with the same PID). If a second live process (`docs:import`, `docs:export`, `db:migrate`, or another server) tries to open the same PGlite data directory while NextStian is running, it exits immediately with a lock-conflict error naming the active PID rather than corrupting data. Stop the running server before running CLI commands against the same PGlite directory (in the extremely rare case of OS PID reuse leaving a false conflict after a crash, confirm no NextStian process is active and manually delete `.nextstian/pglite/.nextstian-pglite.lock`), or configure `DATABASE_URL` with PostgreSQL via Docker Compose below for multi-process access.

---

## Self-Hosting with Docker Compose

Production deployments run NextStian alongside official **`postgres:19-alpine`** (aligned with `@electric-sql/pglite@0.6.4`'s PostgreSQL 19.0 major version, mounting the named volume at `/var/lib/postgresql` per PostgreSQL 18+/19's official container layout).

### 1. Configure `.env` and Start

```bash
cp .env.example .env
```

Edit `.env` and set strong random values for:
- `POSTGRES_PASSWORD` — PostgreSQL password
- `BETTER_AUTH_SECRET` — at least 32 random characters (`openssl rand -base64 32`)
  - It also derives the encryption key for stored API key copies. After changing it, existing keys still authenticate but can no longer be copied from `/keys`.
- `NEXTSTIAN_SETUP_TOKEN` — one-time first-run token (`openssl rand -hex 24`)
- `BETTER_AUTH_URL` and `NEXTSTIAN_ALLOWED_HOSTS` — required when serving behind a reverse proxy (e.g. `https://docs.example.com` and `docs.example.com`)

Start the stack (the container automatically runs idempotent Drizzle SQL migrations before starting Next.js):

```bash
docker compose up -d --build
```

Visit `http://127.0.0.1:3000/setup`, enter your `NEXTSTIAN_SETUP_TOKEN` to create the initial Owner account, and then remove `NEXTSTIAN_SETUP_TOKEN` from `.env` and restart `nextstian`.

> **Reverse proxy (HTTPS) & rate limiting:** `docker-compose.yml` binds `127.0.0.1:3000` by default. Public deployments **must** sit behind a reverse proxy (Nginx, Caddy, or Traefik) that terminates TLS, forwards `Host` and `X-Forwarded-Proto: https`, and sets `BETTER_AUTH_URL=https://docs.example.com`, `NEXTSTIAN_ALLOWED_HOSTS=docs.example.com`, and `NEXTSTIAN_TRUST_PROXY=1`. Choose `NEXTSTIAN_TRUST_PROXY_HEADER` to match your proxy: use `x-forwarded-for` (default, with `NEXTSTIAN_TRUST_PROXY_HOPS=1` or your exact trusted hop count) when your proxy appends the client IP to the rightmost entry of `X-Forwarded-For`, or set `NEXTSTIAN_TRUST_PROXY_HEADER=x-real-ip` when your proxy overwrites `X-Real-IP` (this reads **only** `X-Real-IP` and completely ignores any client-supplied `X-Forwarded-For`). Leave `NEXTSTIAN_TRUST_PROXY` unset for direct local/loopback usage so spoofed headers are ignored.

### 2. CLI Operations (Migrations, Setup, Import & Export)

Run locally (or prefix with `docker compose exec nextstian` in Docker; the container already injects `DATABASE_URL` and runtime env vars from `.env` / `docker-compose.yml`, and you can pass `-it` for interactive `npm run setup` so passwords are not exposed in process arguments):

```bash
# Run Drizzle SQL migrations and ensure default space `main` exists
npm run db:migrate

# Interactive Owner bootstrap / local secret setup
# Inside Docker: docker compose exec -it nextstian npm run setup
npm run setup

# Import a folder of Markdown/MDX + meta.json into space `main`
# (Use `--mode replace --confirm-replace` to replace all existing docs in the space)
npm run docs:import -- ./path/to/docs

# One-way export of space `main` to a clean Markdown/MDX + meta.json directory
npm run docs:export -- ./export-docs
```

You can also upload or download ZIP bundles directly from the web UI via the admin import/export endpoints (`/api/admin/import` and `/api/admin/export`).
Add `assets=1` to the export to include the images the exported pages link to: they go under `assets/` with relative links that work after unzipping, listed with checksums in `manifest.json` (the v2.3 backup manifest format). Importing that ZIP restores the images and rewrites the links. Only pages the caller can read, and their images, are exported; images are capped at 100 MiB per export.
Linked videos are included while each is at most 25 MiB and the archive stays within the same 100 MiB and 2000 files. Videos that do not fit are listed under `assets.skipped` in `manifest.json` (reason `too_large` or `bundle_limit`), keep their absolute links, and are reported in the `X-Nextstian-Skipped-Assets` response header and in the import result as `skippedAssets`. Backups (`npm run backup`) and `npm run assets:migrate` copy every video, streamed and checksummed, with no size cap.

### 3. Upgrading from v0.1 to v0.2

> **Important:** Run `npm run migrate:v01` **before** starting the v0.2 server for the first time (do not boot v0.2 first and edit docs before migrating). If v0.2 has already seeded untouched starter docs, `migrate:v01` will cleanly backfill v0.1 history; however, if any target path was already edited in v0.2 by a user or API key with diverging content, `migrate:v01` aborts with a non-zero exit code so no edits or history are silently lost.

To migrate an existing v0.1 file-based instance (`content/docs/`, `.nextstian/revisions/`, `.nextstian/api-keys.json`, `.nextstian/stats.json`) into PostgreSQL / PGlite without losing revision history or invalidating issued API keys:

```bash
# 1. Run migrations and create your initial Owner account
npm run db:migrate
npm run setup

# 2. Preview migration safely without writing to the database
npm run migrate:v01 -- --from /path/to/v01-nextstian --dry-run

# 3. Execute idempotent migration (binds migrated v0.1 API keys to the Owner)
npm run migrate:v01 -- --from /path/to/v01-nextstian --owner-email owner@example.com --space main
```

`migrate:v01` validates all documents and `meta.json` files, preserves historical revision snapshots (including soft-deleted docs), keeps existing SHA-256 API key hashes and revocation states intact so issued `sk_doc_...` keys keep working immediately, syncs `space_stats`, and marks the space as seeded (`spaces.seeded_at`).

### 4. PostgreSQL Backup & Restore

Store database backups separately from `BETTER_AUTH_SECRET`: anyone holding both can decrypt the stored API key copies.

**One command for the database, attachments and a manifest.** Each backup is a new folder with the database (`database.dump` or `database.tar.gz`), every attachment read through the configured storage (local or S3-compatible), and `manifest.json` listing the version, the migration, the attachment count and SHA-256 checksums. Restoring checks the manifest and every file first and changes nothing if one is edited or missing. `BETTER_AUTH_SECRET` is not in the folder; keep it somewhere else.

```bash
# PostgreSQL with Docker Compose, run on the host next to docker-compose.yml
./scripts/backup.sh backups/nextstian-2027-01-01
./scripts/restore.sh backups/nextstian-2027-01-01 --confirm   # stop writes first, then docker compose up -d

# Embedded PGlite, with the server stopped
npm run backup -- backups/nextstian-2027-01-01
npm run restore -- backups/nextstian-2027-01-01 --confirm     # keeps the old data directory under a new name
```

The database-only commands below still work.

```bash
# Compressed custom-format backup
docker compose exec -T postgres \
  pg_dump -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" --format=custom \
  > nextstian-backup.dump

# Restore into a PostgreSQL 19 database
docker compose exec -T postgres \
  pg_restore -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" --clean --if-exists \
  < nextstian-backup.dump

# Plain SQL backup / restore alternative
docker compose exec -T postgres pg_dump -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" > nextstian-backup.sql
docker compose exec -T postgres psql -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" < nextstian-backup.sql
```

**Embedded PGlite (no `DATABASE_URL`).** Stop the server first. The backup covers the database only; copy the attachment directory (`NEXTSTIAN_ASSETS_DIR`, default `.nextstian/assets`) separately.

```bash
npm run pglite:backup -- ./nextstian-pglite.tar.gz
npm run pglite:restore -- ./nextstian-pglite.tar.gz --confirm   # keeps the old data directory under a new name
```

### 5. Attachment Storage

- **Deleted images stay for 30 days.** Deleting an image only marks it. Space managers can restore it under "已删除的图片" in the space settings. A background job removes the stored file after 30 days. Files of a deleted space are kept for 30 days the same way, so a database backup can still be restored with its images. Deleted images do not count toward the space's image total.
- **Read cache for S3.** With S3 storage, recently read images are kept on local disk, least recently used first out. Size: `NEXTSTIAN_ASSET_CACHE_MAX_MB` (default `5120`, `0` turns it off). Location: `NEXTSTIAN_ASSET_CACHE_DIR` (default `<data dir>/asset-cache`); give every instance its own directory. Permission checks run before the cache is read.
- **When storage is down.** Uploads answer `503 storage_unavailable` and nothing is saved. `/api/health/ready` reports `storage` as `ok`, `unavailable` or `timeout` with a 2 second limit, and only the database decides readiness.
- **Moving between local disk and S3.** Configure both stores, then run the copy. It reads every copy back and compares SHA-256 checksums, and it never deletes source files. Switch the storage settings only after a run reports no failures; it is safe to run again.

```bash
npm run assets:migrate -- --to s3 --dry-run
npm run assets:migrate -- --to s3          # or --to local; exits 1 unless every asset is verified
```

---

## Connect Claude Code & Cursor

### Plugins and one-step setup

Sign in to your instance and open `/keys`. The "接入 AI 客户端" (Connect AI clients) panel has a copyable setup prompt for your AI, one-click install links for Cursor and VS Code, and commands for Claude Code and Codex. The default is OAuth, and neither the prompt nor the links contain a key. An AI running in the cloud, over SSH, or in a container or sandbox pairs with a short code instead: it shows you a code and a link, you approve on the site, and it fetches its own token (RFC 8628 device authorization, see [`docs/guides/oauth-mcp.md`](docs/guides/oauth-mcp.md)). On the consent page, check the callback address or the code, then choose the spaces, permissions, write mode (proposals by default), page scope, and validity period. You can change or revoke the grant later in `/keys`. Use an API key if OAuth sign-in fails. OAuth sign-in from Cursor and VS Code has not been verified in the editors themselves.

```bash
# Claude Code: the plugin brings the MCP server and two skills. Run /mcp in a session to sign in.
claude plugin marketplace add caspianchan31/nextStian
claude plugin install nextstian@nextstian --config instance_url=https://docs.example.com

# Codex: add the server yourself; the plugin (skills only) is optional.
codex mcp add nextstian --url https://docs.example.com/api/mcp
codex plugin marketplace add caspianchan31/nextStian
codex plugin add nextstian@nextstian
```

To use an API key, install `nextstian-apikey` instead and run `/plugin configure nextstian-apikey@nextstian` inside Claude Code.

### OAuth 模式（推荐给支持 MCP OAuth 的 Agent）

支持 Protected Resource Metadata 和 OAuth 2.1 Authorization Code + PKCE 的 Agent 只需要配置 MCP URL。首次连接会自动发现授权服务器并打开浏览器登录，之后使用 refresh token 续期。

```json
{
  "mcpServers": {
    "nextstian": {
      "type": "http",
      "url": "https://<你的域名>/api/mcp"
    }
  }
}
```

详细流程和不支持 OAuth 时的 API Key 兼容方案见 [`docs/guides/oauth-mcp.md`](docs/guides/oauth-mcp.md)。

### Claude Code (CLI)

```bash
claude mcp add --transport http nextstian http://127.0.0.1:3000/api/mcp \
  --header "Authorization: Bearer $NEXTSTIAN_API_KEY"
```

### Project `.mcp.json` (Claude Code / Generic Streamable HTTP MCP)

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

### Cursor (`.cursor/mcp.json`)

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

### Direct AI / LLM Markdown Endpoints (`llms.txt` & Content Negotiation)

```bash
# Site-wide LLM index (accepts optional Bearer API key for authenticated visibility)
curl http://127.0.0.1:3000/llms.txt

# Complete concatenated corpus
curl http://127.0.0.1:3000/llms-full.txt

# Single-page Markdown via .md suffix or HTTP Accept header (default space: main)
curl http://127.0.0.1:3000/docs/main/mcp/overview.md
curl -H "Accept: text/markdown" http://127.0.0.1:3000/docs/main/mcp/overview
```

---

## Architecture & Security Model

```text
  Human (Browser)                       AI Agent (Claude Code / Cursor / Codex)
        │                                          │
        │ Better Auth Session Cookie               │ Bearer sk_doc_... (User-Bound + Scoped)
        ▼                                          ▼
  ┌────────────────────────────────────────────────────────────────────────────┐
  │  NextStian (Next.js 16 App Router + Fumadocs 17 · Mandatory Principal)     │
  │  ├── /docs/main/..., /edit, /keys, /proposals, /spaces (Liquid Glass UI)   │
  │  ├── /api/auth/*, /setup, /login, /invite/*     (Better Auth + Invites)    │
  │  ├── /api/mcp                                   (20 Tools · Res · Prompts) │
  │  ├── /api/admin/spaces/*/webhooks               (HMAC-SHA256 + SSRF Guard) │
  │  ├── /llms.txt, /llms-full.txt, *.md            (Live AI Index & Negotiate)│
  │  ├── /api/search                                (Local zbsearch · No LLM)  │
  │  └── MDX Whitelist + Mermaid + KaTeX + OpenAPI  (No arbitrary JS execution)│
  └───────────────────┬────────────────────────────────────┬───────────────────┘
                      ▼                                    ▼
       PostgreSQL 19 + Drizzle ORM               Markdown/MDX + meta.json
       (Docker Compose in Prod /                 Import & One-Way Export
        Embedded PGlite in Local Dev)            (CLI & Web ZIP · fflate)
```

Security defaults built in from day one:

- **Better Auth + Invite-Only Access**: Self-registration is closed by default. New team members join only through admin-issued expiring invite links (`/invite/[token]`). Initial Owner setup requires either local CLI (`npm run setup`) or a one-time `NEXTSTIAN_SETUP_TOKEN`. Optional GitHub and Google OAuth activate only when configured.
- **User-Bound Scoped API Keys**: API keys (`sk_doc_...`) are verified against SHA-256 hashes and bound to their creator (`user_id`). The server also stores an AES-256-GCM encrypted copy, keyed from `BETTER_AUTH_SECRET`, so the signed-in creator (and no one else) can copy the key again from `/keys` in any browser. Effective permissions are always computed as `Key scopes ∩ Creator permissions`, alongside strict path-prefix allowlists.
- **No Arbitrary Code Execution in MDX**: User- and AI-written MDX is parsed into AST and rendered strictly against a safe component whitelist (`Callout`, `Cards`, `Card`, `Steps`, `Step`, `Tabs`, `Tab`, `Accordions`, `Accordion`, `OpenAPI`) with quoted string props only — untrusted writes cannot execute JavaScript on the server or client.
- **Host Allowlist & Origin Defense**: `dev`, `start`, and `docker-compose.yml` bind to `127.0.0.1` by default. Unrecognized `Host` headers receive `403` unless listed in `NEXTSTIAN_ALLOWED_HOSTS`, and cross-origin state-changing requests are rejected. Authenticated responses carry `Cache-Control: private, no-store`.
- **Path Normalization & Space Isolation Readiness**: All paths are canonicalized (rejecting `..`, backslashes, and encoded traversal), deduplicated case-insensitively per space in PostgreSQL, and read through a mandatory `principal` parameter across pages, search, stats, `/llms.txt`, MCP, and exports.

---

## Verification & Tech Stack

**Core Stack:** Next.js 16 · React 19 · TypeScript · Fumadocs (`fumadocs-core` / `fumadocs-ui`) · PostgreSQL 19 · Drizzle ORM · `@electric-sql/pglite@0.6.4` · Better Auth · `fflate` · Tailwind CSS v4 · `@modelcontextprotocol/server` · `motion` · `cmdk` · `sonner` · `@number-flow/react` · `@tanstack/react-table` · `@floating-ui/react` · Shiki · Vitest.

Run the local verification suite (Drizzle migrations, TypeScript checks, unit/integration tests, production build, and end-to-end HTTP/MCP verification):

```bash
npm run db:migrate
npm run types:check
npm test
npm run build && npm run verify
```

---

## FAQ

### How is NextStian different from standard Fumadocs?
Standard Fumadocs excels at static/read-only developer documentation sites. **NextStian keeps the native Fumadocs engine and MDX + `meta.json` content model**, then turns it into a **live human + AI collaborative documentation platform**: transactional PostgreSQL storage (with embedded PGlite for zero-config local dev), Better Auth accounts and invitations, multi-space RBAC, a full 20-tool read/write Streamable HTTP MCP server (with Resources & Prompts), AI Proposal Diff approval, Outbound Webhooks with SSRF defense, inline OpenAPI / Mermaid / KaTeX rendering, user-bound scoped API keys, and Markdown/MDX import/export.

### Does NextStian require an external database or LLM API keys to get started?
**No.** When `DATABASE_URL` is unset, NextStian automatically runs on embedded **PGlite** (PostgreSQL 19.0 inside Node.js) with zero external setup. When you are ready for team or production hosting, switch to PostgreSQL 19 via `docker compose up -d`. NextStian also has **zero built-in LLM dependencies** and does not require `pgvector` — Ask AI and search run locally on a PostgreSQL full-text index, with Fumadocs' zbsearch answering while the index is being built.

### Can I still import from or export to Markdown/MDX and Git?
Yes. NextStian treats Markdown/MDX + `meta.json` as a first-class **import and one-way export** format via both CLI (`npm run docs:import`, `npm run docs:export`) and Web ZIP (`/api/admin/import`, `/api/admin/export`). PostgreSQL remains the single transactional source of truth so concurrent edits, revisions, and permissions stay consistent.

### How does NextStian stop AI agents from overwriting human edits or injecting malicious code?
Two guardrails work together: (1) PostgreSQL transactions + `expectedVersion` optimistic locking on `patch_section`, `replace_doc`, and `reorder_tree` atomically reject stale writes with `version_conflict`, while every accepted write records an attributed rollback revision; (2) the custom MDX renderer only allows whitelisted Fumadocs UI components with string attributes and never evaluates arbitrary JSX expressions or JavaScript.

### Can I self-host NextStian for my team or open-source project?
Yes. Deploy with `docker compose up -d` behind an HTTPS reverse proxy (Nginx, Caddy, or Traefik). NextStian is 100% open-source under the **GNU AGPL-3.0** license with zero enterprise feature gating.

---

## License

NextStian is open-source software licensed under the **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)**.

## v1.0 API compatibility notice

The user-approved v1.0 compatibility exception makes `expectedVersion` required for existing-document `patch_section`, `replace_doc`, and batch `patch_section` / `replace_doc` / `replace` / `update_frontmatter` operations. Calls that omit it are rejected before the transaction begins, so a batch cannot partially write. A stale value returns `version_conflict` and rolls back the whole batch.

Migration for callers is to read the document first, copy its returned integer `version` into every existing-document operation's `expectedVersion`, retry after re-reading on `version_conflict`, and leave `create_doc` / `create` operations unchanged. The standalone `update_frontmatter` tool remains optional. The Playground templates include the required field.
