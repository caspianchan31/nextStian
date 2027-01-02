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

### v0.4 — Tiered AI Proposals, Attachments & Technical Rendering *(Released)*
- **Proposal / Draft Approval Workflow**: Per-Key `write_mode` (`direct` vs `propose`). Propose-only AI agents submit content diffs bound to `baseVersion`; human editors review side-by-side/unified Diffs in `/proposals` (Screen C) and approve or reject (stale proposals persist `status = 'stale'` before returning `409 version_conflict`).
- **Attachments & MCP Media Tools**: Unified storage abstraction defaulting to local persistent volume (`NEXTSTIAN_ASSETS_DIR`) with optional S3 / Cloudflare R2 backend via Node native AWS SigV4 + `fetch` (zero bundled MinIO or AWS SDK). Auth-gated delivery routes with `nosniff` + `CSP: default-src 'none'; sandbox`, strict magic-byte validation (`PNG / JPEG / WebP / GIF / AVIF ≤ 10MB`, no SVG), Screen D Asset Drawer integrated into the Editor, and single-use short-lived upload URLs via MCP `create_asset_upload` + `list_assets` (19 MCP tools total).
- **Technical Rendering**: Safe whitelist support for **Mermaid** diagrams (`securityLevel: 'strict'`, `htmlLabels: false`, light/dark theme sync + zoom lightbox) and **KaTeX** server-side math (`remark-math` integrated into both `validate.ts` and `render.tsx` with `trust: false` and sandbox tests).

### v0.5 — Ecosystem, Interactive OpenAPI, Webhooks & Official Manual *(Released)*
- **Inline OpenAPI 3.0/3.1 Reference Rendering & Math Hardening**: Native React interactive endpoint cards from fenced ```` ```openapi ```` YAML/JSON blocks (parameter tables, JSON response examples, one-click `curl` copy) with zero remote `$ref` fetching (zero SSRF), YAML alias-bomb protection, size/operation caps, and Pandoc KaTeX edge-case hardening.
- **Outbound Webhooks with SSRF Defense & HMAC-SHA256 Signing**: Per-space subscriptions across 7 document & proposal lifecycle events (`doc.created`, `doc.updated`, `doc.deleted`, `doc.restored`, `proposal.created`, `proposal.approved`, `proposal.rejected`), `X-NextStian-Signature-256` signing, full IPv4/IPv6/CGNAT/cloud-metadata CIDR blocklist, DNS rebinding mitigation, `redirect: 'manual'` enforcement, delivery audit logs, Test Ping, and Screen E management UI inside `/spaces/[slug]`.
- **20th MCP Tool (`batch_write`), MCP Resources, Prompts & Path Guard**: Atomic multi-document transactions (up to 20 ops / 2 MiB, `propose`-mode compatible), `nextstian://<space>/<path>` MCP Resources with strict space/prefix isolation, 3 built-in collaboration Prompts (`review_document`, `draft_section_patch`, `summarize_space_overview`), and hardened Path Guard validation.
- **Dual-Engine PG19 Test Suite, Stale Proposal Cleanup & Official Manual**: Real PostgreSQL 19 + PGlite dual-engine Vitest isolation (`test_w*` schemas), `stale` proposal rejection/cleanup UI + viewport-pinned approval workbench, and a comprehensive built-in NextStian v0.5 official manual in `content/docs/`.

## Forward Roadmap

The next release sequence follows the product decision to improve the human knowledge-base workflow while keeping AI and MCP as first-class collaboration paths. Dates are intentionally omitted until each release has a testable scope and a deployment target.

### v0.6 — Human Workspace *(Released in v1.0.0; exit criteria covered by tests since v1.6.1)*

This release completes the first Notion-oriented workflow on top of the existing MDX storage model.

Shipped as part of v1.0.0 (2026-12-28).

- Make page hierarchy and page-level access control the foundation of the release. A space remains the top boundary, while every document becomes a page node that can contain child pages.
- Finish the current quick-create flow for empty and populated spaces.
- Keep page title, description, and source content as distinct editing areas while preserving Markdown and MDX compatibility.
- Add page-level `inherit` and `restricted` access modes with `viewer`, `editor`, and `manager` grants. Effective access remains the intersection of space role, page ACL, API Key scope, and path prefix.
- Add child-page creation, page breadcrumbs, subtree move, permission-aware page actions for rename, delete, restore, and conflict-safe saves.
- Add recent pages, favorites, breadcrumbs, and persisted folder expansion state.
- Keep the current revision history, optimistic locking, AI drawer, MCP write tools, and proposal workflow unchanged.
- Add mobile coverage for the page action menu and new-page flow.

