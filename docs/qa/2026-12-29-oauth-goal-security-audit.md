> 独立安全审计记录，记录于 2026-12-29，模型：未知。

# OAuth 2.1 目标安全审计

## 审计范围

本审计核对 OAuth 2.1 Authorization Code + PKCE 的注册、授权、令牌交换、refresh rotation、scope/space/page ACL 交集、redirect URI、issuer、MCP `WWW-Authenticate`、用户停用和数据库迁移。审计只读代码和运行测试，没有修改共享源码。

主要检查文件包括：

- `lib/auth/oauth.ts`
- `app/api/oauth/register/route.ts`
- `app/api/oauth/authorize/route.ts`
- `app/api/oauth/token/route.ts`
- `app/.well-known/oauth-authorization-server/route.ts`
- `app/.well-known/oauth-protected-resource/route.ts`
- `lib/auth/keys.ts`
- `lib/auth/types.ts`
- `lib/docs/page-permissions.ts`
- `app/api/mcp/route.ts`
- `drizzle/0011_oauth_api_authorization.sql`
- `tests/oauth.test.ts`、`tests/page-permissions.test.ts`、`tests/mcp-v05.test.ts`

## 验证结果

- 在审计开始时，定向 OAuth/权限/MCP 回归为 3 个文件、28 项通过。共享工作树随后增加了 confidential client 校验，并把授权码和 refresh rotation 包进数据库事务。修复 replay family 提交和类型推断后，当前工作树重跑为 3 个文件、29 项通过，`npm run types:check` 也通过。
- 当前改动前的全量 `npx vitest run --reporter=dot` 结果为 30 个文件、360 项通过，3 项失败。失败均来自 `tests/webhooks.test.ts` 在受限沙箱中监听 `127.0.0.1` 时返回 `EPERM`，与 OAuth 代码无关。refresh transaction patch 合入后的全量测试仍应由 root 再跑一次。
- 未发现可以直接绕过页面 ACL、空间角色、path prefix 或 `allow_mcp_write` 的 OAuth 越权路径。OAuth access token 通过 `verifyToken` 进入既有 API Key principal 链路，`pagePermissionSubject` 绑定授权用户，页面权限继续读取实时用户空间成员关系和页面授权。

## 已核实的安全控制

1. 授权码要求 `response_type=code`、PKCE `S256`、精确匹配的 `redirect_uri`，授权码数据库消费使用 `consumed_at IS NULL` 的原子更新。
2. HTTP 回调只允许 localhost、`127.0.0.1` 和 `[::1]`。HTTPS 回调必须完整出现在 `NEXTSTIAN_OAUTH_ALLOWED_REDIRECT_URIS`，不接受片段、用户名或密码。
3. 授权确认页使用短时 HttpOnly、SameSite cookie。POST 会执行可信 Host、Origin、Fetch Metadata 检查，并用常量时间比较确认 cookie。
4. 授权码、access token 和 refresh token 只以 SHA-256 哈希写入数据库。refresh token 轮换，检测到已使用令牌后会吊销整个 family，访问令牌验证也会检查 family 是否被吊销。
5. MCP 无有效 Bearer 凭据时返回 401，并在 `WWW-Authenticate` 中给出受保护资源 metadata 地址。issuer 和 metadata 地址优先采用 `BETTER_AUTH_URL`，避免反向代理内部主机名泄露。
6. `createApiKeyPrincipal` 会把 token scope 与站点角色求交集。请求阶段还会重新检查空间成员角色、空间可见性、路径前缀、页面 ACL 和 MCP 写入开关。

## 发现的问题

### 已修复：refresh rotation 并发竞态与 replay family revoke

位置：当前工作树 `lib/auth/oauth.ts:315-351`。

审计中发现原实现忽略了 `used_at IS NULL` 更新的影响行数，存在并发 refresh 可能双签发的问题。共享工作树随后改为事务加 `RETURNING`，并将 replay family 的 `revoked_at` 更新移到事务提交后。期间短暂出现的“事务内更新后抛错导致回滚”回归也已修复，当前 `tests/oauth.test.ts` 的 refresh replay 断言已通过。

仍建议补一个真正的并发 `Promise.all` 回归，确认同一 refresh token 的并发请求最多一个成功。当前测试已覆盖顺序 replay family revoke，尚未覆盖并发调度下的数据库行为。

### P1：停用账号没有撤销 OAuth refresh/access 记录

