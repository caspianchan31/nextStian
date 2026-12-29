## r11 部署与正式站浏览器冒烟

r11 已在 155 的 test/formal 环境切换完成，镜像为 `nextstian:1.0.0-oauth-20261229-r11`，应用和 PostgreSQL 容器均为 healthy。两个环境的 live、ready、OAuth authorization-server metadata、protected-resource metadata 均返回 200，无凭据 `/api/mcp` 返回 401。

正式站真实浏览器冒烟确认 Key 管理页、深层页面树、MCP 分组和刷新后的 Key 复制入口正常。未登录授权请求会回到同源登录页，正式环境没有代替用户提交 OAuth “允许”，因此没有签发正式 token。

本轮代码与回归结果：OAuth 定向测试 9/9，OAuth + 页面权限 + MCP 定向回归 32/32，受控环境全量测试 31 个文件、367 个测试，类型检查和 Webpack 生产构建均通过。

详细记录：

- [`docs/qa/2026-12-29-r11-browser-audit.md`](https://github.com/caspianchan31/nextStian/blob/main/docs/qa/2026-12-29-r11-browser-audit.md)
- [`docs/deployment/2026-12-28-155-server.md`](https://github.com/caspianchan31/nextStian/blob/main/docs/deployment/2026-12-28-155-server.md)

已知边界仍是动态注册客户端暂无公开撤销端点、PKCE challenge 比较可进一步统一为常量时间比较，以及 `path_prefix` 当前按用户可读空间集合解释。