The release keeps `path` and `folder_meta` as compatibility projections for URLs, Markdown/MDX import and export, and MCP path prefixes. It does not include a block editor, a slash-command system, database pages, or a full storage rewrite.

Exit criteria require the empty-space and populated-space creation paths to work after refresh and space switching. Root, nested, and deep child pages must render with stable breadcrumbs. Viewer and read-only principals must not see write controls. Hidden pages and their descendants must return uniform 404 responses across page reads, trees, search, `llms.txt`, exports, attachments, proposals, and MCP. Rename, subtree move, delete, restore, page ACL, and version-conflict cases must be covered by the permission matrix. The existing MCP, REST, import/export, and revision tests must remain green.

### v0.7 — Production Operations *(Released in v1.0.0; exit criteria met in v1.6.1)*

This release makes self-hosted deployments easier to operate and recover.

- Add separate liveness and readiness checks with database and migration status.
- Add structured application and security events with a searchable audit view for space administrators.
- Move webhook delivery to a durable outbox and worker model with exponential backoff, idempotency, retry limits, and a dead-letter state.
- Add backup and restore commands with a documented restore drill for PGlite and PostgreSQL 19.
  - PGlite: `npm run pglite:backup` / `pglite:restore`, offline and database only, drilled by `tests/pglite-backup.test.ts`. PostgreSQL: `scripts/backup-postgres.sh`, `restore-postgres.sh` and `restore-drill.sh`. Attachments are backed up separately on both.
- Add migration preflight, failure handling, and rollback guidance without silently deleting user data.
- Expose basic request, webhook, and database timing metrics while preserving the existing privacy model.

The release does not promise managed hosting, Kubernetes operators, or a new observability vendor integration.

Exit criteria require a successful backup and restore drill on both supported database engines. A process restart must not lose a queued webhook. Readiness must fail when the database cannot serve requests. The Docker smoke job, dual-engine tests, security matrix, and `npm run verify` must cover the new operational surfaces.

### v0.8 — Identity and Team Interop *(Released in v1.0.0; exit criteria met in v1.6.1)*

This release adds organization identity without weakening the existing invite and password paths.

- Add administrator-configured OIDC Authorization Code flow with PKCE, state, nonce, issuer, and audience validation.
- Map group claims to spaces and existing `owner`, `admin`, `editor`, and `viewer` roles.
- Support account deactivation, session revocation, and clear handling when a group mapping is removed.
- Keep OIDC configuration restricted to site administrators and retain invite-only onboarding as a local fallback.
- Publish an identity migration guide and threat model before enabling the feature by default.

SCIM provisioning stays in evaluation until a real team workflow requires it. This release does not add a second authorization model or change the meaning of the current API key intersection rules.

Exit criteria require tests for login, callback failures, group-to-role mapping, revoked users, and cross-space isolation. Existing local authentication, API keys, MCP permissions, and proposal approval must behave the same for users who do not enable OIDC.

Setup and migration are described in [`docs/guides/oidc.md`](docs/guides/oidc.md) and the threat model in [`docs/security/oidc-threat-model.md`](docs/security/oidc-threat-model.md).

### v0.9 — Search and Retrieval *(Completed across v1.0.0, v1.2.0 and v1.3.0)*

This release improves search quality while keeping local, privacy-preserving operation as the default.

- Introduce PostgreSQL CJK bigram `tsvector` indexing with incremental updates and a rebuild command.
- Preserve a working search fallback for PGlite and for deployments that have not completed the index migration.
- Benchmark Chinese, English, mixed-language, path-prefix, permission-filtered, and recently updated document searches.
- Add an optional `pgvector` path behind an explicit feature flag and a documented embedding provider boundary.
- Keep embeddings disabled by default and never upload document content without an explicit deployment choice.

The release does not make a hosted LLM or a vector database a prerequisite for core search.

Exit criteria require a recorded search-quality and latency baseline, no cross-space or cross-prefix leakage, a resumable index rebuild, and a tested fallback path. The default install must continue to work without `pgvector` or an external model API.