位置：`lib/auth/oauth.ts:292-310`、`app/api/admin/users/route.ts:456-472`。

access token 验证会实时检查 `user.disabled_at`，所以账号停用后当前 access token 不能调用 API。但是 refresh 流程只读取 refresh token 和 client，没有检查用户是否停用。停用期间仍能旋转并签发新的 access/refresh token。停用后重新启用账号时，停用前的旧 token family 仍可能重新恢复为有效凭据。管理员停用事务当前只删除 session、吊销 API Key 和未使用邀请，没有同步吊销 OAuth token family。

建议：refresh 时 join 用户并拒绝 `disabled_at IS NOT NULL`。账号停用事务同时将该用户的 OAuth access/refresh token 标记为 revoked，或者批量吊销其 family。增加“停用、尝试 refresh、重新启用后旧 token 仍不可用”的回归测试。

### P1：动态客户端注册没有限流或生命周期治理

位置：`app/api/oauth/register/route.ts:6-32`。

动态注册端点完全匿名，未调用 `assertTrustedRequest`，也未使用现有 rate-limit 工具。攻击者可以反复提交合法的 localhost 回调，持续填充 `oauth_clients` 表。该问题当前不会直接获得用户空间权限，因为授权码仍需要用户登录、同意和 PKCE，但会带来数据库增长、日志噪音和客户端枚举治理成本。

建议：按来源 IP 和可选设备指纹对注册请求限流，设置每个来源的活跃公共客户端上限，清理长期未使用的客户端。若部署场景不需要开放动态注册，可以改成管理员创建或通过受信 MCP 客户端注册。保留精确 redirect URI 校验，不能用限流替代校验。

### P2：consent cookie 的 Secure 属性只看内部 request URL

位置：`app/api/oauth/authorize/route.ts:37-40`。

`consentCookie` 仅在 `new URL(request.url).protocol === 'https:'` 时添加 `Secure`。反向代理部署中 `request.url` 可能是内部 `http://...:3000`，即使公开站点通过 HTTPS 提供服务，cookie 仍可能没有 `Secure`。HttpOnly 和 SameSite 仍然存在，当前公开部署依赖内网端口不可达来降低风险。

建议：复用 `isHttpsRequest(request.headers, request.url)` 或已解析的公开 origin 来决定 Secure 属性，并补一个带 `x-forwarded-proto: https`、内部 HTTP request URL 的回归测试。

### P2：PKCE challenge 比较不是常量时间比较

位置：`lib/auth/oauth.ts:202-205`。

`verifyPkce` 用 `computed === challenge` 比较 S256 结果。challenge 本身在授权请求和数据库中可见，实际利用难度低，暂未构成可利用的越权路径，但可以统一使用 `timingSafeEqual`，减少实现与其他 token/hash 比较的侧信道差异。

### P2：token response 的 `scope` 可能高于最终有效 scope

位置：`lib/auth/oauth.ts:248-254`、`lib/auth/types.ts:218-240`。

授权请求可以申请 client 允许的 `admin`、`write` 等 scope。令牌返回的 `scope` 直接回显授权请求，而 `createApiKeyPrincipal` 随后还会按站点角色求交集，空间 viewer 或非成员在特定空间最终只能得到更窄的能力。这样客户端看到的 scope 与真实可用能力可能不一致，通常表现为客户端以为可写但调用被拒绝，不会形成权限提升。

建议：明确文档将 OAuth scope 定义为请求上限，或者在签发时计算并返回可授予的全局交集。若不同空间的有效 scope 不同，响应中至少返回角色上限后的全局 scope，并继续在每个请求按空间重新求交集。

## 后续优先级

1. 先修复 refresh rotation 并发竞态，追加并发测试。
2. 把账号停用纳入 OAuth family 吊销，并拒绝停用用户 refresh。
3. 给动态注册加限流、活跃客户端上限和清理策略。
4. 修正反向代理下的 Secure cookie，随后处理 PKCE 常量时间比较和 scope 回显语义。

## 结论

OAuth 2.1 的主流程、PKCE、精确回调校验、授权确认、防重放和权限交集已经具备，页面级权限继续复用现有模型。当前实现还不应标记为“并发安全和账号生命周期完全收口”，至少需要先处理 refresh rotation 竞态和停用账号的 refresh 生命周期问题。动态注册治理属于上线运维风险，Secure cookie、PKCE 比较和 scope 回显属于兼容性与纵深防御改进。
