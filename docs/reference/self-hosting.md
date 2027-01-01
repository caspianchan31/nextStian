# Installation and self-hosting

[简体中文](self-hosting.zh-CN.md) · Back to the [README](../../README.md)

Moved from the README on 2027-01-01.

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
