# r10 最终上线审计

> 独立审计记录，不是规则。记录于 2026-12-29 UTC。

## 远程容器

- `nextstian-test` 使用 `nextstian:1.0.0-oauth-20261229-r10`，状态 `Up 7 minutes (healthy)`。
- `nextstian-prod` 使用 `nextstian:1.0.0-oauth-20261229-r10`，状态 `Up 7 minutes (healthy)`。
- `nextstian-test-postgres` 和 `nextstian-prod-postgres` 均为 `postgres:19-alpine` 且 healthy。
- 本次审计未重建 PostgreSQL 容器或数据卷。

## 端点审计

| 环境 | readiness | OAuth discovery | MCP 未授权 |
| --- | ---: | ---: | ---: |
| test | 200 | 200 | 401 |
| prod | 200 | 200 | 401 |

未授权 MCP 返回 401，认证边界仍然生效。

## Git 状态

- 本地 `HEAD`：`c1e83fdedefb73450b412f262f4c515ab1ec1a06`
- `origin/main`：`c1e83fdedefb73450b412f262f4c515ab1ec1a06`
- 本地与远程 main 已同步。
- 唯一未跟踪路径为 `.worktrees/`，它仍由 3 个 Git linked worktree 管理，未在本审计中删除。

## 结论

r10 已在测试和正式环境运行，容器健康、关键端点通过，仓库主分支同步。未发现部署漂移。
