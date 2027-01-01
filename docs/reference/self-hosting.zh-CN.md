# 安装与自托管

[English](self-hosting.md) · 回到 [README](../../README.zh-CN.md)

2027-01-01 从 README 挪到这里。

## 快速启动

### 方式一：本地零配置开发与试用（内置 PGlite）

**环境要求：** Node.js **22+**（无需安装外部 PostgreSQL）

```bash
git clone https://github.com/caspianchan31/nextStian.git
cd nextStian
npm install
npm run setup   # 在 .env.local 中生成 BETTER_AUTH_SECRET 并引导创建初始 Owner 账号
npm run dev     # 自动初始化内置 PGlite（PG 19），启动于 http://127.0.0.1:3000
```

> **Windows PowerShell 提示：** 若系统策略禁止运行 `npm.ps1`，改用 `npm.cmd install`、`npm.cmd run setup`、`npm.cmd run dev`。

**本地生产模式：**

```bash
npm run db:migrate
npm run build
npm run start   # 默认仅监听 http://127.0.0.1:3000
```

1. 访问 `http://127.0.0.1:3000/docs`（自动跳转至 `/docs/main`）浏览初始文档。
2. 访问 `http://127.0.0.1:3000/login` 使用 Owner 账号登录（或使用 `NEXTSTIAN_SETUP_TOKEN` 访问 `/setup` 完成初始化）。
3. 访问 `http://127.0.0.1:3000/keys` 签发一枚最小权限 Key（例如 `read` + `write`），即可在 `/playground` 实测或接入下方 AI 客户端。

> **PGlite 并发锁提示：** 本地内置 PGlite 会在数据目录创建排他进程锁文件 `.nextstian/pglite/.nextstian-pglite.lock`（记录持有进程 PID，支持进程异常退出后自动清理陈旧锁，以及容器重启复用相同 PID 时的残留锁自动接管）。若服务运行期间另一个活跃进程（`docs:import`、`docs:export`、`db:migrate` 或第二个服务实例）尝试访问同一 PGlite 目录，会立即以明确的锁冲突错误退出并提示当前持有 PID，防止静默丢数据。执行 CLI 操作前请先停止运行中的服务；在极罕见的宿主机 PID 复用导致误判锁冲突时，请先手动确认当前无活跃 NextStian 进程后再删除 `.nextstian/pglite/.nextstian-pglite.lock`。如需多进程并发访问，请配置 `DATABASE_URL` 切换到下方 Docker Compose + PostgreSQL 19。

## Docker Compose 生产部署与运维

生产环境使用官方 **`postgres:19-alpine`**（与 `@electric-sql/pglite@0.6.4` 的 PostgreSQL 19.0 主版本严格对齐，数据卷按 PG 18+/19 官方镜像规范挂载到 `/var/lib/postgresql`）。

### 1. 配置 `.env` 并启动

```bash
cp .env.example .env
```

编辑 `.env`，填写以下关键安全变量：
- `POSTGRES_PASSWORD`：PostgreSQL 数据库强密码
- `BETTER_AUTH_SECRET`：不少于 32 位的随机签名密钥（`openssl rand -base64 32`）
  - API Key 加密副本的密钥也由它派生。更换后，旧 Key 仍可鉴权，但无法再从 `/keys` 页面复制。
- `NEXTSTIAN_SETUP_TOKEN`：一次性首启初始化令牌（`openssl rand -hex 24`）
- `BETTER_AUTH_URL` 与 `NEXTSTIAN_ALLOWED_HOSTS`：反代公网域名时必填（例如 `https://docs.example.com` 与 `docs.example.com`）

构建并后台启动（容器启动时会自动执行幂等 Drizzle SQL 迁移再启动 Next.js）：

```bash
docker compose up -d --build
```

浏览器打开 `http://127.0.0.1:3000/setup`，凭 `NEXTSTIAN_SETUP_TOKEN` 创建首个 Owner 管理员账号；完成后请从 `.env` 中清空 `NEXTSTIAN_SETUP_TOKEN` 并重启 `nextstian`。

