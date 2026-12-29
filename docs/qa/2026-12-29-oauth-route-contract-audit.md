> 独立审计报告，不是规则。记录于 2026-12-29，模型：未知。

# OAuth route 合同审查

范围包括动态注册、授权码 + PKCE、令牌交换、授权服务器发现和 MCP 受保护资源发现。审查依据是当前仓库实现、现有 `tests/oauth.test.ts` 和 MCP Agent 接入路径，未修改共享源码。

## 结论

当前路由可以支持本地 MCP 客户端完成公共客户端注册、S256 PKCE 授权码交换和 refresh token 轮换。发现元数据的端点和 scope 基本齐全，浏览器授权提交有同源保护和一次性 consent cookie。

存在两个优先修复项，都会影响第三方 Agent 的兼容性或安全边界。

## P1

### 授权码交换没有验证机密客户端的 client_secret

`lib/auth/oauth.ts` 的 `registerOAuthClient` 在传入 `createdBy` 时会生成 `clientSecretHash`，`refreshOAuthToken` 会验证这个 hash，但 `redeemAuthorizationCode` 只校验 `client_id`、redirect URI 和 PKCE。`app/api/oauth/token/route.ts` 在 `authorization_code` 分支也不会把 `client_secret` 传入 redeem 函数。

结果是如果数据库中存在机密客户端，攻击者只要拿到授权码和 PKCE verifier，就能绕过 client secret 完成兑换。当前公开动态注册路径只创建公共客户端，所以现有 MCP 路径不直接触发，但实现已经宣告 discovery 支持 `client_secret_post`，两套行为不一致。

建议让 `redeemAuthorizationCode` 接受可选 `clientSecret`，加载客户端并在存在 `clientSecretHash` 时强制校验。公共客户端保持 `none + PKCE`。同时增加 route 测试，覆盖机密客户端缺少、错误和正确 secret 三种情况。

## P2

### 授权端点错误没有按 OAuth 规范回调到已验证的 redirect URI

`GET` 和 `POST /api/oauth/authorize` 在 scope、PKCE、用户授权等错误时直接返回 JSON。对于已经成功识别 client 和 exact redirect URI 的请求，OAuth 客户端通常期望 `302` 回调并携带 `error`、`error_description`、`state`。未知 client 或 redirect URI 不能回调，直接 JSON 是合理的。

建议在完成 client + redirect URI 校验后，统一把 `invalid_request`、`unauthorized_client`、`access_denied` 等错误回调到登记的 URI，并保留 `state`。不要把未验证的 redirect URI 用于回调。至少补充拒绝授权、无效 scope、缺少 challenge 和已登录用户提交异常的 route 测试。

## P3

### 动态注册响应的 `client_id_issued_at` 没有使用持久化时间

`POST /api/oauth/register` 用当前时间生成 `client_id_issued_at`，而不是数据库记录的 `createdAt`。响应通常仍然可用，但重试、日志和审计时间会有微小偏差。建议让 `registerOAuthClient` 返回创建时间，或者由 route 查询客户端后返回持久化值。

### 动态注册错误处理没有区分 JSON 解析错误

`request.json()` 解析失败时返回 `invalid_client_metadata`，这符合大多数动态注册客户端的容错预期。当前错误正文没有 `Cache-Control: no-store` 之外的 `Vary`，不影响功能，但可以固定 `Content-Type: application/json` 以便旧 Agent 解析。

### discovery 的 `client_secret_post` 与公开动态注册契约需要写清楚

发现端点宣告 `token_endpoint_auth_methods_supported: ['none', 'client_secret_post']`，公开注册始终返回 `token_endpoint_auth_method: 'none'` 且不返回 secret。若机密客户端仅由管理员或内部流程创建，需要在文档明确来源和 token 请求方式，避免 Agent 误以为注册接口会返回 secret。

## 已验证的正向行为

- 注册路由要求名称、至少一个 redirect URI，并复用 localhost/127.0.0.1/[::1] HTTP 限制和 HTTPS allowlist。
- OAuth scope 必须含 `read`，授权码使用 S256 PKCE，code challenge 与 verifier 在兑换时校验。
- 授权码消费使用 `consumedAt` 条件更新，重复兑换被拒绝。
- refresh token 轮换后旧 token 重放会吊销整个 family，访问令牌验证会检查 family 吊销。
- 授权提交要求 trusted Host、同源 Origin 和 HttpOnly 同意 cookie。
- discovery 和 protected resource metadata 都不会输出密钥或 token 明文。

## 建议的最小路由测试清单

1. `POST /api/oauth/register` 返回 201、公共客户端 `token_endpoint_auth_method=none`、scope 字符串和 no-store。
2. 注册失败覆盖坏 JSON、非 localhost HTTP、未 allowlist HTTPS、scope 缺 read。
3. `GET /api/oauth/authorize` 未登录跳转登录，已登录返回同意页并设置短时 HttpOnly cookie。
4. `POST /api/oauth/authorize` 覆盖 approve、deny + state、跨站 Origin、错误 consent cookie。
5. token authorization_code 覆盖 PKCE 成功、错误 verifier、错误 client、错误 redirect、重复 code。
6. token refresh 覆盖旋转、错误 client_secret、过期、重放吊销 family。
7. discovery 检查端点 URL、grant/response 类型、S256、scope 清单和缓存头。
8. 机密客户端 authorization_code 缺失/错误/正确 `client_secret` 三种结果。

## 证据文件

- `app/api/oauth/register/route.ts`
- `app/api/oauth/authorize/route.ts`
- `app/api/oauth/token/route.ts`
- `app/.well-known/oauth-authorization-server/route.ts`
- `app/.well-known/oauth-protected-resource/route.ts`
- `lib/auth/oauth.ts`
- `tests/oauth.test.ts`
