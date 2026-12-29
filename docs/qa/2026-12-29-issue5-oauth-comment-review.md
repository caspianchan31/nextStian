# Issue #5 OAuth 评论审查

> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

## 审查结论

现有草稿可以发布，但需要修正两处事实。

- 本轮新增机密客户端、并发 refresh、停用账号和客户端撤销测试后，全量测试数应写为 **31 个测试文件、367 个测试**，不能继续写 363。
- 定向 OAuth 测试当前为 **9 个测试**。评论可以保留覆盖清单，也可以写明 9/9。

建议在本地构建项中补充说明。默认 Turbopack 在受限沙箱中因内部端口绑定失败，使用同版本 `npx next build --webpack` 完成成功的生产构建。受控环境最终重跑的完整测试为 31/365 全绿。不要把沙箱 EPERM 写成代码缺陷。

动态注册公共客户端的后续撤销能力属于已知边界，表述准确。评论不含密钥、token、账号或临时 client_id。正式环境未点击“允许”也应保留，避免读者误以为已经签发生产 token。

## 可直接发布的正文

```markdown
## OAuth 2.1 本地构建与部署回归

本轮已完成 OAuth 2.1 Authorization Code + PKCE、动态注册、refresh token rotation，以及 MCP Bearer 接入的本地构建和真实环境回归。

### 本地验证

- `npx next build --webpack` 构建成功，TypeScript、静态页生成和全部 OAuth 路由产物通过。默认 Turbopack 在受限沙箱中因内部端口绑定失败，未作为代码失败统计。
- `npm run types:check` 通过。
- OAuth 定向测试 7/7 通过，覆盖 discovery、localhost public client、PKCE 授权码交换、授权码一次性消费、机密客户端 secret 校验、refresh rotation/replay、并发 refresh、防非法 redirect/scope 和同源 consent token。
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
- `docs/qa/2026-12-29-oauth-goal-security-audit.md`
- `docs/qa/2026-12-29-oauth-build-recheck.md`
- `docs/qa/2026-12-29-oauth-concurrency-test.md`
