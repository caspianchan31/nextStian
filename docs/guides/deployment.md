# 生产部署补充

启动步骤、环境变量、客户端 IP 信任设置、CLI 命令、v0.1 迁移和数据库备份恢复见 README 的 [Docker Compose 生产部署与运维](../../README.zh-CN.md#docker-compose-生产部署与运维)。这里只列 README 没有的内容。

## 反向代理 HTTPS 配置参考

`docker-compose.yml` 默认仅监听宿主机 `127.0.0.1:3000`。公网部署必须置于反向代理之后终止 TLS：

### Caddy

```caddyfile
docs.example.com {
  reverse_proxy 127.0.0.1:3000 {
    header_up Host {host}
    header_up X-Forwarded-Proto {scheme}
    header_up X-Real-IP {remote_host}
  }
}
```

配合 Caddy 覆写 `X-Real-IP` 时，推荐在 `.env` 设置 `NEXTSTIAN_TRUST_PROXY=1` 与 `NEXTSTIAN_TRUST_PROXY_HEADER=x-real-ip`。

### Nginx

```nginx
server {
  listen 443 ssl http2;
  server_name docs.example.com;

  client_max_body_size 55m;

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }
}
```

`client_max_body_size 55m` 用于兼容最大 `50 MiB` 的知识库 ZIP 导入归档与 `10 MiB` 图片上传。

## 升级

从 v0.2 及以后的版本升级，拉取新版代码或镜像后执行 `npm run db:migrate`（Docker 启动时自动执行）。升级前先备份数据库，并查看 [`docs/releases/`](../releases/) 里对应版本的说明。

- 服务器上自行维护的旧 `docker-compose.yml` 不会随镜像更新。如果其中的健康检查仍请求 `/api/stats`，请改为 `/api/health/ready`。
- 旧版本遗留的未完成 Webhook 投递记录中，事件产生超过 24 小时的会在升级后直接标记结束，不会补发，也不发通知。不超过 24 小时的照常重试。

## 内置 PGlite 的备份与恢复

未设置 `DATABASE_URL` 时数据在内置 PGlite 里。**先停止服务**，再执行：

```bash
# 备份（不会覆盖已有文件）
npm run pglite:backup -- ./nextstian-pglite.tar.gz

# 恢复到空的数据目录
npm run pglite:restore -- ./nextstian-pglite.tar.gz

# 数据目录非空时必须显式确认
npm run pglite:restore -- ./nextstian-pglite.tar.gz --confirm
```

- 备份使用 PGlite 自带的数据目录打包（`dumpDataDir` / `loadDataDir`），只能由兼容的 PGlite 版本读取，不能用 `pg_restore` 导入 PostgreSQL。
- 恢复时先把备份加载到旁边的临时目录，能打开且包含 `documents` 表才会替换。原数据目录改名为 `pglite.before-restore-<时间>` 保留，确认无误后自行删除。
- 服务或其他命令正在占用数据目录时，备份和恢复都会拒绝执行。
- **附件不在备份内。** 请单独复制附件目录（`NEXTSTIAN_ASSETS_DIR`，默认 `<NEXTSTIAN_DATA_DIR 或 ./.nextstian>/assets`）。
- 备份含账号与密钥数据，按敏感文件保管，并与 `BETTER_AUTH_SECRET` 分开存放。
- 恢复旧版本的备份后，启动服务或执行 `npm run db:migrate` 补齐迁移。

## 附件备份

数据库备份不含附件。本地附件存储（`NEXTSTIAN_ASSETS_DIR`）要一并快照持久化卷。使用 S3 / Cloudflare R2 时建议开启对象版本控制。

## 起步内容

空库首次启动时把 `content/docs/` 导入 `main` 空间，并写入 `spaces.seeded_at`。之后即使删光 `main` 的页面，也不会再次导入。设置 `NEXTSTIAN_SKIP_STARTER_SEED=1` 可跳过首次导入。已有实例更新起步内容需要手动 `docs:import`。