### v1.0 — Stable Platform and Extension Surface *(Released)*

**状态：已完成（2026-12-28，发布号 `1.0.0`）**。稳定平台契约、页面 ID API、升级与灾备说明、安全复核、PGlite/PostgreSQL 19 双引擎验证、Docker smoke、真实浏览器回归和 155 正式部署均已收口。发布证据见 [`docs/releases/2026-12-28-v1.0.0-release.md`](docs/releases/2026-12-28-v1.0.0-release.md) 与 [`docs/security/2026-12-28-v1.0-review.md`](docs/security/2026-12-28-v1.0-review.md)。

This release follows the completion of the previous milestones and establishes a stable upgrade contract.

- Document and test the compatibility contract for the 20 MCP tools, Resources, Prompts, REST endpoints, import/export format, and database migrations.
- Keep the typed client or SDK decision deferred to v1.5 until repeated integrations justify a generated surface.
- Keep extension points deferred to v1.5 so ordinary integrations continue through the stable REST, MCP, and webhook contracts without a second plugin runtime.
- Revisit block editing and slash commands only after the MDX workflow, search, and permission model have stable telemetry.
- Complete an upgrade guide, security review, disaster-recovery rehearsal, and release checklist.
- Add OAuth 2.1 authorization code + PKCE for MCP clients, with discovery metadata, short-lived access tokens, refresh rotation, and the existing space/page/path ACL intersection.

**Post-1.0 product priority**：先收口人类工作区体验，再扩大协作和集成。默认新建页面只要求页面名称，系统生成 slug 和内部 `.mdx` 路径，路径移入高级设置；标题修改与 URL 重命名分开，页面树和权限面板以稳定 `document_id` 和可解释的继承链为主。完整版本顺序、API/MCP 兼容规则、开源复用和验收指标见 [`docs/planning/2026-12-29-post-1.0-product-plan.md`](docs/planning/2026-12-29-post-1.0-product-plan.md)。

### v1.0.1 — Page Safety and OpenAPI Fixes *(Released)*

Fixes orphaned child pages after deletion, unsafe page moves, and OpenAPI memory exhaustion and false refusals. See `docs/releases/2026-12-29-v1.0.1-release.md`. The order of later releases follows `docs/planning/2026-12-29-version-plan.md`.

### v1.0.2 — Drag to Reparent *(Released)*

Adds drag and drop in the sidebar page tree to change a page's parent. See `docs/releases/2026-12-29-v1.0.2-release.md`.

### v1.0.3 — Editing Safety Fixes *(Released)*

Tightens API key page-permission checks and keeps unsaved editor drafts. See `docs/releases/2026-12-29-v1.0.3-release.md`.

### v1.1 — Human Workspace Experience *(Released)*

This release makes the human knowledge-base workflow predictable while preserving the existing MDX storage model, stable `document_id` references, and page-level permission intersection.

- Make page creation title-only by default. The form shows a page name, parent page, and optional description, with no more than three first-screen fields.
- Generate the URL slug and internal `.mdx` path from the name, show a link preview and conflict warning before creation, and keep custom slug, file path, and `.md`/`.mdx` choices in advanced settings.
- Keep the page title, URL, and file path as separate fields. Renaming changes only the title. Link changes are explicit actions that show the old link, new link, reference impact, and a recoverable redirect strategy.
- Create child pages from the current page context and enter the editor with focus in the body. The page tree shows titles and breadcrumbs, while internal file paths remain developer-mode details.
- Explain effective permissions as the intersection of the Space role, inherited parent access, page ACL, API Key scope, and path prefix.
- Preserve API and MCP compatibility. Existing `path + title + content` calls continue to work, while `title + parentId + content` calls may let the server generate the path. Responses continue to return `path` and also expose `url`, `title`, and `generatedPath`.
- Keep the current MDX, revision, ACL, import/export, REST, and MCP contracts as the source of truth. This release does not introduce a block editor or a storage rewrite.

Moving a page with a parent picker shipped in v1.0.1.

Exit criteria and acceptance metrics require the following.