> **HTTPS 反向代理与限流说明：** `docker-compose.yml` 默认仅绑定 `127.0.0.1:3000`。公网部署**必须**置于 Nginx、Caddy 或 Traefik 反向代理之后终止 HTTPS，透传 `Host` 与 `X-Forwarded-Proto: https`，并设置 `BETTER_AUTH_URL=https://docs.example.com`、`NEXTSTIAN_ALLOWED_HOSTS=docs.example.com` 与 `NEXTSTIAN_TRUST_PROXY=1`。按反代实际透传的客户端 IP 头选择 `NEXTSTIAN_TRUST_PROXY_HEADER`：反代向 `X-Forwarded-For` 最右侧追加客户端 IP 时设为 `x-forwarded-for`（默认，可配 `NEXTSTIAN_TRUST_PROXY_HOPS` 指定可信反代跳数，默认 `1`）；反代覆写 `X-Real-IP` 时设为 `x-real-ip`（仅读取 `X-Real-IP`，完全忽略客户端伪造的 `X-Forwarded-For`）。本地直连部署时保持 `NEXTSTIAN_TRUST_PROXY` 未设置，系统将忽略所有客户端代理头。

### 2. 常用 CLI 命令（迁移、初始化、导入与导出）

本地可直接运行，Docker 部署时在命令前加 `docker compose exec nextstian`（容器内已通过 `docker-compose.yml` 与 `.env` 自动注入 `DATABASE_URL` 等运行时环境变量；交互式运行 `npm run setup` 时建议加 `-it`，避免把明文密码留在命令行进程列表中）：

```bash
# 执行 Drizzle SQL 迁移并确保默认空间 main 就绪
npm run db:migrate

# 交互式初始化本地密钥与首个 Owner 账号
# 容器内执行：docker compose exec -it nextstian npm run setup
npm run setup

# 将本地 Markdown/MDX + meta.json 目录导入默认空间 main
# （整库替换模式需显式追加 --mode replace --confirm-replace）
npm run docs:import -- ./path/to/docs

# 将默认空间 main 单向导出为干净的 Markdown/MDX + meta.json 目录
npm run docs:export -- ./export-docs
```

网页端也支持通过管理员接口直接上传或导出 ZIP 归档包（`/api/admin/import` 与 `/api/admin/export`）。
导出时加 `assets=1` 会带上页面引用的图片：放在 `assets/` 下，链接改成相对路径，解压后直接能看，校验值写在 `manifest.json`（v2.3 备份清单格式）。导入这个 ZIP 会还原图片并改回链接。只导出调用者能读的页面和它们的图片，每次导出的图片最多 100 MiB。
引用的视频单个不超过 25 MiB、且整个压缩包不超过同样的 100 MiB 和 2000 个文件时一起打包。放不下的视频列在 `manifest.json` 的 `assets.skipped` 里（原因 `too_large` 或 `bundle_limit`），保留绝对链接，并在响应头 `X-Nextstian-Skipped-Assets` 和导入结果的 `skippedAssets` 里报出。备份（`npm run backup`）和 `npm run assets:migrate` 会流式复制并校验全部视频，不限大小。

### 3. 从 v0.1 升级到 v0.2

> **重要提示：** 升级前请**先运行 `npm run migrate:v01`，不要先启动 v0.2 服务**（推荐顺序：`db:migrate` -> `setup` -> `migrate:v01` -> 启动 v0.2）。若此前不慎启动过 v0.2 且库中仅有系统自动导入的未修改起步文档，`migrate:v01` 会安全补全 v0.1 历史；但若目标路径已在 v0.2 中被人工或 API Key 修改且与 v0.1 内容不一致，`migrate:v01` 会明确报错并以非零退出码中止，防止静默跳过或覆盖数据。

若你正在从 v0.1（文件系统 `content/docs/` + `.nextstian/revisions/` + `.nextstian/api-keys.json` + `.nextstian/stats.json`）升级到 v0.2，可使用一次性幂等迁移命令平滑导入全部资产：

