# OAuth 与 Agent 接入文档审查

> 历史参考，不是规则。记录于 2026-12-29，模型：未知。

## 审查范围

本审查核对了 OAuth 2.1 Authorization Code + PKCE 的实现、MCP 接入说明、权限交集说明，以及中英文 README 是否能让 Agent 开发者完成接入。检查的主要文件如下：

- `lib/auth/oauth.ts`
- `app/api/oauth/register/route.ts`
- `app/api/oauth/authorize/route.ts`
- `app/api/oauth/token/route.ts`
- `app/.well-known/oauth-authorization-server/route.ts`
- `app/.well-known/oauth-protected-resource/route.ts`
- `app/api/mcp/route.ts`
- `docs/guides/oauth-mcp.md`
- `docs/decisions/2026-12-29-oauth-api-authorization.md`
- `README.md`
- `README.zh-CN.md`
- `tests/oauth.test.ts`
- `tests/page-permissions.test.ts`

## 结论

OAuth 的核心流程与当前代码基本一致，已有文档已经覆盖发现、动态注册、PKCE、授权码交换、刷新令牌轮换、MCP URL 配置和 API Key 兼容方式。页面 ACL 绑定授权用户，scope、空间角色、空间可见性、路径前缀和 `allow_mcp_write` 继续通过原有权限链路计算，这一点有代码和测试依据。

当前文档还不能算完整的 Agent 接入手册。最明显的问题是中文版 README 没有 OAuth 接入章节，英文 README 中的 OAuth 章节却使用中文标题和正文。动态注册请求、允许的 scope、登录前置条件和公共客户端的 `token_endpoint_auth_method=none` 也没有在主 README 中讲清楚。决策记录中还有一处把“空间成员关系变化”写成令牌立即失效，实际行为是下一次请求重新计算权限并收窄访问范围，令牌本身不会因为单个空间成员关系变化而全局失效。

## 已核实且与代码一致的内容

1. 发现端点为 `/.well-known/oauth-authorization-server` 和 `/.well-known/oauth-protected-resource`，授权端点、令牌端点、动态注册端点和 `S256` 能力由路由返回。
2. 授权码流程要求 `response_type=code`、精确 `redirect_uri`、PKCE `S256`、`state` 和一次性 consent cookie。未登录时会跳转到同源 `/login`，登录后回到授权请求。
3. 动态注册的公共客户端使用 localhost、`127.0.0.1` 或 `::1` 的 HTTP 回调。HTTPS 回调必须完整匹配 `NEXTSTIAN_OAUTH_ALLOWED_REDIRECT_URIS`，代码不接受通配符或带片段的地址。
4. `authorization_code` 和 `refresh_token` 两种 grant 均已实现。授权码有效期为 60 秒，访问令牌默认 1 小时，刷新令牌默认 30 天。刷新令牌轮换，重放会吊销整个 token family。
5. `/api/mcp` 未携带有效 Bearer 凭据时返回 401，并通过 `WWW-Authenticate` 指向 protected resource metadata。现有 `sk_doc_` API Key 仍可使用。
6. OAuth access token 的 principal 使用授权用户作为 `pagePermissionSubject`，因此页面 ACL 会继承该用户的授权。scope、space role、空间可见性、`spaceIds`、路径前缀和 `allow_mcp_write` 仍是交集约束。`admin` 也不能越过空间、页面或路径边界。
7. 测试覆盖 discovery、localhost redirect 校验、PKCE 交换、授权码一次性消费、刷新令牌重放、同源 consent 校验、非法 HTTP 回调和 OAuth 页面 ACL 继承。

## 发现的问题与风险

### P1：中文版 README 缺少 OAuth Agent 接入章节

`README.md` 在“Connect Claude Code & Cursor”下已经有 OAuth 配置，但 `README.zh-CN.md` 同一位置只有 API Key 配置。中文用户无法从主入口看到 OAuth 自动发现、浏览器授权和 refresh token 续期的接入方式。

建议在 `README.zh-CN.md` 添加与 `README.md` 对等的 OAuth 小节，并链接 `docs/guides/oauth-mcp.md`。同时把英文 README 的章节标题和正文改为英文，或把两份 README 的语言边界统一，避免英文入口出现中文混排。

### P1：主 README 的能力描述会让人误以为只有 API Key

中英文 README 的能力表和功能列表主要写“归属到人的 Scoped API Key”，而 OAuth 章节只在后文出现。该描述没有直接错误，但与已经上线的 OAuth MCP 接入能力不完整，用户容易错过无须手工粘贴 Key 的方案。

