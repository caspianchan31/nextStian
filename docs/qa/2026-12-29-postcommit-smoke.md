# r10 提交后 smoke 检查

- 检查时间：2026-12-29 02:38 UTC
- `HEAD` 与 `origin/main` 均为 `0fdf74348cb28bf4ca15790e0868faab3deb156c`
- 测试与正式应用均运行 `nextstian:1.0.0-oauth-20261229-r10`，应用和 PostgreSQL 容器均为 healthy
- 测试和正式 readiness 均为 HTTP 200
- 测试和正式 OAuth discovery 均为 HTTP 200
- 测试和正式未授权 `/api/mcp` 均为 HTTP 401
- 工作树仅有已知 `.worktrees/` 未跟踪目录
