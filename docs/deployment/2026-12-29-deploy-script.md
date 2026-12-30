# 部署、回滚与恢复演练

适用于 155 服务器上的 `/opt/nextstian-test` 和 `/opt/nextstian-prod`。首次部署背景见 `2026-12-28-155-server.md`。

## 前提

- 本机有 `git`、`ssh` 和 Bash。Windows 用 Git Bash。
- PowerShell 里直接敲 `bash` 可能调到 WSL。请用 `& 'C:\Program Files\Git\bin\bash.exe' scripts/deploy.sh ...`。
- SSH 免密可登录，账号能执行 `docker`。
- 服务器有 `docker buildx`、`docker compose`、`flock`、`curl`。

```bash
export NEXTSTIAN_DEPLOY_HOST=<user@host>
```

## 部署

```bash
scripts/deploy.sh deploy test                # 部署当前 HEAD 到测试站
scripts/deploy.sh deploy test <提交>          # 部署指定提交
scripts/deploy.sh deploy prod <提交> --confirm-prod
scripts/deploy.sh deploy test --image ghcr.io/caspianchan31/nextstian:<版本>   # 部署 CI 发布的镜像
```

镜像名写成 `nextstian:<tag>` 或 `<仓库>/nextstian:<tag>`。带仓库前缀的镜像本机没有时，脚本先拉取，拉取失败则站点不变。

发布版本时直接用 CI 构建的 GHCR 镜像，不在服务器上构建。按提交部署只用于验证未发布的改动。

只部署已提交的内容（`git archive`），未提交的改动不会上传。

脚本依次执行：

1. 上传该提交的源码到服务器临时目录。
2. 用仓库 `Dockerfile` 构建 `nextstian:<package.json 版本>-<短提交号>`。构建失败时站点不变。
3. `pg_dump` 备份到 `<站点>/backups/`，并让 `pg_restore` 完整读一遍。备份 `docker-compose.yml`。
4. 把 Compose 里应用的 `image` 改成新镜像，只重建应用容器。PostgreSQL 容器和数据卷不动。
5. 健康检查：容器 `healthy`，`/api/health/live`、`/api/health/ready`、`/api/stats` 为 200，未授权 `POST /api/mcp` 为 401。默认最多等 180 秒，容器重启 3 次即判失败。
6. 检查失败时恢复 Compose 备份，重建应用容器，再检查一遍。

常用参数：

| 参数 | 作用 |
|---|---|
| `--image <镜像>` | 部署现成镜像，不上传不构建。适合把测试站验过的镜像发到正式站 |
| `--tag nextstian:<tag>` | 指定构建出的镜像名。默认名已被别的方式构建占用时需要 |
| `--health-timeout <秒>` | 健康检查等待时间 |
| `--min-free-gb <GB>` | 构建前要求的最小剩余磁盘，默认 6 |

推荐的上线流程：先 `deploy test --image <镜像>`，验收后 `deploy prod --image <同一镜像> --confirm-prod`。

## 回滚与状态

```bash
scripts/deploy.sh rollback test
scripts/deploy.sh rollback prod --confirm-prod
scripts/deploy.sh rollback test --to nextstian:<tag>
scripts/deploy.sh status test
```

`rollback` 默认回到上一次成功部署前的镜像。本脚本没有记录时用 `--to`。回滚也会先备份，健康检查失败同样换回原镜像。

回滚只换镜像，不撤销数据库迁移。部署时如果新镜像带有新迁移，脚本会打印迁移名。需要连数据一起退回时，停应用后用部署前的备份恢复，这一步人工做。

## 退出码与记录

| 退出码 | 含义 |
|---|---|
| 0 | 成功，或目标镜像已在运行 |
| 1 | 失败。站点保持或已恢复为原镜像 |
| 3 | 切换失败且回滚后仍不健康，需要人工处理 |

每个站点的 `.deploy/history.tsv` 记录时间、动作、结果、原镜像、新镜像和两份备份路径。完整日志在 `.deploy/logs/`。

运行中的镜像和 Compose 不一致时脚本拒绝操作。`.deploy/lock` 只能挡住另一个经由本脚本的部署，手工执行 `docker compose` 不受它限制。

脚本不做这些事：清理旧镜像、旧备份和构建缓存；备份上传附件所在的数据卷；经公网域名做检查。

## 恢复演练

在服务器上执行，读取备份文件，恢复到一个无网络、数据放内存盘的一次性 PostgreSQL 容器，结束后删除容器。

```bash
tr -d '\r' < scripts/restore-drill.sh | ssh "$NEXTSTIAN_DEPLOY_HOST" \
  'bash -s -- "$(ls -t /opt/nextstian-prod/backups/*.dump | head -1)" --compare-container nextstian-prod-postgres'
```

它比较备份里的行数和恢复后的行数，两者不一致时退出码为 1。`--compare-container` 会用只读事务统计线上库行数，仅作参考显示，备份之后的写入会造成差异。输出只有表名和行数。

内存盘上限 1 GB。备份解压后的数据超过它时需要调整脚本里的 `--tmpfs` 和 `--memory`。
