> OAuth 2.1 真实部署与浏览器回归审查。记录于 2026-12-29，模型：未知。

# OAuth 真实部署与浏览器回归审查

审查时间为 2026-12-29 02:46–02:48 UTC。范围覆盖 test 与正式环境的当前镜像、OAuth discovery、MCP protected resource、动态客户端注册、PKCE 授权登录回跳、浏览器同意页、token 端点错误处理，以及本地授权码和 refresh rotation 测试。

## 部署状态

| 环境 | 主容器镜像 | 容器状态 | 就绪检查 |
| --- | --- | --- | --- |
| test | `nextstian:1.0.0-oauth-20261229-r10` | healthy | `200`, PostgreSQL ready |
| formal | `nextstian:1.0.0-oauth-20261229-r10` | healthy | `200`, PostgreSQL ready |

SSH 检查显示 test 和 formal 的应用容器均运行同一 r10 镜像，数据库容器也处于 healthy 状态。

## 公开端点回归

在两个环境分别请求以下端点，结果一致。

| 端点 | test | formal | 观察结果 |
| --- | --- | --- | --- |
| `/.well-known/oauth-authorization-server` | 200 | 200 | issuer、authorization endpoint、token endpoint、registration endpoint 均指向当前环境 |
| `/.well-known/oauth-protected-resource` | 200 | 200 | resource 指向 `/api/mcp`，授权服务器为当前环境，声明 `read/write/tree/delete/admin` |
| `/api/health/ready` | 200 | 200 | `status=ok`，数据库为 PostgreSQL |
| `/api/mcp` 无凭据 | 401 | 401 | 返回 JSON unauthorized，要求 live API key 或 OAuth access token |

## 动态注册与授权请求

- test 和 formal 的动态注册端点都返回 `201`。
- 注册响应未返回 client secret，`token_endpoint_auth_method` 为 `none`，符合 public PKCE client 预期。
- 使用 `S256` PKCE challenge 访问 formal authorization endpoint 时，真实 Chrome 会话已经处于登录状态，页面显示“授权 NextStian”。页面明确展示客户端名称、请求的 `read write offline_access` scope，并提示授权仍受当前账号、空间成员关系、页面 ACL 和路径前缀限制。
- 同意页提供“允许访问”和“拒绝”两个按钮。审查过程中没有代替用户点击“允许访问”，因此没有在 formal 环境签发或记录 access token、refresh token。
- 在无登录会话的 HTTP 回归中，authorization endpoint 返回 `302`，跳转到当前环境同源 `/login`，并通过 `oauth_return` 保留完整授权请求。未发现跳转到第三方 origin 的行为。
- 使用未注册的 redirect URI 返回 `400`，错误为 `redirect_uri does not match the registered client`。
- 仅请求 `write` 而不包含 `read` 返回 `400`，错误为 `scope must include read`。

## Token 端点与 refresh rotation

- test 和 formal 的 token endpoint 对伪造 refresh token 均返回 `400 invalid_grant`，没有泄露 token 内容或内部错误。
- 本地 OAuth 测试套件 `tests/oauth.test.ts` 通过，5 个测试全部通过。覆盖 discovery、localhost public client 注册、PKCE 授权码交换、授权码一次性消费、refresh token rotation、refresh replay 后 family 撤销、非法 redirect/scope，以及同源 consent token 校验。
- `npm run types:check` 通过。
- 完整测试套件在允许本地监听后通过。首次部署回归记录为 31 个测试文件、363 个测试，后续新增机密客户端和并发 refresh 回归后，最终全量结果为 31 个测试文件、365 个测试全部通过。第一次在沙箱内运行时仅有 3 个 webhook 测试因 `listen EPERM: operation not permitted 127.0.0.1` 失败，放宽本机监听限制后重跑通过，未形成代码失败证据。
- 本地测试验证 refresh rotation 会签发新的 refresh token，旧 refresh token 重放会触发 replay 错误并使 token family 失效。由于 formal 浏览器审查没有点击授权，线上没有执行会产生真实凭据的完整 token 交换。

## 结论与边界

当前 test/formal 均已运行 OAuth r10 镜像，discovery、protected resource、登录回跳、动态注册、同意页和错误路径均可用。页面层级权限提示已出现在真实同意页，说明 OAuth 授权提示与现有 ACL 约束已接通。

本次没有点击真实用户的“允许访问”，所以没有把生产 access token 或 refresh token 写入报告，也没有声称完成生产 token 交换。动态注册审查创建了两个仅用于本次回归的 public client 记录。当前代码中没有发现公开的 OAuth client 撤销端点，后续应补充管理员撤销/清理能力，或由部署管理员清理这些审查记录。
