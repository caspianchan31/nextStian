# 统一备份还原规划

记录于 2026-12-31，基线 `origin/main` e08a3ba（v2.1.0 之后）。只做规划，没有改代码。

## 现状

| 项目 | 现在的做法 | 缺口 |
|---|---|---|
| PostgreSQL | `scripts/backup-postgres.sh`、`restore-postgres.sh`（要 `--confirm`，能处理旧结构）、`restore-drill.sh`（恢复到一次性容器并比对行数） | 脚本不含定时任务和异地存放 |
| PGlite | `npm run pglite:backup` / `pglite:restore`，要先停服，只含数据库 | 没有在线备份 |
| 部署前备份 | `scripts/deploy-remote.sh` 部署前做一次 `pg_dump`，存在部署目录的 `backups/` | 不含附件，旧文件不清理 |
| 附件 | 本机目录或 S3 兼容存储，由现有存储驱动决定 | 删除是永久删除 |
| 网页导出 | `app/api/admin/export` 按空间导出 ZIP，含文档和 `meta.json` | 不含附件 |
| 密钥 | README 要求 `BETTER_AUTH_SECRET` 和数据库备份分开保管 | 没有写明另存到哪里 |

## 已定

- 附件可以放在 S3 兼容存储，减少本机硬盘占用。存储键继续用随机 ID，不改成可读文件名。
- 附件删除要能恢复，所以 v2.1.2 做软删除。
- 更换附件存储位置按配置变更处理，不占版本号，测试站先切，通过后切正式站。

## 选型

复用现有的 `backup-postgres.sh` 和 `restore-drill.sh`，定时和异地存放用部署环境已有的工具，不在仓库里新增备份服务。`BETTER_AUTH_SECRET` 和数据库备份分开保管。

## 版本安排

### v2.1.1 数据库异地备份（已完成，部署侧变更）

- 定时导出数据库并传到服务器以外。
- 已取回备份，用 `restore-drill.sh` 演练过一次。
- 具体配置记在服务器上，不进仓库。

### v2.1.2 附件存储加固

- 附件软删除：删除时只标记，30 天后由后台任务真正删除。期间可以在管理页恢复。
- 本机读缓存：缓存最近读过的附件，上限约 5GB，按最近使用淘汰，远端存储慢或断开时减少影响。
- 迁移命令：在本机存储和 S3 之间逐个复制附件并核对校验值，全部一致后才切换，原件保留 30 天。
- 上传失败时给出明确提示，说明是存储不可用，而不只是“看服务器日志”。

### v2.3 统一备份还原

和 v2.3 已有的“恢复与 AI 管控”放在一起，原 v2.4 的 PGlite 备份演练移到这里。

- 一条命令备份和还原，同时覆盖数据库、附件和一份清单（版本、迁移号、附件数量和校验值），PostgreSQL 和 PGlite 都支持。
- 还原前先校验清单，和现有 `restore-postgres.sh` 一样要求显式确认。
- 实现：Compose PostgreSQL 用 `scripts/backup.sh` / `scripts/restore.sh`，PGlite 用 `npm run backup` / `npm run restore`，核心在 `lib/backup/bundle.ts`。CI 任务 `backup-restore-postgres19` 和 `tests/backup-bundle.test.ts` 各做一次“备份、清空、还原、对比”。

### v2.4 带得走

带图导出复用 v2.3 的清单格式，ZIP 里包含附件。

- 实现：`GET /api/admin/export?assets=1`，核心在 `lib/docs/bundle-assets.ts` 和 `lib/docs/import-export.ts` 的 `exportToZipStreamWithAssets`。清单复用 `lib/backup/bundle.ts` 的集合校验值和清单校验值，格式名 `nextstian-export`。
- 范围：只导出读者能读到的页面，以及这些页面引用、属于本空间、未删除、所属页面也能读的图片。读不到的图片不进 ZIP，也不进清单。
- 链接：导出时 `/api/spaces/<space>/assets/<id>` 改成相对 `assets/<id>.<ext>` 的路径；导入时改回目标空间的地址，同一空间已有相同校验值的图片直接复用。
- 体积：图片合计 100 MiB、2000 张，超过时导出返回 413 并写明大小。导出边读图片边发送；网页导入改为原始 ZIP 上传（上限 125 MiB），先写临时文件，再逐条读取。multipart 上传仍是 25 MiB。
- 兼容：没有清单的旧 ZIP 行为不变，`assets/` 里的图片被忽略。新 ZIP 导入旧版本时只导入文字。
- 测试：`tests/export-with-images.test.ts`。

## 已核实

- 软删除期间的附件不计入空间的图片总量（附件抽屉里的合计），在空间设置“已删除的图片”里单独显示数量和大小。文件在 30 天内仍占用存储。
