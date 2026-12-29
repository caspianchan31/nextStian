# 最终远程健康检查

> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

- test 容器运行 `nextstian:1.0.0-oauth-20261229-r10`，状态 running，健康状态 healthy。
- prod 容器运行 `nextstian:1.0.0-oauth-20261229-r10`，状态 running，健康状态 healthy。
- test/prod `/api/health/ready` 均返回 200。
- test/prod `/.well-known/oauth-authorization-server` 均返回 200。
- test/prod 未授权 `/api/mcp` 均返回 401。
- 本次仅做只读检查，没有修改部署或数据库。
