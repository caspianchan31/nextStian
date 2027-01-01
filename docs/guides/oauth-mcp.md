# MCP OAuth 授权

NextStian 的 HTTP MCP 端点支持 OAuth 2.1 Authorization Code + PKCE。MCP 客户端首次连接时可以在浏览器完成授权，之后使用 refresh token 续期，不需要每次退出并重新粘贴 API Key。运行在云端、SSH、容器或沙箱里的 Agent 改用[配对码授权](#配对码授权远端-agent)（RFC 8628 设备授权）。

## 发现地址

- Authorization Server Metadata `/.well-known/oauth-authorization-server`
- Protected Resource Metadata `/.well-known/oauth-protected-resource`
- MCP 资源 `/api/mcp`

## 客户端流程

1. 用户先在 NextStian 浏览器中完成登录，并确保账号对至少一个空间有 `read` 可见权限。
2. 客户端向 `POST /api/oauth/register` 注册 localhost 回调地址。
3. 生成 PKCE `code_verifier` 和 `S256` `code_challenge`。
4. 打开 `/api/oauth/authorize`，带上 `client_id`、精确 `redirect_uri`、`scope=read write`、`state` 和 PKCE 参数。
5. 用户在 NextStian 登录态中确认授权。
6. 客户端向 `/api/oauth/token` 交换 `authorization_code`，得到短时 `access_token` 和 `refresh_token`。
7. access token 过期后使用 `grant_type=refresh_token` 轮换。旧 refresh token 不能再次使用，重放会撤销整个 token family。

动态注册只创建公共客户端，响应中的 `token_endpoint_auth_method` 固定为 `none`，不会返回 client secret。生产 HTTPS 回调只能使用管理员配置在 `NEXTSTIAN_OAUTH_ALLOWED_REDIRECT_URIS` 中的精确地址。

VS Code 和 Cursor 会同时注册回环地址和托管页面或自定义协议地址。注册端点只保存合规的地址，并在响应的 `redirect_uris` 里返回保留项（RFC 7591 §3.2.1）；一个合规地址都没有时返回 400。授权时仍按保存的地址逐字匹配。`offline_access` 不授予任何权限，客户端注册时没写，授权时也可以申请。

Cursor（未在真机上验证）：官方文档说桌面版动态注册时会同时登记 `http://localhost:8787/callback` 和网页回调 `https://www.cursor.com/agents/mcp/oauth/callback`，授权时可能使用后者。默认配置下服务端不保存网页回调，授权页会报回调地址不匹配。管理员可以把它加进白名单后让 Cursor 重新注册：

```bash
NEXTSTIAN_OAUTH_ALLOWED_REDIRECT_URIS=https://www.cursor.com/agents/mcp/oauth/callback
```

加入后授权结果会经过 cursor.com 再交回桌面端。不想这样时改用 API Key。`cursor://` 这类自定义协议回调不受支持，写进白名单也没有用。

Docker Compose 部署在 `.env` 里设置即可，`docker-compose.yml` 会把它传进容器。

已知限制：回环地址的端口也参与匹配。VS Code 的固定端口 33418 被占用时会改用随机端口，授权会失败。远程窗口里的 VS Code 只用 `https://vscode.dev/redirect`，需要把它加入上面的环境变量。

OAuth access token 和 API Key 使用同一个权限交集模型。用户角色、空间角色、页面 ACL、路径前缀和 `allow_mcp_write` 都继续生效。服务端只保存授权码、access token 和 refresh token 的 SHA-256 哈希，不保存这些值的明文。

## 授权页选项

应用在授权请求里申请的 `scope`、`path_prefix` 和 `write_mode` 只是上限。用户在授权页上可以在这个范围内收窄：

- 空间（`grant_space`，可多选）：默认不选，至少选一个，只列出账号能读的空间。
- 权限（`grant_scope`，可多选）：读必选；写、目录操作按应用申请显示，删除默认不勾。
- 写入方式（`grant_write_mode`）：`propose` 先提交提案（默认）或 `direct` 直接写入。只有应用申请了写入才显示；应用申请 `write_mode=propose` 时只能选提案。
- 页面范围（`grant_path`）：默认全部（或应用申请的目录），可以限定到某些目录，多个目录用逗号分隔。目录按空间里的路径原样填写，例如 `guides/api`；带 `content/docs` 这类会被改写的前缀时直接报错，不会悄悄放宽。
- 有效期（`grant_days`）：7、30 或 90 天，默认 30。到期后 refresh token 不能再续期，需要重新授权；续期不会顺延有效期。

服务端会重新校验提交的选项，不能超出应用申请的范围和用户当前角色。实际权限始终是授权范围和用户当前角色的交集。

## 管理自己的授权

登录后在 `/keys` 的「我授权的应用」里可以看到自己授权过的每个应用，修改上面的选项或撤销授权。修改和撤销在下一次请求时生效。修改同样不能超出应用当初申请的范围和用户当前角色。

对应接口只接受本人的登录会话，OAuth token 和 API Key 不能调用：

- `GET /api/admin/oauth-grants` 返回 `{"grants":[...]}`。
- `PATCH /api/admin/oauth-grants`，请求体 `{"id","spaceIds":[],"scopes":[],"writeMode":"propose|direct","pathPrefixes":[],"expiresInDays":7|30|90}`。除 `id` 外都可以省略，省略的字段保持当前值；`pathPrefixes` 传空数组表示应用申请的全部范围；不传 `expiresInDays` 时保留原有效期（升级前的旧授权改为 30 天）。
- `DELETE /api/admin/oauth-grants`，请求体 `{"id":"..."}`。

升级前已有的授权保持原来的范围，refresh 照旧续期，直到用户在 `/keys` 里修改它。

### 动态注册示例

```bash
curl -sS -X POST https://<你的域名>/api/oauth/register \
  -H 'Content-Type: application/json' \
  -d '{"client_name":"My MCP Agent","redirect_uris":["http://127.0.0.1:43123/callback"],"scope":"read write offline_access"}'
```

响应会返回 `client_id`、规范化后的 `redirect_uris`、允许 scope 和 `token_endpoint_auth_method: "none"`。`read` 是必选 scope，其他 scope 只能在客户端允许范围内申请。

## 管理与撤销客户端

owner 和 admin 可以在 `/keys` 页面查看已注册的客户端、授权账号和最近使用时间，并撤销客户端。撤销后，该客户端已签发的 access token 和 refresh token 立即失效，待兑换的授权码同时删除。撤销不会阻止应用重新注册，新客户端仍需用户确认授权。

对应接口是 `GET /api/admin/oauth-clients?offset=0` 和 `DELETE /api/admin/oauth-clients`（请求体 `{"id":"client_..."}`），只接受 owner 或 admin 的登录会话。

注册端点有以下限制：

- 设置 `NEXTSTIAN_TRUST_PROXY=1` 时每个来源 IP 10 次 / 10 分钟；未设置时所有来源共用 30 次 / 10 分钟。每个进程合计最多 100 次 / 10 分钟。超出返回 `429` 和 `Retry-After`。
- 请求体最大 32 KiB。
- 注册超过 24 小时、从未获得 token 且没有进行中授权的动态客户端会被清理。未使用的客户端超过 1000 个时，优先删除最早且注册超过 1 小时的。

## Agent 接入方式

支持 MCP Protected Resource Metadata 和 OAuth 2.1 Authorization Code + PKCE 的 Agent 只需要配置 MCP URL。首次连接会自动发现授权服务器并打开浏览器登录，之后使用 refresh token 续期。

### 通用 Streamable HTTP 配置

```json
{
  "mcpServers": {
    "nextstian": {
      "type": "http",
      "url": "https://<你的域名>/api/mcp"
    }
  }
}
```

把 `<你的域名>` 换成 `nextstian.yyds.party` 或自托管实例域名。首次连接时，Agent 应在浏览器打开授权页。登录后选择允许访问，回调完成后 Agent 会保存 refresh token，后续自动续期。Agent 需要支持 Protected Resource Metadata、Authorization Code + PKCE 和 refresh token。授权码 5 分钟内有效且只能用一次，手工粘贴回调地址时请在这个时间内完成。

### Claude Code、Cursor 和 Codex

- Claude Code 使用项目 `.mcp.json` 中的通用配置。若当前版本不自动处理 OAuth，可继续使用 API Key 作为兼容方式，命令见仓库 README 的接入章节。
- Cursor 使用 `.cursor/mcp.json` 中的同一 URL。选择支持 OAuth 的 HTTP MCP 客户端模式后首次连接会打开浏览器授权。
- Codex 或其他 MCP Agent 使用同一个 `/api/mcp` URL。客户端需要支持 MCP Protected Resource Metadata、OAuth 2.1 Authorization Code + PKCE 和 refresh token。支持这些协议的客户端不需要手工填写 client secret。
- Agent 运行在云端、SSH、容器或沙箱里时，OAuth 回调发往的是它那台机器的 `127.0.0.1`，你的浏览器连不上。这时改用下面的配对码授权。`/keys` 页接入面板里的提示词已经包含这套步骤，交给 Agent 即可。仍然不行再改用 API Key。

## 配对码授权（远端 Agent）

配对码按 RFC 8628 设备授权的形状实现。Agent 用 curl 发起请求，用户在已登录的网站上核对短码并点允许，Agent 轮询取回令牌、自己写进客户端配置。不需要浏览器能连到 Agent 的机器，也不需要交互终端或复制回调网址。

### 流程

1. Agent 发起：

   ```bash
   curl -sS -X POST https://<你的域名>/api/oauth/device_authorization \
     -d client_name="Codex（远端）" -d scope="read write tree delete"
   ```

   表单参数：`client_name`（显示在授权页）、`scope`（必须含 `read`）；可选多个 `path_prefix`、`write_mode=propose`。这些和浏览器授权一样只是上限。每次配对都会新建一个客户端，响应里的 `client_id` 只用于这次轮询。响应：

   ```json
   {
     "device_code": "…",
     "user_code": "BCDF-GHJK",
     "verification_uri": "https://<你的域名>/device",
     "verification_uri_complete": "https://<你的域名>/device?code=BCDF-GHJK",
     "expires_in": 600,
     "interval": 5,
     "client_id": "client_…"
   }
   ```

2. Agent 只把 `user_code` 和链接告诉用户。`device_code` 用来换令牌，不要显示。
3. 用户打开链接（或打开 `/device` 手动输入短码），核对页面上的短码、应用名、来源 IP 和发起时间，在授权页上选好空间、权限、写入方式、页面范围和有效期后点「允许访问」。选项和默认值与浏览器授权页相同。
4. Agent 每 `interval` 秒轮询一次：

   ```bash
   curl -sS -X POST https://<你的域名>/api/oauth/token \
     -d grant_type=urn:ietf:params:oauth:grant-type:device_code \
     -d device_code=<device_code> -d client_id=<client_id>
   ```

   未批准时返回 400 和 `authorization_pending`；轮询太快返回 `slow_down`，间隔加 5 秒；用户拒绝返回 `access_denied`；超过 10 分钟返回 `expired_token`；已兑换或无效返回 `invalid_grant`。批准后返回 `access_token`、`token_type: "Bearer"`、`expires_in` 和 `scope`，只能兑换一次。
5. Agent 把 `access_token` 写进客户端配置的 `Authorization: Bearer` 请求头，然后重启客户端或新开会话：
   - Codex 写 `config.toml`：

     ```toml
     [mcp_servers.nextstian]
     url = "https://<你的域名>/api/mcp"
     http_headers = { Authorization = "Bearer <access_token>" }
     ```

   - Claude Code：`claude mcp add --transport http nextstian https://<你的域名>/api/mcp --header "Authorization: Bearer <access_token>"`。

### 有效期和管理

- 配对码只发 access token，不发 refresh token。令牌有效期等于用户选的授权有效期（7、30 或 90 天，默认 30），不会续期。到期或返回 401 时重新配对。
- 配对授权和浏览器授权一样出现在 `/keys` 的「我授权的应用」里。修改和撤销在下一次请求时生效，延长或缩短有效期也会同步到令牌。
- 短码约 10 分钟有效，只能用一次。服务端只保存 `device_code` 和令牌的哈希。发起、轮询和输入短码都有限流，发起超限返回 `429` 和 `Retry-After`。

### 安全提示

- 只批准你自己刚让 Agent 发起的请求。别人发来的链接或短码，就算页面上的应用名看着眼熟，也点「拒绝」。
- 令牌等同你的授权。让 Agent 把响应直接写进只有它能读的文件，不要打印到聊天或日志里；写了令牌的配置文件不要提交到仓库。
- 怀疑令牌泄露时，在 `/keys` 里撤销这条授权。

### 手工验证 OAuth 端点

```bash
curl -sS https://<你的域名>/.well-known/oauth-protected-resource
curl -sS https://<你的域名>/.well-known/oauth-authorization-server
```

看到 `authorization_endpoint`、`token_endpoint` 和 `code_challenge_methods_supported: ["S256"]` 后，说明服务端已准备好 OAuth 接入。手工授权仍需由 MCP 客户端生成 PKCE verifier、保存 state，并监听注册时使用的 localhost 回调端口。

配对码授权看 `device_authorization_endpoint`，`grant_types_supported` 里会有 `urn:ietf:params:oauth:grant-type:device_code`。

生产 HTTPS 回调地址需要配置在 `NEXTSTIAN_OAUTH_ALLOWED_REDIRECT_URIS`。HTTP 回调只允许 localhost、127.0.0.1 和 ::1，避免开放重定向。

## API Key 签发与有效期

在 `/keys` 页面签发，或调用 `POST /api/admin/keys`：

```json
{
  "name": "CI bot",
  "scopes": ["read", "write"],
  "pathPrefixes": ["*"],
  "spaceIds": ["space_main"],
  "writeMode": "direct",
  "expiresInDays": 90
}
```

- `writeMode`：`propose` 或 `direct`，不传时为 `propose`，写入先进 `/proposals` 等人批准。需要立即写入的 Key 要显式传 `"direct"`。升级前签发的 Key 保持原来的写入方式。空间的 `allow_mcp_write` 默认值不受影响。
- `expiresInDays`：`30`、`90`、`365` 或 `null`（永不过期），不传时为 `365`。升级前签发的 Key 都是永不过期。
- 响应和 `GET /api/admin/keys` 列表里的 Key 带 `expiresAt`（ISO 时间，永不过期时没有这个字段）和 `expired`（布尔值）。`/keys` 列表显示到期日，已过期的会标出来。
- 到期前 7 天，Key 负责人会在站内通知里收到一次提醒，不会重复发。
- 过期后 REST 和 MCP 都拒绝这把 Key，返回 `401`：`{"error":"unauthorized","message":"API key has expired"}`。
- 轮换时新密钥沿用原 Key 的有效期长度，从轮换时起算；永不过期的 Key 轮换后仍永不过期。过期的 Key 也可以轮换后继续使用。
- OAuth 授权和配对码令牌的有效期规则不变，见上文。

## API Key 取回

API Key 的校验使用 SHA-256 哈希。服务端另外保存一份加密副本：AES-256-GCM，密钥经 HKDF 从 `BETTER_AUTH_SECRET` 按独立用途标签派生，附加认证数据绑定 Key `id`。创建者本人登录后，可以在任何浏览器的 `/keys` 页面复制自己的 Key。

- 取回只认登录会话，API Key 和 OAuth token 会被拒绝。只有创建者本人能取回，站点 owner 和 admin 也看不到别人的明文。已吊销的 Key 不能取回。
- 每次取回都会写审计事件，事件里不含明文。
- 接口是 `POST /api/admin/keys/secret`（请求体 `{"id":"..."}`）取回，`PUT /api/admin/keys/secret`（请求体 `{"id":"...","token":"sk_doc_..."}`）补传。
- 旧版本签发的 Key：如果当时的浏览器本地还存着明文，在那个浏览器打开 `/keys` 页面会自动补传并清掉本地副本。哪里都没有明文的无法找回，需要重新签发。浏览器不再把新 Key 存进 `localStorage`。
- 更换 `BETTER_AUTH_SECRET` 后，旧 Key 仍可正常鉴权，但无法再取回明文。开发环境不设置 `BETTER_AUTH_SECRET` 时使用进程内随机值，重启后之前签发的 Key 无法取回。
- 安全取舍：数据库和 `BETTER_AUTH_SECRET` 同时泄露时，持有加密副本的 Key 明文可被解出，两者要分开备份保管。

## API Key 二次编辑

在 `/keys` 页面点击活跃 Key 的“编辑权限”，可以原地修改名称、scope、路径范围、授权空间和写入模式。保存不会重新签发密钥，原来的 Key、`id` 和 Agent 配置继续有效。

HTTP 客户端可以调用 `PUT /api/admin/keys`，请求体需要包含 `id`、`name`、`scopes`、`pathPrefixes` 和 `spaceIds`，`writeMode` 可选为 `direct` 或 `propose`，不传时保持 Key 当前的写入方式。编辑不改变有效期。服务端仍会执行成员角色、空间管理权和路径范围校验。

签发和编辑时，每个授权空间都要有能匹配到它的路径前缀，否则返回 400，`spacesWithoutPaths` 列出缺路径的空间。填 `*` 放行所选空间的全部路径，或按空间填写，例如 `main/*, team/docs/*`。只选一个空间时可以省略空间 slug。早先保存的 Key 只要空间和路径不变，仍可改名和修改 scope。

## 当前权限交集

API Key 的有效权限在每个请求边界重新计算，结果同时受以下条件限制：空间可见性、`spaceIds`、`pathPrefixes`、创建人的当前空间角色、页面 ACL、Key 自身 scope、`allow_mcp_write` 和 `writeMode`。Key 的 `admin` scope 只表示能力上限，不能绕过空间、页面或路径边界。

当前空间角色到能力域的映射为：

| 空间角色 | 能力域 |
| --- | --- |
| `viewer` | `read` |
| `editor` | `read`、`write`、`tree`、`delete` |
| `admin`、`owner` | `read`、`write`、`tree`、`delete`、`admin` |

新签发的 API Key `writeMode` 默认为 `propose`，升级前签发的 Key 保持原值。`propose` 下，MCP 的 `create_doc`、`patch_section`、`replace_doc`、`update_frontmatter`、`batch_write` 和 REST 的 `POST`、`PUT /api/v1/pages` 会改为提交提案（REST 新建返回 `201` 和一条提案），由人审核后生效；`move_doc`、`reorder_tree`、`delete_doc`、`restore_revision`、REST 删除页面、恢复版本、删除和恢复附件不会进入审批队列，直接返回 `403`。图片可以上传，批准提案前不公开。OAuth 授权选择“先提交提案”时规则相同。空间关闭 `allow_mcp_write` 后，API Key 在该空间只保留 `read`。

权限变更、Key 吊销、成员移除、角色降级和 `allow_mcp_write` 变更会影响下一次请求。成员关系变化会按当前空间可见性和角色重新收窄权限，令牌本身不会因为每一次成员变化而重签发。已建立的 Streamable HTTP 连接不会缓存旧的授权结果。
