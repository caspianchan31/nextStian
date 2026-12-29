> 独立监控记录，不是规则。记录于 2026-12-29，模型：未知。

## r10 构建监控

- 远程目标 `root@155.94.132.105`。
- 初次构建因 Docker 清理回收了历史基础镜像 `nextstian:0.5.0-keys-localstorage-20261228`，Docker 返回 `pull access denied`。
- 部署侧将临时 Dockerfile 的基础镜像切换为当前健康的 `nextstian:1.0.0-oauth-20261229-r9`，没有改动业务数据库卷。
- r10 最终构建成功，镜像 ID `294f06b2c9ae`，标签 `nextstian:1.0.0-oauth-20261229-r10`。
- 构建完成时服务器根分区约 76% 使用率，可用空间约 34 GB。
- 测试和正式容器在构建期间保持 healthy，尚未在本报告写入切换结果。

## r10 切换结果

- 测试 Compose 已切换到 r10。`/api/health/ready`、OAuth discovery、protected resource metadata、`/favicon.ico` 均返回 200，未授权 `/api/mcp` 返回 401。
- 正式 Compose 已切换到 r10，并通过同样的端点检查。PostgreSQL 容器和数据卷均未重建。
- 本地源码构建通过，远端初次失败的归因是历史基础镜像缺失，不是源码或 TypeScript 构建失败。