- Ordinary users create a page by entering one name, with no more than three first-screen fields.
- The title, sidebar, search result, and page header use the same display value. Title edits do not change the URL, while URL edits show an impact warning and a recoverable path.
- HTTP and MCP creation with only `title`, `parentId`, and `content` succeeds, and legacy `path` calls remain compatible.
- Empty and populated spaces support root and child page creation, automatic slug/path generation, direct editor entry, stable breadcrumbs, and refresh persistence.
- Page tree, search, direct links, exports, attachments, proposals, and MCP uniformly filter hidden pages and descendants. Viewer and read-only principals do not see write controls.
- The permission matrix covers rename, subtree move, delete, restore, page ACL, and version conflicts. Existing MCP, REST, import/export, and revision tests remain green.
- Browser coverage includes desktop and mobile browser flows for creation and page-tree workflows. The missing parent-page selection when moving a page is recorded separately.

### v1.2 — Reliability and Operations *(Released)*

This release closes the known availability and operations gaps before collaboration features add load.

- Bound memory use when large documents render concurrently. Measure first, then choose between render caching, concurrency limits, and tighter per-page totals.
- Add request, database, render and memory metrics with alerts.
- Let administrators list and revoke dynamically registered OAuth clients.
- Rehearse backup and restore against a copy of production data.
- Script build, backup, switch, health check and rollback for deployments.
- Keep the full test suite free of timeouts at default concurrency.

Exit criteria require the largest accepted document to survive concurrent reads on a 256 MB heap, a recorded restore drill, and one command each for deployment and rollback.
### v1.3 — Search and Knowledge Retrieval *(Released)*

This release makes the local search experience predictable on multilingual knowledge bases.

- Finish PostgreSQL CJK bigram indexing with incremental updates, resumable rebuilds, and an explicit index health view.
- Add search facets for space, page ancestry, author, update time, and content type while preserving page ACL filtering.
- Add query highlighting, path-aware ranking, and citation links that resolve to stable page IDs and revisions.
- Add a hybrid retrieval adapter with native PostgreSQL full-text search as the default and optional `pgvector` behind a feature flag.
- Add evaluation fixtures for Chinese, English, mixed-language, duplicate titles, restricted ancestors, and stale revisions.

The default installation remains local and does not upload document content or require an embedding provider. `pgvector` is an optional adapter, not a required storage layer.

Exit criteria require a recorded quality and latency baseline, no cross-space or cross-prefix leakage, a resumable rebuild that survives restart, and a documented fallback when the optional vector extension is unavailable.

### v1.4 — Collaboration and Review *(Released)*

This release improves human collaboration around pages while keeping the current MDX and revision model as the source of truth.

- Add page-scoped comments, mentions, reviewer assignment, and review threads with the existing page ancestor ACL.
- Add a personal notification inbox for mentions, review requests, proposal changes, and webhook failures. Delivery must be idempotent and revocable.
- Add review bundles that group related page edits and proposals without changing the stable page ID or revision contract.
- Add conflict explanations that show the competing revision and the safe next action instead of exposing raw `409` details.
- Add retention and export controls for comments and review events, with the same space and page isolation as documents.

The release does not introduce real-time collaborative text editing, a second comment database, or a new authorization model. Comments and review events remain attached to stable page IDs and inherit the current page ACL.

Exit criteria require comment, mention, review, notification, export, and deletion tests across owner, manager, editor, viewer, API Key, restricted ancestor, and cross-space cases. A retry must not duplicate a notification or review event. Browser coverage must include the page review flow on desktop and mobile.

### v1.5 — SDK, Integrations and Observability *(Released)*

This release makes stable integration easier without turning the server into a plugin marketplace.

- Publish generated TypeScript types and a small typed client for the versioned REST and MCP contracts.
- MCP plugins and one-step setup: Claude Code and Codex marketplaces in this repository, install links for Cursor and VS Code, and a copyable setup prompt on the connect panel. *(Released in v1.5.2.)*
- Version webhook event envelopes and publish a replay-safe signature and delivery contract.
- Add extension points for search providers, webhook sinks, and page actions through narrow server interfaces.
- Add OpenTelemetry-compatible traces and metrics at request, database, search, MCP, and webhook boundaries.
- Add a compatibility test matrix for Node 22, PostgreSQL 19, PGlite, Docker Compose, and the supported client packages.
- Let a key's creator copy it again from any browser. The server keeps a copy encrypted with a key derived from `BETTER_AUTH_SECRET`.

