# 最后远程状态核验

> 只读核验，记录于 2026-12-29 UTC。不是规则。

- 测试和正式应用均运行 `nextstian:1.0.0-oauth-20261229-r10`，状态为 `healthy`。
- `nextstian-test-postgres` 和 `nextstian-prod-postgres` 均为 `healthy`。
- 测试和正式 Compose 文件都已指向 r10。
- 测试与正式 `/api/health/ready` 均返回 200。
- 测试与正式 OAuth authorization server discovery 均返回 200。
- 测试与正式 protected resource metadata 均返回 200。
- 测试与正式 `/favicon.ico` 均返回 200。
- 测试与正式未授权 `/api/mcp` 均返回 401。
- 本次仅做只读检查，没有重启容器、修改配置或触碰数据库卷。
