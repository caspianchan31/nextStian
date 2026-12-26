# NextStian Roadmap

NextStian is an open-source (**AGPL-3.0**) AI-native documentation platform built on **Fumadocs** and **Next.js**, designed so humans and AI coding agents (**Claude Code**, **Cursor**, **Windsurf**, **Codex**) can safely co-author the same documentation over a high-openness **Streamable HTTP MCP** server.

## Core Architectural Principles

- **100% Open Source (Zero Feature Gating)**: All capabilities — including multi-space RBAC, approval workflows, attachments, audit trails, and future SSO — ship in the open-source AGPL-3.0 codebase. Commercial dual-licensing, managed hosting, and enterprise support sustain development without crippling the community edition.
- **Single-Backend Integrity (PostgreSQL + Drizzle ORM)**: Starting in v0.2, PostgreSQL is the single source of truth for documents, revisions, users, spaces, and scoped API keys. **PGlite** powers zero-config local development and trial runs using the exact same Drizzle schema and SQL migrations, while **Docker Compose** is the primary self-hosting deployment target. Markdown/MDX + `meta.json` remains a first-class import/export format.
- **Zero Built-In LLM Lock-In**: Web-side `Ask AI` stays lightweight, local, and model-agnostic (fast search + deep-link section citations + copyable prompts), leaving reasoning to the user's preferred AI coding client. Vector search (`pgvector`) is deferred until real corpus demand justifies an optional embedding pipeline.
- **Defense-in-Depth Security**: Whitelist-only MDX AST rendering (zero arbitrary JS execution), mandatory `principal` scoping across every read/write/export surface, optimistic version locking (`expectedVersion`), and least-privilege static API keys (`Key ∩ Creator`).

---

## Release Milestones

### v0.1 — Local-First MVP *(Released)*
- Native Fumadocs 17 + Next.js 16 App Router engine with live disk reload
- 16-tool read/write Streamable HTTP MCP server (`/api/mcp`) with static scoped API keys & path prefixes
- Section-level optimistic locking (`expectedVersion`) + attributed revision snapshots & rollback
- `/llms.txt`, `/llms-full.txt`, `*.md`, and `Accept: text/markdown` content negotiation
- Fumadocs two-zone sheet × Apple Liquid Glass UI (Light & Obsidian Dark, 3-pane MDX editor, MCP Playground, Scoped Key Manager, Ask AI drawer, `⌘K` Spotlight)

### v0.2 — PostgreSQL Core, Auth & Self-Hosting Foundation *(Released)*
- **Storage Migration**: Migrate documents, `meta.json` trees, revisions, API keys, and stats from local files to **PostgreSQL** via **Drizzle ORM** (single schema/migrations driving both **PGlite** for local dev/trial and **PostgreSQL** in production/CI).
- **Atomic Transactions & Locking**: Transactional document + revision writes, case-insensitive unique path constraint `(space_id, lower(path)) WHERE deleted_at IS NULL`, and `expectedVersion` added to `reorder_tree`. All 16 MCP tool signatures remain backward-compatible.
- **Multi-User Auth**: **Better Auth** (Drizzle adapter) with Email + Password + Invite-only onboarding (self-signup disabled by default; optional GitHub/Google OAuth when env vars are provided).
- **Hijack-Proof Initial Setup**: Bootstrap the first Owner account via CLI or one-time `NEXTSTIAN_SETUP_TOKEN` wizard (never an unauthenticated open registration page).
- **Default Space & Mandatory Principal**: Reserve `space_id` across tables, introduce default space `main` (`/docs/main/...` with `/docs` redirecting), bind API keys to creating users, and make `principal` a required parameter in `buildSource(principal)`.
- **Import / Export & Docker Compose**: Web ZIP + CLI folder import/export for Markdown/MDX + `meta.json`; production `docker-compose.yml` + `ghcr.io/caspianchan31/nextstian` image.

### v0.3 — Multi-Spaces & Strict Permission Isolation *(Released)*
- Full **Spaces** management (`public`, `internal`, `private`; new spaces default to `private`; unauthorized access returns `404`).
- Space-scoped members and roles; effective API Key permissions computed as **`Key grants ∩ Creator permissions`**.
- Unified `principal` enforcement and **"Identity × Endpoint" security matrix test suite** covering `/docs`, `generateMetadata`, shell sidebar tree, `.md`/content negotiation, `/llms.txt`, `/llms-full.txt`, `/api/search`, `/api/stats`, signatures, and exports.
- Per-space isolated search indexes and `Cache-Control: private, no-store` on authenticated responses.

### v0.4 — Tiered AI Proposals, Attachments & Technical Rendering *(Delivered — PR #3)*
- **Proposal / Draft Approval Workflow**: Per-Key `write_mode` (`direct` vs `propose`). Propose-only AI agents submit content diffs bound to `baseVersion`; human editors review side-by-side/unified Diffs in `/proposals` (Screen C) and approve or reject (stale proposals persist `status = 'stale'` before returning `409 version_conflict`).
- **Attachments & MCP Media Tools**: Unified storage abstraction defaulting to local persistent volume (`NEXTSTIAN_ASSETS_DIR`) with optional S3 / Cloudflare R2 backend via Node native AWS SigV4 + `fetch` (zero bundled MinIO or AWS SDK). Auth-gated delivery routes with `nosniff` + `CSP: default-src 'none'; sandbox`, strict magic-byte validation (`PNG / JPEG / WebP / GIF / AVIF ≤ 10MB`, no SVG), Screen D Asset Drawer integrated into the Editor, and single-use short-lived upload URLs via MCP `create_asset_upload` + `list_assets` (19 MCP tools total).
- **Technical Rendering**: Safe whitelist support for **Mermaid** diagrams (`securityLevel: 'strict'`, `htmlLabels: false`, light/dark theme sync + zoom lightbox) and **KaTeX** server-side math (`remark-math` integrated into both `validate.ts` and `render.tsx` with `trust: false` and sandbox tests).

### v0.5+ — Ecosystem & Scale
- OpenAPI / Swagger interactive reference rendering
- Outbound Webhooks on document events (with SSRF private-IP protection)
- MCP Resources, MCP Prompts, and multi-document transactional batch writes
- OIDC SSO (when real team demand arises, restricted to site admins)
- Database-level CJK bigram `tsvector` full-text search & optional `pgvector` semantic retrieval migration
