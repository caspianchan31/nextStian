> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

## 部署与 100 路用户回归审查

### 回归证据

- 数据文件：`/tmp/nextstian-100-http-users/results.tsv`
- 运行方式：测试环境 100 路 HTTP 用户旅程，覆盖 10 个页面/接口路线，每路线 10 次，并发窗口为 20。
- 原始结果共 100 行，状态码均为 200。
- 统计结果：P50 1.540514 秒，P95 2.395448 秒，最大 2.979870 秒。
- 路线覆盖文档首页、快速开始、MCP 总览、部署说明、Key 页面、MCP 演练台、提案页、空间设置、编辑页和 OAuth discovery。
- 代表性真实浏览器检查曾发现 `/favicon.ico` 404。r9 重新部署后，测试和正式环境均返回 `200 image/x-icon`，该控制台错误已关闭。

### r9 部署状态

| 环境 | 镜像 | 容器 | 健康检查 |
| --- | --- | --- | --- |
| test | `nextstian:1.0.0-oauth-20261229-r9` | `nextstian-test` healthy | `/api/health/ready` 200 |
| production | `nextstian:1.0.0-oauth-20261229-r9` | `nextstian-prod` healthy | `/api/health/ready` 200 |

两套环境的 OAuth authorization server metadata 和 protected resource metadata 均返回 200。未携带凭据访问 `/api/mcp` 均返回 401。服务器清理旧 Docker 镜像和构建缓存后，根分区恢复到 35G 可用空间，未删除 PostgreSQL 数据卷。

### 结论

r9 的部署和公共端点回归通过。100 路无登录 HTTP 旅程全部成功，真实浏览器的 favicon 404 已修复。当前剩余的验证缺口是登录态多角色旅程，包括 member、space admin 和 site owner。
