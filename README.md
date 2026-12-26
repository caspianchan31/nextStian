<div align="center">

<h1>NextStian</h1>

<p><strong>AI-Native Open-Source Documentation Platform &amp; Knowledge Base with Full Read/Write MCP</strong></p>

<p>
  Built on <strong>Fumadocs</strong> &amp; <strong>Next.js</strong> · 16 Scoped Read/Write <strong>MCP</strong> Tools · Real-Time <code>/llms.txt</code> &amp; Content Negotiation · Section-Level Optimistic Locking · Apple Liquid Glass UI
</p>

<p>
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://github.com/caspianchan31/nextStian/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0-18181b?style=flat-square" alt="License: AGPL-3.0" /></a>
  <img src="https://img.shields.io/badge/MCP-Streamable%20HTTP%20%C2%B7%2016%20Tools-16a34a?style=flat-square" alt="Streamable HTTP MCP Server with 16 Tools" />
  <img src="https://img.shields.io/badge/Fumadocs-17-2563eb?style=flat-square" alt="Fumadocs 17" />
  <img src="https://img.shields.io/badge/Next.js-16%20App%20Router-000000?style=flat-square" alt="Next.js 16 App Router" />
  <img src="https://img.shields.io/badge/AI%20Ready-llms.txt%20%2B%20text%2Fmarkdown-6d28d9?style=flat-square" alt="llms.txt and Markdown Content Negotiation" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=flat-square" alt="Node.js 22 or newer" />
</p>

<p>
  <a href="#why-nextstian">Why NextStian</a> ·
  <a href="#visual-tour">Screenshots</a> ·
  <a href="#mcp-tool-catalog-16-tools">16 MCP Tools</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#connect-claude-code--cursor">Connect Claude Code &amp; Cursor</a> ·
  <a href="#security-model">Security</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="./ROADMAP.md">Roadmap</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a>
</p>

</div>

> **What is NextStian?**
> **NextStian** is a self-hosted, open-source (**AGPL-3.0**) AI documentation platform and Markdown/MDX knowledge base built on the native **Fumadocs** and **Next.js App Router** stack. Unlike read-only RAG doc sites or browser-OAuth wikis, NextStian lets **humans** (via a Fumadocs × Apple Liquid Glass web workbench) and **AI coding agents** (**Claude Code**, **Cursor**, **Windsurf**, **Codex**) read, search, create, section-patch, reorganize, and roll back the **exact same on-disk `content/docs/*.mdx` files** over a **Streamable HTTP MCP server** (`/api/mcp`) secured by static scoped API keys, path-prefix access control, and optimistic version locking.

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

NextStian treats **AI agents as first-class co-authors** without giving up plain-file Git portability or human reading craft:

| Capability | NextStian | Typical Read-Only Docs / RAG Sites | Traditional Browser-OAuth Wikis |
| :--- | :--- | :--- | :--- |
| **Single Source of Truth** | Plain on-disk `content/docs/*.mdx` + `meta.json` (Git-friendly) | Static build files (requires rebuild to update) | Proprietary database / rich-text JSON |
| **MCP Openness** | **16 full read/write/tree/delete/rollback tools** via Streamable HTTP | Read-only search or paid add-on | Coarse endpoints or limited read tools |
| **Agent Authentication** | **Static Scoped Bearer API Keys** (`sk_doc_...`) + path prefix allowlists | Often unauthenticated public read only | Browser OAuth sessions with frequent expiry |
| **Concurrent Write Safety** | **Section-level optimistic locking** (`expectedVersion`) + auto snapshots | Not applicable | Last-write-wins overwrites |
| **AI Consumption Endpoints** | Live `/llms.txt`, `/llms-full.txt`, `*.md`, and `Accept: text/markdown` | Static build-time `llms.txt` (if supported) | Usually requires custom API scraping |
| **Live Reflection** | **Instant** on next request (web pages, search, `/llms.txt`, MCP) | Needs full CI/CD static rebuild | Instant |
| **MDX Execution Safety** | **Whitelist-only AST renderer** — never executes arbitrary JS/JSX from writes | Arbitrary code in MDX during build | Rich-text sanitizer |
| **License & Self-Hosting** | **AGPL-3.0**, local-first (`127.0.0.1` by default) | Varies | Often BSL / Enterprise-gated |

