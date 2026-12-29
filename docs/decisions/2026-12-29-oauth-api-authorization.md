# OAuth API 授权设计

## 目标

让第三方 Agent 和本地工具通过 OAuth 2.1 Authorization Code + PKCE 获取 NextStian API 访问令牌。授权结果必须继续受现有用户角色、空间角色、页面 ACL、路径前缀和 API scope 交集约束。

## 复用边界

Better Auth 继续负责用户登录、会话和外部 OIDC 登录。它当前提供 OAuth 客户端登录能力，没有可直接复用的 OAuth Authorization Server。API 授权服务器使用独立的 OAuth 客户端、授权码和令牌表，但访问令牌落到现有 `api_keys` 语义，继续复用 `verifyToken`、`resolvePrincipal` 和所有页面 ACL 链路。OAuth principal 的页面 ACL 身份绑定到完成授权的用户，因此用户级页面授权会继续生效，scope、空间角色和路径前缀仍是更窄的上限。

这样可以避免新增 `Principal` 类型后遗漏 `principal.kind === 'api_key'` 的审计、提案、附件、Webhook、导出和 MCP 分支。OAuth 令牌仍只保存哈希，吊销继续使用现有 Key 吊销语义。

## 协议表面

- `GET /.well-known/oauth-authorization-server` 返回 issuer、authorization endpoint、token endpoint、PKCE `S256` 能力和支持的 scopes。
- `GET /api/oauth/authorize` 校验 `client_id`、精确 `redirect_uri`、`response_type=code`、`code_challenge_method=S256` 和 scope，已登录用户看到授权确认页。
- `POST /api/oauth/authorize` 接收批准或拒绝。批准生成一次性短时授权码并把 `code` 与原始 `state` 返回到已注册的 redirect URI。拒绝只返回标准 OAuth 错误，不泄露用户或空间信息。
- `POST /api/oauth/token` 接受 `grant_type=authorization_code` 和 `grant_type=refresh_token`。授权码交换必须校验 `code_verifier`、client、redirect URI 和未消费状态。
- 客户端注册通过本地 MCP 客户端的动态注册完成。HTTP 回调仅允许 localhost，生产 HTTPS 回调需要管理员白名单，避免未审核的公网回调。

## 数据和安全约束

- `oauth_clients` 保存 client ID、可选的 client secret 哈希、精确 redirect URI 列表、允许的 grant 类型和允许 scope。公共客户端不得使用 client secret，必须使用 PKCE。
- `oauth_authorization_codes` 只保存 code 哈希、client、用户、redirect URI、scope、code challenge、创建/过期/消费时间。明文 code 只在一次重定向中出现。
- Refresh Token 使用轮换和哈希保存。每次使用都撤销旧 token，检测到重放时撤销整个 token family。
- OAuth access token 通过现有 Key principal 语义创建，授权 scope、space IDs、path prefixes 和 write mode 都是授权确认时的上限。用户被停用或 refresh family 被吊销后立即失效，空间成员关系、角色和 `allow_mcp_write` 会在每次请求重新求交集并实时收窄。
- redirect URI 必须完整字符串匹配，禁止通配符、片段和不安全的生产回调。开发环境允许 localhost 端口以外不放宽校验。
- 授权码有效期不超过 60 秒且只能消费一次。访问令牌默认短时有效，服务端日志、错误响应和审计事件不记录 token、code、verifier 或 client secret。

## 非目标

首版不实现 OpenID Connect ID Token、JWK/JWT 签发、设备授权流程或第三方身份提供商。需要身份登录时继续复用 Better Auth/OIDC。

## 当前实现状态（2026-12-29）

已完成首个可用切片

- `/.well-known/oauth-authorization-server` 和 `/.well-known/oauth-protected-resource` 提供 MCP OAuth discovery。
- `POST /api/oauth/register` 支持本地 MCP 客户端动态注册。HTTP 回调只允许 localhost/127.0.0.1，生产 HTTPS 回调必须列入 `NEXTSTIAN_OAUTH_ALLOWED_REDIRECT_URIS`。
- `GET/POST /api/oauth/authorize` 使用登录态、精确 redirect URI 和 PKCE S256。页面显示授权确认，拒绝会原样返回 state。
- `POST /api/oauth/token` 支持 authorization_code 和 refresh_token。access token 默认 1 小时，refresh token 默认 30 天，每次刷新轮换，检测重放会撤销整个 token family。
- `/api/mcp` 的 401 现在返回 `resource_metadata`，同时继续接受现有 `sk_doc_` Key。OAuth access token 复用 API Key principal 结构，但页面 ACL 身份绑定到授权用户，因此空间、页面、路径前缀、角色和 `allow_mcp_write` 仍沿用原有门禁。
- OAuth 令牌、授权码和 refresh token 只保存 SHA-256 哈希。用户停用、refresh family 重放或令牌过期会立即阻止访问，成员关系变化会在下一次请求按当前角色和空间可见性收窄权限。

验证覆盖 OAuth discovery、localhost redirect 白名单、PKCE 交换、授权码一次性消费、refresh rotation、重放撤销、scope 必须包含 read、页面 ACL 用户授权继承和非法 HTTP 回调。动态注册只接受公共 localhost 客户端，不开放任意 HTTPS 回调。
