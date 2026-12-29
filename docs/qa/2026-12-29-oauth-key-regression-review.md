> 独立审查记录，记录于 2026-12-29，模型：未知。

# OAuth 与 API Key 回归审查

## 审查范围

审查 OAuth 2.1 Authorization Code + PKCE、页面 ACL 交集、MCP 未授权响应，以及 API Key 权限二次编辑的代码、测试和部署证据。

## 本地回归

- `tests/oauth.test.ts`、`tests/proposals.test.ts`、`tests/page-permissions.test.ts` 串行运行通过。
- 结果为 3 个测试文件、35 项测试全部通过。
- OAuth 覆盖动态客户端注册、PKCE code exchange、access token 验证、refresh token rotation、refresh replay family revoke、同源 consent token 和跨站伪造拒绝。
- OAuth access token 的 `pagePermissionSubject` 绑定登录用户，页面 ACL 继续与 scope、空间角色和路径前缀交集生效。
- Key 二次编辑覆盖原 secret 继续验证、Key ID 不变、scope 和写入模式更新。`PUT /api/admin/keys` 复用成员角色、空间读取和空间管理权校验。

## 已部署证据

- 测试和正式环境当前均已验证 r9 容器 healthy，`/api/health/ready` 返回 200。
- 两个公开域名的 OAuth authorization server metadata 和 protected resource metadata 返回 200。
- 两个域名的 `/api/mcp` 在无凭据时返回 401，并带 OAuth resource metadata 指引。
- 100 路 HTTP 用户旅程共 100 行，状态码全部为 200。P50 为 1.540514 秒，P95 为 2.395448 秒，最大值为 2.979870 秒。
- r9 修复了 `/favicon.ico`，测试和正式请求都返回 `200 image/x-icon`。

## 风险与后续

- r10 包含 Key 二次编辑和同步改名代码，正在以健康的 r9 作为构建基础部署。部署完成后需要重复 ready、OAuth discovery、MCP 401 和真实页面冒烟。
- 当前缺少登录态 member、space admin 和 site owner 的多角色浏览器旅程。
- Key 更新没有乐观锁字段，同时提交时最后写入者会生效。后续可增加权限变更审计 Diff 和版本冲突提示。
- OAuth 浏览器回归的本地 callback 没有监听器时会显示浏览器错误页，这是回归环境现象，授权码和 token exchange 已由测试覆盖。