---

## Visual Tour

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/editor-revisions.png" alt="NextStian three-pane online Markdown and MDX editor with live preview, expectedVersion sync badge, and human vs AI agent revision timeline with one-click rollback" />
      <br />
      <strong>Online MDX Editor &amp; Revision Rollback</strong> — Source / Split / Preview modes, <code>expectedVersion</code> conflict protection, and a unified Human + AI Agent revision timeline.
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/mcp-playground.png" alt="NextStian built-in MCP live playground testing 16 Streamable HTTP JSON-RPC documentation tools with HTTP status, latency, and scoped permissions" />
      <br />
      <strong>Live 16-Tool MCP Playground</strong> — Invoke any Streamable HTTP JSON-RPC tool directly in the browser with formatted responses, HTTP status, and latency metrics.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="./docs/assets/api-keys.png" alt="NextStian Scoped API Key governance dashboard with iOS-style permission toggles for read, write, tree, delete, admin scopes and path prefixes" />
      <br />
      <strong>Scoped API Keys &amp; Path Governance</strong> — Issue least-privilege Bearer tokens (<code>read</code>, <code>write</code>, <code>tree</code>, <code>delete</code>, <code>admin</code>) restricted to path prefixes, with one-click Claude Code &amp; Cursor snippets.
    </td>
    <td width="50%" valign="top">
      <img src="./docs/assets/ask-ai.png" alt="NextStian Liquid Glass Ask AI floating drawer showing local full-text search hits with deep-link section citations and copyable prompt" />
      <br />
      <strong>Liquid Glass Ask AI &amp; ⌘K Spotlight</strong> — Zero-telemetry local search over live <code>content/docs</code> with direct section citation chips and one-click prompt copy.
    </td>
  </tr>
</table>

---

## Core Features

- **Native Fumadocs Stack with Instant Disk Reload**: Uses `fumadocs-core` and `fumadocs-ui` over live on-disk `content/docs/*.mdx` and `meta.json` so every web edit or MCP tool call immediately updates pages, search indexes, `/llms.txt`, and `/llms-full.txt` with zero rebuild step.
- **High-Openness Streamable HTTP MCP Server (`/api/mcp`)**: Built on `@modelcontextprotocol/server`, exposing 16 granular tools for tree discovery, outline inspection, section reading, full-text search, document creation, section-level patching, frontmatter updates, navigation tree reordering, soft deletion, and revision restoration.
- **Section-Level Optimistic Locking (`expectedVersion`)**: Both `patch_section` and `replace_doc` require the version previously read. Concurrent writes from humans or multiple AI agents return `version_conflict` with the latest outline instead of silently clobbering edits.
- **Human + Agent Revision History**: Every write (from the web editor or an MCP API key) writes an attributed snapshot under `.nextstian/revisions/` distinguishing human admins from specific AI agent keys, with one-click snapshot preview and rollback.
- **Static Scoped API Keys (No Browser OAuth Friction)**: Keys (`sk_doc_...`) are hashed with SHA-256 on disk, scoped by capability (`read`, `write`, `tree`, `delete`, `admin`) and folder prefix (e.g. `content/docs/mcp/*`), and take effect or revoke immediately.
- **AI-First Content Negotiation**: Serves `/llms.txt`, `/llms-full.txt`, `/docs/<slug>.md`, and HTTP `Accept: text/markdown` negotiation on any doc URL.
- **Fumadocs Minimalism × Apple Liquid Glass UI**: Clean two-zone reading sheet in Ceramic Light and Obsidian Dark modes, topped with a floating Liquid Glass navigation island (`motion` spring indicator), `@number-flow/react` live MCP telemetry, `cmdk` Spotlight palette, and `sonner` notifications.

---

## MCP Tool Catalog (16 Tools)

