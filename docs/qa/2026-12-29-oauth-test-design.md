# OAuth 测试设计建议

本报告只记录建议，不修改共享源码。

## 当前已有覆盖

`tests/oauth.test.ts` 已覆盖 discovery、localhost 动态注册、PKCE 授权码兑换、一次性消费、refresh rotation/replay、scope 必须包含 `read`、同源 consent token。现有页面 ACL 测试覆盖 OAuth principal 的用户级页面授权继承，但没有完整走 OAuth token route。

## P1 路由合同测试

1. `POST /api/oauth/token` 以 `grant_type=authorization_code` 兑换由 `createdBy` 创建的机密客户端授权码。缺少 `client_secret` 或 secret 错误时返回 401 与 `error=invalid_client`，正确 secret 成功。公共客户端缺少 secret 仍成功。
2. 授权码兑换使用错误 `client_id`、精确 redirect URI 之外的 URI 或错误 `code_verifier` 时返回 `invalid_grant`，授权码保持未消费，后续正确请求仍可成功。
3. 已撤销客户端的授权码不能兑换。动态注册返回 `token_endpoint_auth_method=none` 且不返回明文 secret。

## P1 并发和生命周期测试

1. 对同一授权码发起 `Promise.all` 两次兑换，最多一个成功，另一个返回 `invalid_grant`，数据库只产生一组 token。
2. 对同一 refresh token 发起 `Promise.all` 两次刷新，最多一个成功，重放路径会在事务提交后持久化撤销整个 family，任何已签发 access token 都无法继续验证。
3. 过期 access token、撤销 access token、refresh family 撤销、停用用户都返回 `null`。事务异常时不能留下“授权码已消费但没有 token”的半成品状态。

## P1 权限交集测试

使用两个空间、不同成员角色和至少一个受限页面，走真实 OAuth token 生成路径后调用 MCP 或文档服务。

- scope 缺少 `read` 时不能读任何资源。
- `spaceIds` 只包含授权空间，另一空间统一返回 404。
- `path_prefix` 只能访问同一空间内的目标路径，不能通过另一个空间的同名路径扩大范围。
- 页面 ACL 以授权用户身份匹配，页面 `viewer/editor/manager` 分别限制读、编辑和管理。
- 成员移除、角色降级、空间 `allow_mcp_write=false` 后，下一次请求重新收窄权限。
- `writeMode=propose` 只允许文档编辑类 MCP 提案，移动、排序、删除、恢复、REST 写入和附件上传保持拒绝。

## P2 协议错误测试

已验证 redirect URI 后的错误应按客户端支持情况回调并保留 `state`。实现若选择直接 JSON，文档需明确这是当前行为，并补充客户端兼容性回归。
