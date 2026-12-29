> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

# OAuth 文档修订审查

## 范围

核对 `README.md`、`README.zh-CN.md`、`docs/guides/oauth-mcp.md` 和 `docs/decisions/2026-12-29-oauth-api-authorization.md` 与当前 OAuth 实现、路由和测试的描述是否一致。

## P1 需要修订

1. `README.zh-CN.md` 没有 OAuth 2.1 接入章节。中文读者只能从英文 README 或独立指南发现 OAuth，首页能力表也只突出静态 API Key。建议在认证能力表、能力清单和 Agent 接入部分补充 OAuth 2.1 Authorization Code + PKCE，以及 API Key 兼容模式。
2. `README.md` 的认证能力表仍把浏览器 OAuth 概括为“频繁过期”，容易让读者误解为本项目不支持长期 Agent 授权。应改成“OAuth 2.1 + refresh token，或 user-bound scoped API Key”，并说明 access token 短时有效、refresh token 自动轮换。
3. `docs/guides/oauth-mcp.md` 缺少动态注册的请求和响应示例。需要明确 `POST /api/oauth/register` 使用 `client_name`、`redirect_uris`、可选 `scope`，只返回公共客户端 `token_endpoint_auth_method: none`，不会发放 `client_secret`。
4. 指南没有列出完整 scope。应写明 `read` 必须存在，其他能力域为 `write`、`tree`、`delete`、`admin`，可选 `offline_access` 用于 refresh token。客户端请求的 scope 还会与注册客户端允许范围和用户当前权限求交集。
5. 指南缺少授权前置条件。需要说明用户必须先在 NextStian 登录，授权页会展示 scope、空间、页面 ACL、路径前缀和写入模式，批准后才回调；没有登录态会跳转同源 `/login`。
6. 指南中的“服务端只保存授权码和令牌哈希”不准确。实现保存的是授权码哈希、access token 哈希和 refresh token 哈希，明文只在签发或回调响应中短暂出现。建议统一为“服务端不保存明文授权码或令牌，只保存 SHA-256 哈希”。

## P2 需要澄清

1. `docs/decisions/2026-12-29-oauth-api-authorization.md` 把“空间成员关系变化”描述成 OAuth token 立即失效。实现是在每次请求重新读取用户、空间成员角色、页面 ACL 和 `allow_mcp_write`，因此多数变化会收窄能力，私有空间移除会拒绝访问，但公共或 internal 空间的读取可能继续有效。文档应改成“下一次请求实时重新计算并收窄权限”，不要承诺所有成员变化都使 token 全局失效。
2. 决策记录提到“Key 吊销继续使用现有 Key 吊销语义”，OAuth access token 的实际吊销还包括 access token 过期、refresh family 重放和用户停用。建议把这些条件合并为一处，避免读者以为可以在 API Key 页面直接管理 OAuth client 或 token。
3. 指南已给出 Claude Code、Cursor、Codex 的通用 URL，但没有标注各客户端需要自行支持 Protected Resource Metadata、动态注册和浏览器回调。建议把“客户端支持条件”放在通用配置代码块前，并保留 API Key 兼容方案的链接。
4. 动态注册允许 localhost、127.0.0.1 和 ::1 的 HTTP 回调，HTTPS 回调需要 `NEXTSTIAN_OAUTH_ALLOWED_REDIRECT_URIS` 精确白名单。README 与指南都应明确这是服务端管理员配置，而不是客户端自己放宽。

## 建议的最小验收

- 中文 README 能在首页找到 OAuth 2.1 接入入口。
- 指南包含动态注册 JSON、授权 URL 参数、token 交换参数和 refresh token 示例。
- 指南明确公共客户端无 secret，PKCE S256 必填，scope 必须包含 `read`。
- 文档不再声称服务端保存明文授权码或令牌，也不再声称任意成员变化都会立即让 token 失效。
