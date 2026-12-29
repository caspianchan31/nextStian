# OAuth 2.1 最终完成审计

更新时间：2026-12-29

> 历史快照。该审计记录生成于 r10 与 365 项测试阶段。当前 r11 部署、367 项全量测试和最新浏览器冒烟以 `docs/qa/2026-12-29-oauth-final-verification.md`、`docs/qa/2026-12-29-r11-browser-audit.md` 为准。

## 完成项

- 授权码 + PKCE S256 流程已实现，授权码消费和 token 签发在同一事务内完成，重复消费被拒绝。
- 动态客户端注册已限制为本地 HTTP 回调或管理员白名单 HTTPS 回调，动态注册客户端为公共客户端并使用 `token_endpoint_auth_method=none`。
- 授权码和 refresh token 兑换均校验客户端。机密客户端缺少或提供错误 `client_secret` 会返回 `invalid_client`。
- refresh rotation 使用条件更新避免并发双签发。检测到重放后，family 在事务外撤销，避免异常回滚撤销结果。
- OAuth access token 复用 API Key principal，并沿用 scope、space、path prefix、页面 ACL、当前角色和 `allow_mcp_write` 的交集门禁。
- 用户停用、令牌过期或 refresh family 撤销会阻止访问。空间成员关系和角色变化会在每次请求重新收窄权限。
- MCP 401 discovery、授权服务器 metadata、protected resource metadata、授权确认页、动态注册和 token endpoint 已有实现与部署证据。
- README、README.zh-CN、OAuth 指南和设计决策已补充 Agent 接入方式、scope、登录前置条件、公共客户端说明及实时权限变化说明。

## 验证证据

- `npm run types:check` 通过。
- `npx next build --webpack` 通过。默认 Turbopack 在受限环境因内部端口绑定失败，Webpack 构建器完成了同版本生产构建验证。
- OAuth、页面权限和 MCP 定向测试通过 29 项。
- OAuth 测试包含机密客户端 secret 校验、授权码一次性消费、refresh rotation、并发 refresh replay、scope 与 consent 校验。
- 受控环境全量测试通过 31 个文件、365 项。首次沙箱执行的 3 个 webhook 测试因系统拒绝本机监听失败，允许监听后重跑全绿。
- test/prod 的 r10 部署和真实浏览器回归已记录在 `docs/qa/2026-12-29-oauth-browser-deploy-audit.md`。正式环境只验证了同意页和错误路径，没有代替用户点击“允许”，因此没有产生正式 token。

## 残余风险

- 动态注册当前没有公开的 client revoke API，也没有独立的注册限流机制。部署侧应配合网关限流和管理员数据库撤销流程。
- PKCE challenge 校验使用字符串比较，当前 challenge 来自 URL 且不包含机密，仍可在后续安全波次改为常量时间比较。
- 授权错误在已验证 redirect URI 前返回 JSON，客户端若依赖统一错误回调需要补充标准化 redirect error handling。
- 当前 OAuth 授权页面的 `path_prefix` 绑定会将同一前缀应用到授权用户所有可读空间。若产品需要用户在授权时选择单一空间，需增加明确的 `space_id` 参数和 UI。

## 结论

核心 OAuth 2.1 Agent 接入、权限交集、安全轮换、文档和部署回归均已完成并有验证记录。上面的残余风险属于后续治理和体验增强项，不影响当前 MCP OAuth 基线的使用。