The release does not permit arbitrary server-side plugins or bypass principal, space, page, or path-prefix checks. Extensions receive a constrained context and cannot replace the authorization service.

Exit criteria require generated clients to pass contract tests against the running server, webhook replay to be idempotent, trace fields to exclude secrets and document bodies, and an upgrade guide to cover every versioned surface.

### v1.5.1 — Review Fixes *(Released)*

Fixes the highest-priority product review findings in search scope, sign-out, permissions, OAuth consent and destructive dialogs. See `docs/releases/2026-12-30-v1.5.1-release.md`.

### v1.5.2 — MCP Plugins *(Released)*

Adds installable Claude Code and Codex plugins, editor install links and a copyable setup prompt. See `docs/releases/2026-12-30-v1.5.2-release.md`.

### v1.6 — Identity and Governance *(Released)*

Released as v1.6.0. See `docs/releases/2026-12-30-v1.6.0-release.md` and `docs/guides/governance.md`. SCIM was evaluated and not adopted, so the SCIM duplicate-event criterion does not apply.

This release completes the organization lifecycle after the local and OIDC paths have proven stable.

- Harden OIDC group synchronization with dry-run previews, revocation reports, and explicit ownership of manually assigned memberships.
- Add optional SCIM provisioning only when the identity threat model and operational demand justify it.
- Add access reviews, expiring grants, service-account ownership, and auditable role changes for spaces and pages.
- Add audit export with redaction, retention policy, and page-ancestor filtering.
- Add administrator runbooks for account recovery, session revocation, key rotation, and emergency access.

SCIM remains optional and cannot create a second role model. Local invite-based login and scoped API Keys remain supported fallback paths.

Exit criteria require tests for group removal, manual-grant preservation, expired grants, SCIM duplicate events, access-review approval, audit export isolation, and emergency key rotation.

### v1.6.1 — Security and Reliability Fixes *(Released)*

Hardens sign-in and page access checks, refuses Markdown and formulas that take too long to parse, delivers webhooks from a transactional outbox with a built-in worker, adds PGlite backup and restore, and closes the remaining v0.6 to v0.8 exit-criteria gaps. See `docs/releases/2026-12-30-v1.6.1-release.md`.

### v2.0 — Optional Structured Editing *(Released)*

Released as v2.0.0. Block editing is optional per space and off by default; pages stay stored as MDX. Real-time collaboration and block-level comments were evaluated and not implemented. The release also adds bulk approval of pending proposals and bounds page rendering resources. See `docs/releases/2026-12-30-v2.0.0-release.md`, `docs/decisions/2026-12-30-v2.0-block-editor.md` and `docs/decisions/2026-12-30-v2.0-collab-evaluation.md`.

This release is the first point at which a structured editor may become a storage projection rather than a replacement for the existing MDX workflow.

- Evaluate Tiptap and ProseMirror as a block editing surface while keeping stable page IDs, revisions, ACL, and Markdown/MDX import/export.
- Use a loss-aware document intermediate representation with explicit unsupported-block handling. Never silently discard MDX.
- Evaluate Yjs and Hocuspocus for optional real-time collaboration after the single-user structured editor passes round-trip and permission tests.
- Add block-level comments and presence only after page-level comments and review events are stable.
- Provide a reversible migration path between MDX source and structured page content, with revision snapshots before every conversion.

The release does not force existing workspaces into block storage, remove Markdown/MDX, or require a hosted collaboration service.

Exit criteria require round-trip fixtures, revision recovery after conversion failure, page ACL enforcement during live sessions, offline conflict tests, and a workspace-level opt-in migration with a rollback command.

### v2.0.1 and v2.0.2 — Usability Fixes *(Released)*

Fixes self-locking page permissions, unopenable folder home pages, silent load failures, keys that could not read a selected space, and keys shown in full in the playground. Invitations are read-only unless editing is chosen. See `docs/releases/2026-12-31-v2.0.1-release.md` and `docs/releases/2026-12-31-v2.0.2-release.md`.

### v2.1 — Optional Sky Theme *(Released: v2.1.0)*

Adds the sky theme as an opt-in appearance; the default appearance is unchanged. Adding an existing account to a space now defaults to read-only. See `docs/releases/2026-12-31-v2.1.0-release.md`.

### v2.1.2 — Safer Attachment Storage *(Released)*

