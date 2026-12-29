# Issue #5 OAuth 更新草稿

> 供 root 串行合并到 GitHub issue #5。本文只记录已核实结果，不包含密钥、令牌或账号信息。

建议评论标题

`OAuth 2.1 本地构建与 test/formal 回归结果`

建议评论正文

```markdown
## OAuth 2.1 本地构建与部署回归

本轮已完成 OAuth 2.1 Authorization Code + PKCE、动态注册、refresh token rotation，以及 MCP bearer 接入的本地构建和真实环境回归。

### 本地验证

- `npx next build --webpack` 构建成功，TypeScript、静态页生成和全部 OAuth 路由产物通过。
- `npm run types:check` 通过。
- OAuth 定向测试通过，覆盖 discovery、localhost public client、PKCE 授权码交换、授权码一次性消费、refresh rotation/replay、非法 redirect/scope 和同源 consent token。
- 完整测试套件在允许本机监听后通过，共 31 个测试文件、367 个测试。首次沙箱运行的 3 个 webhook 失败来自 `listen EPERM` 环境限制，放宽本机监听后重跑通过。

### test/formal 回归

- test 和 formal 均运行 `nextstian:1.0.0-oauth-20261229-r10`，容器 healthy，就绪检查 200。
- OAuth authorization-server metadata、protected-resource metadata、动态注册均返回 200/201。
- 未登录授权请求会回到当前环境同源 `/login`，未注册 redirect URI 和缺少 `read` scope 的请求会被拒绝。
- 真实 Chrome 已打开并核对授权同意页。页面展示 scope，并提示空间成员关系、页面 ACL、路径前缀和 `allow_mcp_write` 仍然生效。
- 未代替用户点击正式环境“允许访问”，因此没有签发、记录或披露正式 access token/refresh token。

### 当前边界

动态注册创建的 public client 记录需要后续增加管理员撤销/清理能力。当前权限会在每次请求重新收窄，成员移除、角色降级和 `allow_mcp_write` 变更会影响下一次请求。
```

证据文档

- `docs/qa/2026-12-29-oauth-browser-deploy-audit.md`
- `docs/qa/2026-12-29-oauth-docs-agent-audit.md`
- `docs/qa/2026-12-29-oauth-goal-security-audit.md`
