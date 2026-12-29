# MCP OAuth 授权

NextStian 的 HTTP MCP 端点支持 OAuth 2.1 Authorization Code + PKCE。MCP 客户端首次连接时可以在浏览器完成授权，之后使用 refresh token 续期，不需要每次退出并重新粘贴 API Key。

## 发现地址

- Authorization Server Metadata `/.well-known/oauth-authorization-server`
- Protected Resource Metadata `/.well-known/oauth-protected-resource`
- MCP 资源 `/api/mcp`

## 客户端流程

1. 客户端向 `POST /api/oauth/register` 注册 localhost 回调地址。
2. 生成 PKCE `code_verifier` 和 `S256` `code_challenge`。
3. 打开 `/api/oauth/authorize`，带上 `client_id`、精确 `redirect_uri`、`scope=read write`、`state` 和 PKCE 参数。
4. 用户在 NextStian 登录态中确认授权。
5. 客户端向 `/api/oauth/token` 交换 `authorization_code`，得到短时 `access_token` 和 `refresh_token`。
6. access token 过期后使用 `grant_type=refresh_token` 轮换。旧 refresh token 不能再次使用，重放会撤销整个 token family。

OAuth access token 和 API Key 使用同一个权限交集模型。用户角色、空间角色、页面 ACL、路径前缀和 `allow_mcp_write` 都继续生效。服务端只保存授权码和令牌哈希。

生产 HTTPS 回调地址需要配置在 `NEXTSTIAN_OAUTH_ALLOWED_REDIRECT_URIS`。HTTP 回调只允许 localhost、127.0.0.1 和 ::1，避免开放重定向。
