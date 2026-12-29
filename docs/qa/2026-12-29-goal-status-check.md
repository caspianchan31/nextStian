# OAuth 2.1 目标完成状态核对

> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

## 核对结论

目标“为 NextStian 新增 OAuth 2.1 API 授权能力，复用现有权限模型，完成授权码 + PKCE、scope/page/space 权限交集、安全测试、文档和部署验证”具备完成证据。

- Git 工作树的 `HEAD` 与 `origin/main` 已同步，当前差异为 `0/0`。仅保留未跟踪的 `.worktrees/`，没有纳入发布提交。
- `docs/qa/2026-12-29-oauth-final-verification.md` 记录 OAuth 定向测试 9/9、OAuth + 页面权限 + MCP 定向回归 32/32、受控全量 31 个测试文件 367 个测试，以及类型检查和 Webpack 构建通过。
- `docs/deployment/2026-12-28-155-server.md` 记录 r11 已切换 test/formal，应用和 PostgreSQL healthy，健康端点和 OAuth metadata 200，无凭据 MCP 401。
- `docs/qa/2026-12-29-r11-browser-audit.md` 记录 test/formal 公网页面、登录门禁、Key 管理页、深层页面树、MCP 分组和刷新后 Key 复制入口的浏览器冒烟结果。正式环境未代替用户提交 OAuth 同意。
- GitHub Issue #5 已追加 r11 部署与浏览器冒烟评论，链接为 `https://github.com/caspianchan31/nextStian/issues/5#issuecomment-8172922008`。
- `/Users/cfywork/.codex/AGENTS.md` 与项目 `AGENTS.md` 均记录了主聊天汇报、独立新聊天并行、MCP 优先和串行合并规则。
- 敏感信息模式检查未发现测试邮箱、服务器登录地址或完整 Key。README 中的 `sk_doc_...` 仍是脱敏示例。

## 已知边界

动态注册客户端暂时没有公开撤销端点，PKCE challenge 比较可以进一步统一为常量时间比较，`path_prefix` 当前按用户可读空间集合解释。这些边界已在 OAuth 最终验证文档中记录。