Endpoint: **`POST /api/mcp`** (Streamable HTTP JSON-RPC) · Auth: **`Authorization: Bearer sk_doc_...`**

| Scope | Tool | Description |
| :--- | :--- | :--- |
| `read` | `get_tree` | Returns the `content/docs` hierarchy with titles and current versions, filtered to the key's allowed path prefixes. |
| `read` | `get_doc_outline` | Lists all headings, anchor IDs, and the current version of a document. |
| `read` | `read_doc` | Reads full raw MDX/Markdown source (including YAML frontmatter) and version number. |
| `read` | `read_section` | Reads a single heading section (including nested subsections) by heading ID or exact title. |
| `read` | `search_docs` | Full-text search across documents readable by the key, optionally filtered by `pathPrefix`. |
| `read` | `list_pages` | Built-in `fumadocs-core/mcp` page listing scoped to the caller's permissions. |
| `read` | `get_page` | Built-in `fumadocs-core/mcp` rendered page retrieval for LLM consumption. |
| `read` | `list_revisions` | Returns newest-first revision history (version, timestamp, operator, summary) for a document. |
| `write` | `create_doc` | Creates a new `.mdx` or `.md` document (fails safely if it already exists). |
| `write` | `patch_section` | Replaces, appends to, or prepends under a specific heading. **Enforces `expectedVersion`.** |
| `write` | `replace_doc` | Replaces an entire document including frontmatter. **Enforces `expectedVersion`.** |
| `write` | `update_frontmatter` | Sets or removes (`null`) YAML frontmatter fields with optional optimistic version check. |
| `tree` | `move_doc` | Moves or renames a document while preserving its revision history. |
| `tree` | `reorder_tree` | Updates folder ordering in `meta.json`. |
| `delete` | `delete_doc` | Soft-deletes a document so it can be recovered later via `restore_revision`. |
| `admin` | `restore_revision` | Restores any prior revision (or soft-deleted document) as a new version. |

---

## Quick Start

**Requirements:** Node.js **22+**

```bash
git clone https://github.com/caspianchan31/nextStian.git
cd nextStian
npm install
npm run setup   # Generates NEXTSTIAN_ADMIN_KEY in .env.local
npm run dev     # Starts on http://127.0.0.1:3000
```

> **Windows PowerShell note:** If execution policy blocks `npm.ps1`, run `npm.cmd install`, `npm.cmd run setup`, and `npm.cmd run dev`.

**Production build:**

```bash
npm run build
npm run start   # Serves on http://127.0.0.1:3000
```

1. Open `http://127.0.0.1:3000/docs` to browse the documentation.
2. Open `http://127.0.0.1:3000/keys` and unlock with `NEXTSTIAN_ADMIN_KEY` from `.env.local`.
3. Issue a scoped API key (e.g. `read` + `write` on `content/docs/*`) and test it immediately in `/playground` or connect your AI agent below.

---

## Connect Claude Code & Cursor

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
# Site-wide LLM index
curl http://127.0.0.1:3000/llms.txt

# Complete concatenated corpus
curl http://127.0.0.1:3000/llms-full.txt

# Single-page Markdown via .md suffix or HTTP Accept header
curl http://127.0.0.1:3000/docs/mcp/overview.md
curl -H "Accept: text/markdown" http://127.0.0.1:3000/docs/mcp/overview
```

---

## Architecture & Security Model

```text
  Human (Browser)                       AI Agent (Claude Code / Cursor / Codex)
        │                                          │
        │ HttpOnly Admin Cookie                    │ Bearer sk_doc_... (Scoped + Path Prefix)
        ▼                                          ▼
  ┌────────────────────────────────────────────────────────────────────────────┐
  │  NextStian (Next.js 16 App Router + Fumadocs 17 · 127.0.0.1)               │
  │  ├── /docs, /edit, /playground, /keys  (Fumadocs × Liquid Glass Web UI)   │
  │  ├── /api/mcp                          (Streamable HTTP · 16 MCP Tools)    │
  │  ├── /llms.txt, /llms-full.txt, *.md   (Live AI Index & Content Negotiate) │
  │  └── MDX Whitelist AST Renderer        (No arbitrary JS execution)         │
  └───────────────────┬────────────────────────────────────┬───────────────────┘
                      ▼                                    ▼
           content/docs/**/*.mdx                  .nextstian/ (gitignored)
           + meta.json (Git source)               ├── revisions/ (snapshots)
                                                  └── api-keys.json (SHA-256)