Deleted attachments can be restored for 30 days. Adds a read cache for S3-compatible storage, a storage migration command and a clear upload error when storage is unavailable. The editor preview now matches the published page. See `docs/releases/2026-12-31-v2.1.2-release.md`.

### v2.2 — Writing and Navigation *(Released)*

Autosave with merged revisions, image paste and drop, aligned page tree rows with page icons, and less duplicated navigation. v2.2.1 turns block editing on by default. v2.2.2 leaves one entry point for each feature, puts Ask AI inside search, opens folder groups as pages and adds drag sorting. v2.2.3 edits a page in place on the reading page. See the `docs/releases/2026-12-31-v2.2.*-release.md` notes.

### v2.3 — Recovery and AI Control *(Released: v2.3.1)*

v2.3.0 lets people choose the spaces, permissions, write mode, page scope and lifetime when they authorize an app, and edit or revoke it later on `/keys`. See `docs/releases/2026-12-31-v2.3.0-release.md`.

v2.3.1 adds a space recycle bin with restore preview, marks outdated proposals in the list, and backs up and restores the database and attachments with one command. See `docs/releases/2027-01-01-v2.3.1-release.md`.

### v2.4 — Take Content with You *(Released: v2.4.0)*

v2.4.0 exports a space with its images, shows which pages link to a page, lists broken links, and adds database pages with a table view (the first part of v2.5). See `docs/releases/2027-01-01-v2.4.0-release.md`.

### v2.5 — Database Views *(Released: v2.5.4)*

v2.5.0 adds board and calendar views to database pages. See `docs/releases/2027-01-01-v2.5.0-release.md`.

v2.5.1 explains how to authorize an agent that runs on another machine. See `docs/releases/2027-01-01-v2.5.1-release.md`.

v2.5.2 fixes custom page order in the sidebar, stops section proposals from expiring each other, and shows parent page titles in breadcrumbs. See `docs/releases/2027-01-01-v2.5.2-release.md`.

v2.5.3 lets proposal-mode keys upload images that are published when the proposal is approved. See `docs/releases/2027-01-01-v2.5.3-release.md`.

v2.5.4 adds pairing-code authorization for agents that run on another machine. See `docs/releases/2027-01-01-v2.5.4-release.md`.

### v2.6 — Real-time Collaboration *(Released: v2.6.1)*

Several people can edit a page at the same time in the block editor. Off unless `NEXTSTIAN_REALTIME=1`. See `docs/releases/2027-01-01-v2.6.0-release.md`.

v2.6.1 records sign-in and sign-out in the site audit log, exportable by the site owner. See `docs/releases/2027-01-01-v2.6.1-release.md`.

### v2.7 — Video Attachments *(Released: v2.7.1)*

Attachments accept video, uploaded as a stream and played in the page. See `docs/releases/2027-01-01-v2.7.0-release.md`.

v2.7.1 keeps a permanently deleted page's attachments visible to space owners and admins only. See `docs/releases/2027-01-01-v2.7.1-release.md`.

### v2.8 — Accounts and Sign-in *(Released: v2.8.1)*

People change their own password, and visitors who reach a page they cannot see can sign in and return to it. See `docs/releases/2027-01-01-v2.8.0-release.md`.

v2.8.1 keeps a word being typed with an input method intact while someone else types at the same place. See `docs/releases/2027-01-01-v2.8.1-release.md`.

### v2.9 — Safer API Keys *(Released: v2.9.0)*

New API keys expire after a year by default (30 days, 90 days, 1 year or never), their owner gets an inbox notice 7 days before, and REST and MCP refuse an expired key with "API key has expired". A rotated key keeps its lifetime, counted from the rotation. New keys send writes as proposals unless direct writing is chosen, matching the OAuth consent page. Existing keys keep no expiry and their write mode. Space roles read 所有者 / 管理员 / 编辑者 / 读者 in the interface; API role values stay `owner` / `admin` / `editor` / `viewer`. See `docs/releases/2027-01-01-v2.9.0-release.md`.

### v2.10 — Team Members Page and Page Templates *(Released: v2.10.0)*

Invitations, members and site roles move from `/keys` to their own page, `/team`. `/keys` keeps API keys, authorized apps and archive migration. The account menu, `⌘K` and the space settings invite hint link to `/team` for owners and admins only, and old `/keys` links to the team block (`#members`, `#invitations`, `?tab=members` and similar) redirect there. Permissions and APIs are unchanged; members and visitors see no team management. See `docs/releases/2027-01-01-v2.10.0-release.md`.

