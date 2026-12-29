# 最终远程环境核验

记录时间：2026-12-29 02:39 UTC

- 测试应用 `nextstian-test` 运行镜像 `nextstian:1.0.0-oauth-20261229-r10`，状态 healthy。
- 正式应用 `nextstian-prod` 运行镜像 `nextstian:1.0.0-oauth-20261229-r10`，状态 healthy。
- 测试和正式 PostgreSQL 容器均为 healthy。
- 测试和正式 `/api/health/ready` 返回 200。
- 测试和正式 `/.well-known/oauth-authorization-server` 返回 200。
- 测试和正式未授权 `/api/mcp` 返回 401。
