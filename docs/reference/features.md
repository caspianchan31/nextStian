# Features, architecture and FAQ

[简体中文](features.zh-CN.md) · Back to the [README](../../README.md)

Moved from the README on 2027-01-01. It describes each feature in detail.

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

## Core Features

- **Single-Backend PostgreSQL + Drizzle ORM (Zero-Config PGlite Locally)**: Documents, `folder_meta` navigation trees, revision history, spaces, users, invitations, and API keys live in one PostgreSQL schema. Leave `DATABASE_URL` unset for local development or trials and NextStian automatically boots embedded **PGlite** (`@electric-sql/pglite@0.6.4`, PostgreSQL 19.0) using the exact same Drizzle migrations; deploy to production with **PostgreSQL 19** via Docker Compose.
- **Markdown/MDX + `meta.json` Import & One-Way Export**: Seed starter docs automatically from `content/docs/` on an empty database, bulk-import existing Markdown/MDX + `meta.json` folders or ZIP archives, and export clean Markdown/MDX + `meta.json` bundles at any time via CLI (`npm run docs:import`, `npm run docs:export`) or Web ZIP.
- **Multi-Spaces & Strict 404 Isolation**: Organize docs into `public`, `internal`, and `private` spaces (defaulting to `private`), with space-level roles (`owner`, `admin`, `editor`, `viewer`), per-space `allow_mcp_write` kill switches, and unified `404` isolation for unauthorized private spaces across every page, search, `/llms.txt`, stats, asset, and MCP endpoint.
- **Tiered AI Proposal Approval Workflow (`write_mode`)**: Issue API keys in `propose` mode (the default for new keys) or `direct` mode (immediate live write, chosen explicitly). `propose` mode sends sandboxed draft proposals via `/api/mcp` for `create_doc`, `patch_section`, `replace_doc`, `update_frontmatter`, and `batch_write`, while blocking destructive tree/delete/restore operations as well as REST write endpoints `/api/admin/doc` and asset delete/restore with `403`; images they upload stay visible only to the uploader and reviewers until a proposal using them is approved). Human editors inspect side-by-side/unified Diffs in `/proposals`, approve or reject pending proposals, and cleanly dismiss `stale` proposals (`409 version_conflict` never overwrites live edits).
- **Outbound Webhooks with SSRF Defense & HMAC-SHA256 Signing**: Configure per-space webhook subscriptions in `/spaces/[slug]` across 7 lifecycle events (`doc.created`, `doc.updated`, `doc.deleted`, `doc.restored`, `proposal.created`, `proposal.approved`, `proposal.rejected`), signed with `X-NextStian-Signature-256` (`HMAC-SHA256(secret, "${timestamp}.${rawBody}")`). Strictly enforces public `https://` targets by blocking all private IPv4/IPv6, loopback, CGNAT, and cloud-metadata CIDRs after DNS resolution (DNS rebinding mitigation) and disabling 30x redirects (`redirect: 'manual'`), with delivery audit logs and one-click Test Ping. *(For non-production public HTTP debugging only, `NEXTSTIAN_WEBHOOK_ALLOW_HTTP=1` relaxes the scheme requirement while keeping private-IP SSRF blocks intact.)*
- **Page Comments & Review**: Page-scoped comment threads with @mentions, reviewer assignment, review bundles that group page revisions with pending proposals, a personal notification inbox, plain-language version-conflict explanations, and per-space retention and JSON export. Comments stay attached to stable page IDs and follow the existing space roles, ancestor page ACL and API key limits; they are visible to space participants only, never to anonymous readers.
- **Block Editing**: A Notion-style block editor, on by default in every space, with source mode always available and a per-space switch for admins. Pages stay stored as MDX, untouched content keeps its original bytes, components the editor cannot express are shown read-only, pages it cannot open fall back to source, and `npm run editor:rollback` turns it off again.
- **Asset Media Library & MCP Short-Lived Upload URLs**: Upload images (`PNG`, `JPEG`, `WebP`, `GIF`, `AVIF` ≤ 10 MiB; strict magic-byte validation, no SVG) and videos (`MP4`, `WebM`, `MOV`, 500 MiB by default via `NEXTSTIAN_ASSET_MAX_VIDEO_MB`; streamed to storage, S3 multipart above 8 MiB, served with HTTP `Range` and played with `<Video src title />` in `.mdx` pages) via the Editor Asset Drawer or MCP `create_asset_upload` single-use presigned tokens (`PUT /api/assets/upload/[token]`). Stores to a local persistent volume (`NEXTSTIAN_ASSETS_DIR`, zero MinIO) by default with optional S3 / Cloudflare R2 via Node native AWS SigV4 + `fetch`, and serves with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, and `Cache-Control: private, no-store` on non-public/authenticated requests.
- **Safe Technical Rendering (Mermaid, KaTeX & Inline OpenAPI)**: Server-side KaTeX math (`$...$` and `$$...$$`) via Pandoc-strict `remark-math` with `trust: false`, client-side Mermaid architecture diagrams (`securityLevel: 'strict'`, `htmlLabels: false`, Ceramic Light / Obsidian Dark theme sync + zoom lightbox), and native interactive **OpenAPI 3.0/3.1** reference cards rendered from fenced ```` ```openapi ```` YAML/JSON blocks (zero remote `$ref` fetching, YAML alias-bomb protection, parameter tables, JSON examples, and one-click `curl` copy).
- **High-Openness Streamable HTTP MCP Server (`/api/mcp`)**: Built on `@modelcontextprotocol/server`, exposing **20 granular tools** (including atomic multi-document `batch_write`), **`nextstian://<space>/<path>` MCP Resources**, and **3 built-in collaboration Prompts** (`review_document`, `draft_section_patch`, `summarize_space_overview`) with hardened Path Guard validation.
- **Transactional Optimistic Locking (`expectedVersion`) & Atomic Revisions**: Document edits and revision snapshots commit in the same PostgreSQL transaction. `patch_section`, `replace_doc`, and `reorder_tree` support `expectedVersion` checks so concurrent human or AI writes fail cleanly with `version_conflict` instead of overwriting each other.
- **OAuth 2.1 MCP Authorization & User-Bound Scoped Keys**: MCP clients can use Protected Resource Metadata, dynamic public localhost registration, Authorization Code + PKCE, and refresh-token rotation. OAuth tokens and `sk_doc_...` keys share the same live scope, space, page ACL, path-prefix, role, and `allow_mcp_write` intersection. Only SHA-256 hashes of authorization codes and tokens are stored, and dynamically registered clients receive no client secret.
- **Zero-LLM AI Consumption & Local Multilingual Search**: Serves live `/llms.txt`, `/llms-full.txt`, `/docs/main/<slug>.md`, and HTTP `Accept: text/markdown` negotiation, while web Ask AI, `/api/search` and MCP `search_docs` run on a local PostgreSQL index (also on PGlite) — no external LLM keys and no `pgvector` required. Results can be filtered by space, page subtree, author, update time and content type, and each one carries a `/cite/<pageId>/<version>` link. See [docs/guides/search.md](../guides/search.md).
- **Search Index Operations**: Edited pages are re-indexed on the next search. After an upgrade or a bulk import the index is built in the background, and searches use zbsearch until it is complete. `npm run search:reindex` (`-- --force` to redo everything) builds it in resumable batches; with PGlite, stop the server first. Administrators read index health from `GET /api/search/status` and start a rebuild with `POST`. `NEXTSTIAN_SEARCH_ENGINE=memory` turns the index off.
- **Fumadocs Minimalism × Apple Liquid Glass UI**: Clean two-zone reading sheet in Ceramic Light and Obsidian Dark modes, topped with a floating Liquid Glass navigation island (`motion` spring indicator) that shows the pending-proposal count, `cmdk` Spotlight palette, and `sonner` notifications.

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

## Verification & Tech Stack

**Core Stack:** Next.js 16 · React 19 · TypeScript · Fumadocs (`fumadocs-core` / `fumadocs-ui`) · PostgreSQL 19 · Drizzle ORM · `@electric-sql/pglite@0.6.4` · Better Auth · `fflate` · Tailwind CSS v4 · `@modelcontextprotocol/server` · `motion` · `cmdk` · `sonner` · `@number-flow/react` · `@tanstack/react-table` · `@floating-ui/react` · Shiki · Vitest.

Run the local verification suite (Drizzle migrations, TypeScript checks, unit/integration tests, production build, and end-to-end HTTP/MCP verification):

```bash
npm run db:migrate
npm run types:check
npm test
npm run build && npm run verify
```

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