A new page can start from a template. Meeting notes and proposal templates are built into the code and never written to a space. Any page under a space's `templates/` directory, except its home page, is offered as a template to people who can read it. The new page copies only the template body: it takes the title the writer typed and none of the template page's frontmatter or access settings. Attachments are not copied and keep the access of the page they belong to. Every new-page entry point opens the same form, and creation uses the existing page read and create APIs. MCP tool names and parameters are unchanged.

### v2.11 — Landing, Space Import and Export, Folded Frontmatter, Direct-Write Allowlist *(Current Release: v2.11.0)*

Signing in and accepting an invitation return to the page that sent the person there (`return_to`, same-site paths only), and otherwise go to the home page `/` instead of `/keys`. OAuth consent and pairing-code returns are unchanged, and first-run setup still lands on `/keys`.

Markdown / MDX import and export move from `/keys` to each space's settings and act on that space only; there is no space picker any more. Who can use it is unchanged (space managers), and so are `/api/admin/import` and `/api/admin/export`. `⌘K` gains "导入导出：<space>", and old `/keys` links to the block (`#import`, `#export`, `?tab=import`, `?section=export` and similar, with `?space=`) redirect to `/spaces/<space>#import-export`.

The source editor folds the frontmatter by default behind a "展开页头" bar, since the title and description fields above edit the same data. Folding only changes what the box shows: the hidden header is kept byte for byte, including CRLF, comments, quoting and extra keys. A missing, unterminated or unreadable header is never folded. Unfolded, the box shows the title and description typed above straight away, and edits to the header follow the existing rules. Autosave, conflict handling, switching between source and blocks, and real-time editing use the same draft as before.

A proposal-mode API key, OAuth grant or pairing-code grant can ask to write one folder or one page directly with the new MCP tool `request_direct_write` (21 tools). The credential's owner approves it from the inbox or on `/keys` for 1, 7 or 30 days, and can add or remove entries there. Inside an approved folder (subfolders included, sibling folders with the same prefix excluded) or page (followed by page ID), `create_doc`, `patch_section`, `replace_doc` and `update_frontmatter` write directly over MCP; `batch_write` does so only when every operation is covered. The allowlist belongs to the key or the grant, so refreshed OAuth tokens keep it. It never widens the credential's spaces, path prefixes, scopes or page permissions, structural operations stay refused, and it stops applying as soon as an entry expires or is removed, the credential is revoked or narrowed, or the key is transferred. Grants whose app asked for proposals only cannot use it. Proposal receipts carry a `note` saying why a write was not direct. Existing tool names and parameters are unchanged; migration `0030` only adds a table.

## Planned Order

Every item in the order decided on 2026-12-31 has shipped: v2.1.1 off-site database backups (a deployment change, see `docs/planning/2026-12-31-backup-restore-plan.md`) and v2.6 real-time collaboration (see `docs/planning/2027-01-01-realtime-collab-plan.md`). The next releases are not planned yet.

## Cross-release commitments

- Existing MCP tool names and required parameters remain compatible. Breaking changes require a versioned endpoint and a migration note.
- Database migrations are additive where possible, with a preflight check and a documented recovery path for every destructive step.
- Every new read or write surface receives a principal and space isolation test.
- PGlite, PostgreSQL 19, and Docker Compose remain supported validation targets until a replacement is announced.
- A release is ready only after type checks, unit tests, endpoint verification, and the relevant browser or deployment smoke checks pass.

## Open-source reuse policy

New infrastructure should start with a short reuse review. The review records the candidate repository, license, maintenance activity, security posture, runtime compatibility, migration cost, and the reason for accepting or rejecting it. A small adapter around a maintained project is preferred when it preserves the existing permission and storage contracts.

