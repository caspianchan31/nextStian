# r11 部署监控记录

> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

## 监控范围

本任务只读监控 155 `root@155.94.132.105` 上的 r11 镜像构建，不切换 test/formal Compose，不修改远程服务和数据卷。

## 结果

- 远程构建命令为 `docker buildx build --load -f Dockerfile.nextstian-v1 -t nextstian:1.0.0-oauth-20261229-r11 .`。
- 远程源码已由 root 同步到 `/opt/nextstian-src`，构建使用现有 `Dockerfile.nextstian-v1` 和 r9 运行时基础镜像。
- r11 构建期间 `nextstian-test`、`nextstian-prod` 及两个 PostgreSQL 容器持续 `healthy`。
- r11 镜像构建完成，镜像 ID 为 `sha256:b98909223b35f1251f4c51cd6e2ad7822ca8b2cac41a3d5840b208611dc76139`。
- 监控结束时 test/formal 尚未切换到 r11，后续切换和端点回归由 root 串行执行。
