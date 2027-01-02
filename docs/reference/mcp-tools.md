# MCP tools, resources and prompts

[简体中文](mcp-tools.zh-CN.md) · Back to the [README](../../README.md)

Moved from the README on 2027-01-01. The tool list matches `lib/mcp/server.ts`.

## MCP Tool Catalog (21 Tools, Resources & Prompts)

Endpoint: **`POST /api/mcp`** (Streamable HTTP JSON-RPC) · Auth: **`Authorization: Bearer sk_doc_...`**

**Path & Multi-Space Write Rules:**
- Every API key is bound to explicit `spaceIds` (default `['space_main']`) and space-bound `pathPrefixes`, evaluated in real time as `Key grants ∩ Creator space role`.
- Setting `allow_mcp_write = false` on a space blocks API key writes across both MCP and REST while keeping MCP reads and human Web edits working.
- New API keys default to `write_mode = 'propose'`; pass `writeMode: 'direct'` when issuing a key that should write immediately. Keys issued before v2.9 keep the mode they had. An API key in `propose` mode allows submitting content proposals **only via `/api/mcp`** (`create_doc`, `patch_section`, `replace_doc`, `update_frontmatter`, and `batch_write` are routed into the `/proposals` approval queue without mutating live docs); destructive MCP tools (`move_doc`, `reorder_tree`, `delete_doc`, `restore_revision`), REST write endpoints (`/api/admin/doc`), and asset delete/restore endpoints all return `403`. Image uploads are allowed and wait for review (at most 5 MiB each, 20 images / 50 MiB waiting per key); approving a proposal that uses them publishes them with the page, and rejected or unused ones move to the asset trash.
- Direct-write allowlist (v2.11): a `propose`-mode API key, OAuth grant or pairing-code grant can call `request_direct_write` for one folder (subfolders included, a sibling folder with the same prefix is not) or one page (followed by page ID). After the credential owner approves it for 1, 7 or 30 days, `create_doc`, `patch_section`, `replace_doc` and `update_frontmatter` inside it write directly over MCP, and `batch_write` writes directly only when every operation is covered. The allowlist never widens the credential's spaces, path prefixes, scopes or page permissions, and structural tools stay `403`. It stops applying as soon as the entry expires or is removed, the credential is revoked or narrowed, or the key is transferred. When a write becomes a proposal, the receipt's `note` says why. Grants whose app asked for `write_mode=propose` cannot use it and must be re-authorized.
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
| `write` | `request_direct_write` | Asks the credential owner to let a `propose`-mode credential write one folder or one page directly. Pass `space`, exactly one of `folder` or `path`, and `reason`. Calling again returns the pending or approved entry; a target rejected in the last 24 hours returns an error. |
| `tree` | `move_doc` | Moves or renames a document transactionally within the same space while preserving its revision history. The legacy `{ from, to }` path form remains compatible. The optional `parentId` selects a visible parent page, or `null` for the space root. With `parentId`, the destination path is generated from the parent page plus the moved page name and all descendants follow the new directory; a folder `index` page moves its whole directory. The optional `beforeId` or `afterId` (the page ID of a sibling at the destination) sets the position in the same transaction; with `to` equal to `from` it only reorders. Self/descendant targets return `400`, missing or unauthorized source/parent pages return uniform `404`, a subtree containing pages you cannot move returns `403`, and an occupied destination returns `409`. A move that would let more people or API keys read a page returns `409 confirmation_required` until it is retried with `confirmWiderAccess: true` (MCP and `PATCH /api/admin/doc`). |
| `tree` | `reorder_tree` | Updates folder ordering in `folder_meta` (`meta.json` structure) with optional `expectedVersion` check. |
| `delete` | `delete_doc` | Soft-deletes a document so it can be recovered later via `restore_revision`. A page that still has child pages returns `409 has_children`. |
| `admin` | `restore_revision` | Restores any prior revision (or soft-deleted document) atomically as a new version. |

**MCP Resources & Built-In Prompts (`read` scope):**
- **Resources (`nextstian://<space>/<path>`)**: Lists and reads live Markdown/MDX documents via `nextstian://{space}/{+path}`, strictly filtered to authorized spaces and `pathPrefixes`.
- **Prompts**: `review_document` (structured technical, MDX/Math/Mermaid/OpenAPI syntax, and link audit), `draft_section_patch` (optimistic-lock `expectedVersion` section drafting workflow), and `summarize_space_overview` (authorized directory tree and recent updates synthesis). Unauthorized or hidden targets uniformly return side-channel-free `ResourceNotFound` (`Document or space not found`).

## v1.0 API compatibility notice

The user-approved v1.0 compatibility exception makes `expectedVersion` required for existing-document `patch_section`, `replace_doc`, and batch `patch_section` / `replace_doc` / `replace` / `update_frontmatter` operations. Calls that omit it are rejected before the transaction begins, so a batch cannot partially write. A stale value returns `version_conflict` and rolls back the whole batch.

Migration for callers is to read the document first, copy its returned integer `version` into every existing-document operation's `expectedVersion`, retry after re-reading on `version_conflict`, and leave `create_doc` / `create` operations unchanged. The standalone `update_frontmatter` tool remains optional. The Playground templates include the required field.