- OIDC should first use the existing [Better Auth](https://github.com/better-auth/better-auth) extension surface. [panva/openid-client](https://github.com/panva/openid-client) is the fallback for protocol pieces that Better Auth does not expose safely.
- Durable Webhook delivery should evaluate [graphile/worker](https://github.com/graphile/worker) before building a custom worker. The selected queue must support PostgreSQL 19, PGlite development or a documented local fallback, retries, idempotency, and dead-letter handling.
- Tracing and metrics should evaluate [OpenTelemetry JS](https://github.com/open-telemetry/opentelemetry-js) before adding a bespoke telemetry layer.
- A future block editor should evaluate [Tiptap](https://github.com/ueberdosis/tiptap) and its Markdown/ProseMirror integrations before any editor rewrite.
- Search should benchmark [PGroonga](https://github.com/pgroonga/pgroonga), [pg_bigm](https://github.com/pgbigm/pg_bigm), and native PostgreSQL options. Extensions with unclear licensing or unavailable PGlite support cannot become default dependencies without an explicit compatibility decision.
- A typed client should evaluate [openapi-typescript](https://github.com/openapi-ts/openapi-typescript) and the existing MCP client packages before generating a hand-maintained SDK.
- Collaboration should evaluate [Yjs](https://github.com/yjs/yjs), [Tiptap](https://github.com/ueberdosis/tiptap), and [Hocuspocus](https://github.com/ueberdosis/hocuspocus) only after page comments and review workflows are stable. Their synchronization model must not replace the PostgreSQL revision history.

Candidate projects are references for evaluation, not commitments to add dependencies. Every adoption must pass license review, dependency scanning, security tests, and the dual-engine validation before it enters a release milestone.

### Reuse review matrix

| Candidate | Current decision | License / review note | Adapter boundary |
| --- | --- | --- | --- |
| [Better Auth](https://github.com/better-auth/better-auth) | Keep as the local auth foundation | MIT metadata; review the exact version before upgrades | Provider callbacks must still use the existing principal and session revocation service |
| [panva/openid-client](https://github.com/panva/openid-client) | Fallback for OIDC protocol gaps | MIT metadata; add only when Better Auth cannot expose a safe flow | Never create a second account or role model outside the existing OIDC membership sync |
| [graphile/worker](https://github.com/graphile/worker) | Not adopted (evaluated 0.18.1): it needs a `pg` pool and a `LISTEN` connection, which the embedded PGlite default cannot provide. The `webhook_outbox` table has a built-in worker instead. [pg-boss](https://github.com/timgit/pg-boss) ships a PGlite adapter and is the next candidate if queue needs grow | MIT metadata | Jobs receive a constrained webhook context and must preserve idempotency, lease, retry and dead-letter semantics |
| [OpenTelemetry JS](https://github.com/open-telemetry/opentelemetry-js) | Evaluate for request, DB, search, MCP and webhook traces | Apache-2.0 metadata; keep instrumentation optional | Span attributes must exclude secrets, tokens and document bodies |
| [Tiptap](https://github.com/ueberdosis/tiptap) + ProseMirror | Evaluate for v2.0 structured editing | Tiptap repository metadata is MIT. Review any paid or separate extensions independently | Editor output must round-trip through a loss-aware IR and keep stable page IDs, revisions and ACL |
| [Yjs](https://github.com/yjs/yjs) + [Hocuspocus](https://github.com/ueberdosis/hocuspocus) | Evaluate only after page review workflows | GitHub metadata does not provide a single SPDX result for Yjs in this review. Confirm repository and transitive licenses before adoption | Synchronization cannot replace PostgreSQL revisions or bypass ancestor ACL |
| [pgvector](https://github.com/pgvector/pgvector) | Optional search adapter, never a default dependency | GitHub metadata does not provide a single SPDX result in this review. Confirm the upstream license and image contents | Embeddings stay local and behind a feature flag, with native search as the fallback |
| [PGroonga](https://github.com/pgroonga/pgroonga) / [pg_bigm](https://github.com/pgbigm/pg_bigm) | Benchmark only | GitHub metadata does not provide a single SPDX result in this review. Both also need PostgreSQL image and PGlite compatibility checks | Extensions cannot become required until licensing, operations and dual-engine support are documented |
| [openapi-typescript](https://github.com/openapi-ts/openapi-typescript) | Evaluate for a generated typed client in v1.5 | MIT metadata; generated output must pass the stable REST contract tests | Generated clients use versioned endpoints and the same auth scopes, never a privileged shortcut |

The matrix is an evaluation record, not a dependency list. A future pull request that adopts one of these projects must attach the exact repository commit, license files, dependency scan, runtime compatibility result and a rollback plan.