建议在认证能力表中写明“Scoped API Key 与 OAuth 2.1 MCP”并链接接入指南，同时保留 API Key 作为旧客户端兼容方式。

### P1：OAuth 指南缺少动态注册请求示例和 scope 清单

`docs/guides/oauth-mcp.md` 只写“POST `/api/oauth/register` 注册 localhost 回调地址”，没有给出请求体。实现实际接受 `client_name`、`redirect_uris` 和 `scope`，返回 `client_id`、`token_endpoint_auth_method=none`、grant 类型和允许 scope。指南也没有列出 `read`、`write`、`tree`、`delete`、`admin`、`offline_access`，以及 scope 必须包含 `read` 的约束。

建议增加一个可复制的 JSON 请求和响应示例，并明确动态注册返回公共客户端，不返回 client secret。`client_secret_post` 虽然出现在 discovery 的能力列表中，但当前公开动态注册路径不会签发 secret，Agent 应使用 `token_endpoint_auth_method=none` 和 PKCE。

### P2：登录前置条件需要更直白

指南第 4 步写了“用户在 NextStian 登录态中确认授权”，但没有明确授权端点不会创建账号或替代 Better Auth 登录。建议写成“浏览器必须先登录 NextStian。未登录会跳转同源 `/login`，登录后返回授权页”。这能解释 Agent 为什么需要一次浏览器交互，也能避免把 OAuth API 当成无头密码登录接口。

### P2：密文保存描述需要改成“不保存明文”

指南写“服务端只保存授权码和令牌哈希”，容易理解为 OAuth 客户端和授权记录都不保存。实现会保存客户端 ID、精确回调地址、用户 ID、scope、空间 ID、路径前缀、write mode 和哈希。建议改为“服务端不保存授权码、access token 和 refresh token 的明文，只保存哈希及完成校验所需的授权元数据”。

### P2：权限撤销语义在决策记录中表述过强

`docs/decisions/2026-12-29-oauth-api-authorization.md` 写“用户被停用、空间成员关系变化或 Key 被吊销后立即失效”。代码会在每次请求重新读取用户停用状态和空间成员角色，并在空间、页面和写入检查时收窄权限。用户停用会使 OAuth access token 失效，Key 吊销适用于 API Key。空间成员关系变化通常不会让 OAuth token 全局失效，而是让受影响空间的请求失去访问或写入权限。

建议改为“用户停用会使 access token 失效。空间成员关系、页面 ACL、空间开关和角色变化会在下一次请求重新计算并立即收窄有效权限”。

## 权限说明是否满足需求

部分满足。`docs/guides/oauth-mcp.md` 已经写出 space role、page ACL、path prefix、scope 和 `allow_mcp_write` 的交集，也说明 `propose` 模式的限制。页面级权限的关键实现事实是 OAuth principal 使用授权用户的页面 ACL 身份，这一点已在决策记录和测试中出现。

仍建议补充一个最小示例，展示同一个 OAuth token 在以下情况下的结果：

- 用户拥有空间成员资格，但页面 ACL 拒绝目标页面时返回无权访问。
- token 申请了 `write`，但空间角色只有 `viewer` 时只能读。
- token 的 `path_prefix` 不覆盖目标路径时不能读写。
- `allow_mcp_write=false` 时 MCP 写操作被拒绝，读取仍可用。

这样才能把“权限到页面”的产品要求从概念说明落到 Agent 开发者可验证的行为。

## 推荐修改顺序

1. 先同步 `README.md` 与 `README.zh-CN.md` 的 OAuth 接入章节，加入动态注册 JSON、scope 清单、登录前置条件和 API Key fallback。
2. 再补充 `docs/guides/oauth-mcp.md` 的注册、授权、token、refresh curl 示例，并改正“不保存明文”和 HTTPS 回调的精确匹配表述。
3. 修订 `docs/decisions/2026-12-29-oauth-api-authorization.md` 的撤销语义，区分 token 失效和权限实时收窄。
4. 在指南中追加页面 ACL、空间角色、路径前缀和 `allow_mcp_write` 的四个最小权限示例。

## 验证命令

本审查使用以下命令读取和对照实现，没有写入密钥、令牌或账号信息：

```bash
sed -n '1,240p' docs/guides/oauth-mcp.md
cat docs/decisions/2026-12-29-oauth-api-authorization.md
grep -n -i -E 'oauth|mcp|api key|agent|鉴权|认证|权限' README.md README.zh-CN.md
sed -n '1,360p' tests/oauth.test.ts
sed -n '1,280p' lib/auth/oauth.ts
sed -n '1,160p' app/api/mcp/route.ts
```