```bash
# 1. 执行数据库迁移并创建首个 Owner 账号
npm run db:migrate
npm run setup

# 2. 预演迁移（只做校验与统计，不写入数据库）
npm run migrate:v01 -- --from /path/to/v01-nextstian --dry-run

# 3. 正式执行幂等迁移（旧 API Key 自动绑定到 Owner 账号）
npm run migrate:v01 -- --from /path/to/v01-nextstian --owner-email owner@example.com --space main
```

`migrate:v01` 会严格校验所有文档与 `meta.json`，完整迁入历史修订快照（含已软删文档），保留原 API Key 的 SHA-256 哈希、权限前缀与吊销状态（已发放的 `sk_doc_...` 升级后无需重新签发即可继续使用），同步更新 `space_stats`，并写入一次性初始化标记 `spaces.seeded_at`。

### 4. PostgreSQL 备份与恢复

数据库备份要和 `BETTER_AUTH_SECRET` 分开保管：两者同时泄露时，API Key 的加密副本可被解出。

**一条命令备份数据库、附件和清单。** 每次备份生成一个新文件夹，含数据库、通过当前存储（本机或 S3 兼容）读出的全部附件，以及记录版本、迁移号、附件数量和 SHA-256 校验值的 `manifest.json`。还原前先逐项核对，清单被改或文件缺失时拒绝并说明原因，不改任何数据。`BETTER_AUTH_SECRET` 不在备份里，请另外保管。

```bash
# PostgreSQL（Docker Compose），在宿主机 docker-compose.yml 所在目录执行
./scripts/backup.sh backups/nextstian-2027-01-01
./scripts/restore.sh backups/nextstian-2027-01-01 --confirm   # 先停止写入，完成后 docker compose up -d

# 内置 PGlite，先停止服务
npm run backup -- backups/nextstian-2027-01-01
npm run restore -- backups/nextstian-2027-01-01 --confirm
```

下面只备份数据库的命令仍可使用。

```bash
# 压缩格式备份（推荐）
docker compose exec -T postgres \
  pg_dump -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" --format=custom \
  > nextstian-backup.dump

# 恢复到 PostgreSQL 19 数据库
docker compose exec -T postgres \
  pg_restore -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" --clean --if-exists \
  < nextstian-backup.dump

# 纯 SQL 文本备份与恢复
docker compose exec -T postgres pg_dump -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" > nextstian-backup.sql
docker compose exec -T postgres psql -U "${POSTGRES_USER:-nextstian}" -d "${POSTGRES_DB:-nextstian}" < nextstian-backup.sql
```

### 5. 附件存储

- **删除的图片保留 30 天**：删除只做标记，空间管理者可以在空间设置的“已删除的图片”里恢复，30 天后由后台任务删除文件。删除整个空间时，附件文件同样保留 30 天，用数据库备份还原时图片还在。已删除的图片不计入空间的图片总量。
- **S3 读缓存**：使用 S3 时，最近读过的图片缓存在本机磁盘，按最近使用淘汰。上限用 `NEXTSTIAN_ASSET_CACHE_MAX_MB` 设置（默认 `5120`，设为 `0` 关闭），目录用 `NEXTSTIAN_ASSET_CACHE_DIR`（默认 `<数据目录>/asset-cache`），每个实例用自己的目录。读缓存之前先做权限检查。
- **存储不可用时**：上传返回 `503 storage_unavailable`，不会保存任何内容。`/api/health/ready` 的 `storage` 字段报告 `ok`、`unavailable` 或 `timeout`（2 秒超时），是否就绪只看数据库。
- **本机和 S3 之间迁移**：两边都配好后执行复制命令。命令逐个读回副本核对 SHA-256，不删除源文件。全部通过后再改存储配置；可以重复执行。

```bash
npm run assets:migrate -- --to s3 --dry-run
npm run assets:migrate -- --to s3          # 或 --to local；有任何一个没核对通过就以退出码 1 结束
```