```

Security defaults built in from day one:

- **Loopback by Default**: `dev` and `start` bind strictly to `127.0.0.1`. Requests with unrecognized `Host` headers receive `403` (configure `NEXTSTIAN_ALLOWED_HOSTS` when reverse-proxying); cross-origin state-changing requests are rejected.
- **No Arbitrary Code Execution in MDX**: User and AI-written MDX is parsed into AST and rendered strictly against a safe component whitelist (`Callout`, `Cards`, `Card`, `Steps`, `Step`, `Tabs`, `Tab`, `Accordions`, `Accordion`) with quoted string props only — untrusted writes cannot execute JavaScript on the server or client.
- **Path Traversal & Symlink Defense**: All paths are normalized and checked against the key's allowed prefixes, rejecting `..`, backslashes, encoded traversal sequences, symlinks, and case mismatches.
- **Admin Session & Key Hygiene**: Web editing, rollback, and key issuance require signing in with `NEXTSTIAN_ADMIN_KEY` to obtain a signed `HttpOnly`, `SameSite=Strict` cookie (12h TTL, invalidated on restart). API keys are stored only as SHA-256 hashes and shown in plaintext only once upon creation.

> **Exposing beyond localhost:** Reading pages, `/llms.txt`, and `/api/search` are unauthenticated by design for public/internal docs. If deploying on a shared network or public domain, place NextStian behind HTTPS with your preferred reverse-proxy authentication and run a single server process per content directory (write locks are in-process).

---

## Verification & Tech Stack

**Core Stack:** Next.js 16 · React 19 · TypeScript · Fumadocs (`fumadocs-core` / `fumadocs-ui`) · Tailwind CSS v4 · `@modelcontextprotocol/server` · `motion` · `cmdk` · `sonner` · `@number-flow/react` · `@tanstack/react-table` · `@floating-ui/react` · Shiki · Vitest.

Run the full local verification suite (type checking, 32 unit tests, production build, and 21 end-to-end HTTP/MCP integration checks on a temporary content copy):

```bash
npm run types:check
npm test
npm run build && npm run verify
```

---

## FAQ

### How is NextStian different from standard Fumadocs?
Standard Fumadocs excels at static/read-only developer documentation sites. **NextStian keeps the native Fumadocs engine and `content/docs/*.mdx` format**, then turns it into a **live human + AI collaborative documentation platform**: dynamic request-time disk loading, a full 16-tool read/write Streamable HTTP MCP server, an online MDX editor with revision rollback, scoped API key management, and a Liquid Glass interface.

### Does NextStian support full MCP write operations or only RAG search?
Full read **and** write. Agents can traverse the tree, inspect outlines, read individual sections, create docs, patch specific sections with optimistic locking (`expectedVersion`), update frontmatter, move/reorder pages, soft-delete docs, and restore revisions — all governed by per-key scopes and folder prefixes.

### How does NextStian stop AI agents from overwriting human edits or injecting malicious code?
Two guardrails work together: (1) `patch_section` and `replace_doc` require `expectedVersion` and atomically reject stale writes with `version_conflict`, while every accepted write saves a full rollback snapshot; (2) the custom MDX renderer only allows whitelisted Fumadocs UI components with string attributes and never evaluates arbitrary JSX expressions or JavaScript.

### Can I self-host NextStian for my team or open-source project?
Yes. NextStian runs locally or on any Node.js 22+ server using plain Markdown/MDX files in Git with zero external database required. It is licensed under **GNU AGPL-3.0**.

---

## License

NextStian is open-source software licensed under the **[GNU Affero General Public License v3.0 (AGPL-3.0)](./LICENSE)**.
